import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { digest } from "../server/files.ts";
import { type Packet, requestDigest } from "../server/source-packet.ts";

export const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB3sAAAAASUVORK5CYII=",
  "base64",
);
export function packageFile(
  dir: string,
  {
    legacy = false,
    image = false,
    title = "合成实验",
    page = 6,
    quote = "VDD = 1.2 V",
    comment = "检查供电电压",
  } = {},
) {
  const packet: Packet = {
    id: randomUUID(),
    schema: "paperdesk-capture/v1",
    createdAt: new Date().toISOString(),
    source: {
      title,
      documentId: randomUUID(),
      pdfSha256: "a".repeat(64),
      page,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.4 }],
      quote,
    },
    comment,
    ...(image
      ? {
          image: {
            file: "selection.png",
            mime: "image/png",
            sha256: digest(png),
          },
        }
      : {}),
  };
  if (!legacy) packet.requestHash = requestDigest(packet);
  const folder = path.join(dir, "Paperdesk/Exports", packet.id);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "manifest.json");
  const write = (value: unknown = packet) =>
    fs.writeFileSync(file, JSON.stringify(value));
  write();
  if (image) fs.writeFileSync(path.join(folder, "selection.png"), png);
  return { packet, folder, file, write };
}
