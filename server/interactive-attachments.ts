import fs from "node:fs";
import path from "node:path";
import { interactiveAttachmentName } from "../shared/interactive-attachments.ts";
import { markdownLinks } from "../shared/markdown-links.ts";
import { AppError } from "./files.ts";
import type { Vault } from "./vault.ts";

const maxBytes = 2 * 1024 * 1024;

export function readInteractiveAttachment(
  vault: Vault,
  notePath: string,
  target: string,
): string {
  const name = interactiveAttachmentName(target);
  if (!name)
    throw new AppError("互动演示须链接到笔记同目录的 .interactive.html 文件");

  const note = vault.read(notePath);
  const linked = markdownLinks(note.body || "").some(
    (link) =>
      link.style === "markdown" &&
      link.imageAt === undefined &&
      interactiveAttachmentName(link.target) === name,
  );
  if (!linked) throw new AppError("请先保存含有此互动演示链接的笔记", 409);

  const file = vault.absolute(
    path.posix.join(path.posix.dirname(notePath), name),
  );
  try {
    const entry = fs.lstatSync(file);
    if (
      !entry.isFile() ||
      path.dirname(fs.realpathSync(file)) !==
        path.dirname(fs.realpathSync(vault.absolute(notePath)))
    )
      throw new AppError("互动演示必须是笔记同目录的普通文件", 403);

    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW ?? 0) |
        fs.constants.O_NONBLOCK,
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino)
        throw new AppError("互动演示文件已变化，请重新打开", 409);
      if (stat.size === 0) throw new AppError("互动演示文件为空");
      if (stat.size > maxBytes)
        throw new AppError("互动演示文件须小于或等于 2 MiB", 413);

      // The extra byte detects a file that grows during the bounded read.
      const bytes = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = fs.readSync(
          fd,
          bytes,
          length,
          bytes.length - length,
          null,
        );
        if (!read) break;
        length += read;
      }
      if (length !== stat.size || fs.fstatSync(fd).mtimeMs !== stat.mtimeMs)
        throw new AppError("互动演示文件已变化，请重新打开", 409);
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, length),
        );
      } catch {
        throw new AppError("互动演示须使用 UTF-8 编码");
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      throw new AppError(
        "找不到互动演示，请核对 HTML 文件与笔记是否在同一目录",
        404,
      );
    throw e;
  }
}
