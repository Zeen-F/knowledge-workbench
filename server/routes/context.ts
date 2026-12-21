import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { hashSchema, relativePathSchema } from "../../shared/contracts.ts";
import type { CodexCatalog, CodexOptions } from "../../shared/codex-options.ts";
import type { CodexCliStatus, Provider } from "../../shared/contracts.ts";
import type { Captures } from "../capture.ts";
import { validateSafeSvg } from "../files.ts";
import { paperdeskBody } from "../markdown.ts";
import type { NoteChatService } from "../note-chat.ts";
import type { Paperdesk } from "../paperdesk.ts";
import type { Processing } from "../processing.ts";
import type { RecoveryStore } from "../recovery.ts";
import type { SourceComparison } from "../source-comparison.ts";
import type { Vault } from "../vault.ts";

export const routePathSchema = z.object({ path: relativePathSchema });
export const saveNoteSchema = z.object({
  path: relativePathSchema,
  content: z.string().max(8 * 1024 * 1024),
  expectedHash: hashSchema,
});
export const taskIdSchema = z.union([z.literal("history"), z.string().uuid()]);

export type ApiContext = {
  db: DatabaseSync;
  vault: Vault;
  captures: Captures;
  paperdesk: Paperdesk;
  processing: Processing;
  noteChat: NoteChatService;
  recovery: RecoveryStore;
  comparison: SourceComparison | null;
  desktop: boolean;
  secureStorage?: boolean;
  encrypt?: (value: string) => Promise<string>;
  authorized: (candidate: string | undefined) => boolean;
  scanBackground: () => void;
  getProvider: () => Promise<Provider>;
  cliStatus: (refresh?: boolean) => Promise<CodexCliStatus>;
  cliCatalog: (refresh?: boolean) => Promise<CodexCatalog | undefined>;
  codexDefaultsPath: string;
  antigravityDefaultsPath: string;
  readCodexDefaults: () => CodexOptions | undefined;
  readAntigravityDefaults: () => CodexOptions | undefined;
};

export async function saveNote(
  ctx: Pick<ApiContext, "vault" | "paperdesk">,
  relative: string,
  content: string,
  hash: string,
) {
  return ctx.vault.read(relative).owner === "paperdesk"
    ? ctx.paperdesk.save(relative, content, hash)
    : ctx.vault.save(relative, content, hash);
}

export function parseHistoryBody(content: string) {
  return paperdeskBody(content);
}

export function expandInlineDataImages(captures: Captures, content: string) {
  if (!content.includes("data:image/")) return content;
  return content.replace(
    /!\[([^\]]*)\]\((data:image\/[^\s)]+)\)|(data:image\/[^\s<>)]+)/gi,
    (all, _alt = "", imgUri?: string, bareUri?: string) => {
      const uri = imgUri || bareUri || "";
      const comma = uri.indexOf(",");
      if (comma < 0) return all;
      const header = uri.slice(0, comma).toLowerCase();
      const payload = uri.slice(comma + 1);
      if (header.startsWith("data:image/svg+xml")) {
        try {
          const decoded = header.includes(";base64")
            ? Buffer.from(decodeURIComponent(payload), "base64")
            : Buffer.from(decodeURIComponent(payload), "utf-8");
          validateSafeSvg(decoded);
          const saved = captures.svgAsset(decoded);
          return `![[${saved.assetPath}]]`;
        } catch {
          return all;
        }
      }
      if (
        header.includes(";base64") &&
        /^data:image\/(png|jpeg|webp)/i.test(header)
      ) {
        try {
          const decoded = Buffer.from(payload, "base64");
          const saved = captures.asset(decoded);
          return `![[${saved.assetPath}]]`;
        } catch {
          return all;
        }
      }
      return all;
    },
  );
}
