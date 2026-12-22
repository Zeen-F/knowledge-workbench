import fs from "node:fs";
import path from "node:path";
import {
  codexOptionsSchema,
  type CodexCatalog,
  type CodexOptions,
} from "../shared/codex-options.ts";
import type { CodexCliStatus, LocalAiEngine } from "../shared/contracts.ts";
import {
  antigravityCliStatusAndCatalog,
  callAntigravityCli,
  callAntigravityNoteChat,
} from "./antigravity-cli.ts";
import {
  callCodexCli,
  callCodexNoteChat,
  codexCliCatalog,
  codexCliStatus,
  recentDiscovery,
  type NoteChatRunner,
} from "./codex-cli.ts";
import { AppError, atomicWrite } from "./files.ts";

export type LocalAiEngineAdapter = {
  id: LocalAiEngine;
  label: string;
  defaultsPath: string;
  getStatusAndCatalog: (options?: {
    refresh?: boolean;
    catalog?: boolean;
  }) => Promise<{ status: CodexCliStatus; catalog?: CodexCatalog }>;
  readDefaults: () => CodexOptions | undefined;
  saveDefaults: (defaults: CodexOptions) => CodexOptions;
  runBatch?: typeof callCodexCli;
  runNoteChat?: NoteChatRunner;
};

export type LocalAiRegistry = Record<LocalAiEngine, LocalAiEngineAdapter>;

function makeDefaultsAccessor(filePath: string, desktop: boolean) {
  return {
    readDefaults(): CodexOptions | undefined {
      if (!desktop) return undefined;
      try {
        return codexOptionsSchema.parse(
          JSON.parse(fs.readFileSync(filePath, "utf8")),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      }
    },
    saveDefaults(raw: unknown, errorLabel: string): CodexOptions {
      if (!desktop)
        throw new AppError(`请在桌面工作台保存 ${errorLabel} 默认配置`, 409);
      const parsed = codexOptionsSchema.parse(raw);
      atomicWrite(filePath, JSON.stringify(parsed));
      return parsed;
    },
  };
}

export function createLocalAiRegistry(options: {
  dataDir: string;
  desktop: boolean;
}): LocalAiRegistry {
  const { dataDir, desktop } = options;
  const codexDefaultsPath = path.join(dataDir, "codex-cli-defaults.json");
  const antigravityDefaultsPath = path.join(
    dataDir,
    "antigravity-cli-defaults.json",
  );
  const codexStore = makeDefaultsAccessor(codexDefaultsPath, desktop);
  const agyStore = makeDefaultsAccessor(antigravityDefaultsPath, desktop);

  const cliStatus = recentDiscovery(codexCliStatus, (v) => v === "ready");
  const cliCatalog = recentDiscovery(
    codexCliCatalog,
    (v) => !!v?.models.length,
  );

  return {
    "codex-cli": {
      id: "codex-cli",
      label: "Codex CLI",
      defaultsPath: codexDefaultsPath,
      async getStatusAndCatalog({ refresh = false, catalog = false } = {}) {
        if (!desktop) return { status: "unavailable" };
        const status = await cliStatus(refresh);
        const models =
          status === "ready" && catalog ? await cliCatalog(refresh) : undefined;
        return { status, catalog: models };
      },
      readDefaults: () => codexStore.readDefaults(),
      saveDefaults: (raw) => codexStore.saveDefaults(raw, "Codex CLI"),
      runBatch: desktop ? callCodexCli : undefined,
      runNoteChat: desktop ? callCodexNoteChat : undefined,
    },
    "antigravity-cli": {
      id: "antigravity-cli",
      label: "Antigravity CLI",
      defaultsPath: antigravityDefaultsPath,
      async getStatusAndCatalog({ refresh = false, catalog = false } = {}) {
        if (!desktop) return { status: "unavailable" };
        const result = await antigravityCliStatusAndCatalog(refresh);
        return {
          status: result.status,
          catalog:
            result.status === "ready" && catalog ? result.catalog : undefined,
        };
      },
      readDefaults: () => agyStore.readDefaults(),
      saveDefaults: (raw) => agyStore.saveDefaults(raw, "Antigravity CLI"),
      runBatch: desktop ? callAntigravityCli : undefined,
      runNoteChat: desktop ? callAntigravityNoteChat : undefined,
    },
  };
}
