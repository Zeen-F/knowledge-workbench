import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWrite, readUtf8 } from "./files.ts";
import type { ModelImages } from "./provider.ts";

export function buildCliDirectories(extra: string[] = []): string[] {
  return [
    ...new Set([
      ...(process.env.PATH || "")
        .split(path.delimiter)
        .filter((entry) => path.isAbsolute(entry)),
      ...extra,
      path.join(os.homedir(), ".local", "bin"),
      ...(process.platform === "win32"
        ? []
        : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]),
    ]),
  ];
}

export function runtimeGuidePath(): string {
  const runtimeDir =
    typeof __dirname === "string"
      ? __dirname
      : path.join(process.cwd(), "server");
  return path.join(runtimeDir, "../desktop/codex-workspace/AGENTS.md");
}

export function readRuntimeGuide(): string {
  return readUtf8(runtimeGuidePath());
}

export function prepareGuideWorkspace(workspace: string): string {
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const guide = readRuntimeGuide();
  atomicWrite(path.join(workspace, "AGENTS.md"), guide);
  return guide;
}

export function writeTempImages(dir: string, images: ModelImages): string[] {
  return images.map(({ data, mime }, index) => {
    const extension =
      mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
    const imagePath = path.join(dir, `image-${index + 1}.${extension}`);
    fs.writeFileSync(imagePath, Buffer.from(data, "base64"), { mode: 0o600 });
    return imagePath;
  });
}
