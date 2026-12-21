import { useEffect, useState } from "react";
import {
  defaultCodexOptions,
  type CodexCatalog,
  type CodexOptions,
} from "../shared/codex-options";
import type {
  BatchExecutor,
  CodexCliStatus,
  LocalAiEngine,
} from "../shared/contracts";
import { api } from "./client";

export const executorLabels: Record<BatchExecutor, string> = {
  "codex-cli": "本机 Codex CLI",
  "antigravity-cli": "本机 Antigravity CLI",
  api: "模型 API",
  codex: "Codex 对话",
};
export const codexCliLabels: Record<CodexCliStatus | "checking", string> = {
  checking: "正在检查本机 Codex CLI…",
  ready: "已检测到本机 Codex CLI 登录。",
  missing: "未找到本机 Codex CLI。可安装并登录，或改用模型 API。",
  "signed-out": "本机 Codex CLI 尚未登录。可先登录，或改用模型 API。",
  unavailable: "暂时无法确认本机 Codex CLI 登录。可重试，或改用模型 API。",
};
export const antigravityCliLabels: Record<CodexCliStatus | "checking", string> =
  {
    checking: "正在检查本机 Antigravity CLI…",
    ready: "已检测到本机 Antigravity CLI 可用。",
    missing: "未找到本机 Antigravity CLI（agy），可安装后使用或切换 Codex。",
    "signed-out": "本机 Antigravity CLI 尚未登录，请先登录后再试。",
    unavailable: "暂时无法确认本机 Antigravity CLI 状态，可重试或切换 Codex。",
  };
export function useAiCliStatus(
  engine: LocalAiEngine,
  enabled: boolean,
  includeCatalog = false,
) {
  const [connection, setConnection] = useState<{
    status: CodexCliStatus | "checking";
    catalog?: CodexCatalog;
    defaults?: CodexOptions;
  }>({ status: "checking" });
  const [check, setCheck] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setConnection((previous) => ({ ...previous, status: "checking" }));
    const endpoint =
      engine === "antigravity-cli"
        ? "/settings/antigravity-cli"
        : "/settings/codex-cli";
    const params = new URLSearchParams();
    if (includeCatalog) params.set("catalog", "1");
    if (check > 0) params.set("refresh", "1");
    const qs = params.toString();
    void api<typeof connection>("GET", endpoint + (qs ? "?" + qs : ""))
      .then((result) => {
        if (current) setConnection(result);
      })
      .catch(() => {
        if (current)
          setConnection((previous) => ({ ...previous, status: "unavailable" }));
      });
    return () => {
      current = false;
    };
  }, [engine, enabled, includeCatalog, check]);
  return {
    state: connection.status,
    catalog: connection.catalog,
    defaults:
      connection.defaults ??
      connection.catalog?.defaults ??
      defaultCodexOptions,
    recheck: () => setCheck((value) => value + 1),
  };
}
export function useCodexCliStatus(enabled: boolean, includeCatalog = false) {
  return useAiCliStatus("codex-cli", enabled, includeCatalog);
}
