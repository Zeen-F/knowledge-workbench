import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { CodexCliStatus } from "../shared/contracts.ts";
import {
  type CodexCatalog,
  type CodexModelChoice,
  type CodexOptions,
  type ReasoningEffort,
} from "../shared/codex-options.ts";
import type { ResearchProfileSnapshot } from "../shared/research-profiles.ts";
import { AppError, atomicWrite, readUtf8 } from "./files.ts";
import { organizingInstructions, type ModelImages } from "./provider.ts";
import type { ReviewConversation } from "./codex-review.ts";
import { NOTE_CHAT_INSTRUCTIONS, type NoteChatRunner } from "./codex-cli.ts";

const EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/i;
const NAME_EFFORT_RE = /\((none|low|medium|high|xhigh|max)\)\s*$/i;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CACHE_TTL_MS = 60_000;

let cachedCatalog: {
  executable: string;
  at: number;
  value: { status: CodexCliStatus; catalog?: CodexCatalog };
} | null = null;

function agyDirectories() {
  return [
    ...new Set([
      ...(process.env.PATH || "")
        .split(path.delimiter)
        .filter((entry) => path.isAbsolute(entry)),
      path.join(os.homedir(), ".gemini", "bin"),
      path.join(os.homedir(), ".local", "bin"),
      ...(process.platform === "win32"
        ? [
            path.join(
              process.env.LOCALAPPDATA ||
                path.join(os.homedir(), "AppData/Local"),
              "Programs",
              "antigravity",
              "bin",
            ),
          ]
        : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]),
    ]),
  ];
}

function agyEnvironment() {
  return { ...process.env, PATH: agyDirectories().join(path.delimiter) };
}

function agyExecutable() {
  const override = process.env.KWB_AGY_CLI;
  const names =
    process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const candidates = override
    ? [override]
    : agyDirectories().flatMap((dir) =>
        names.map((name) => path.join(dir, name)),
      );
  return candidates.find((file) => {
    try {
      if (!path.isAbsolute(file) || !fs.statSync(file).isFile()) return false;
      if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function isWindowsBatchFile(executable: string) {
  return process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable);
}

function windowsSystemCommand(name: string) {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32", name);
}

function agyInvocation(executable: string, args: string[]) {
  if (!isWindowsBatchFile(executable)) {
    return { command: executable, args, windowsVerbatimArguments: false };
  }
  // Keep note text and unvalidated arguments out of the batch interpreter.
  if (
    /["%!^&|<>\r\n\0]/.test(executable) ||
    args.some((arg) => !/^[a-z0-9 ._/=:-]+$/i.test(arg))
  ) {
    throw new Error(
      "Antigravity 批处理入口不支持该路径或参数，请使用 agy.exe。",
    );
  }
  const quoted = [
    '"' + executable + '"',
    ...args.map((arg) => '"' + arg + '"'),
  ].join(" ");
  return {
    command: windowsSystemCommand("cmd.exe"),
    args: ["/d", "/s", "/v:off", "/c", '"' + quoted + '"'],
    windowsVerbatimArguments: true,
  };
}

function stripTerminalNoise(raw: string) {
  return raw
    .replace(ANSI_RE, "")
    .split(/\r?\n/)
    .flatMap((line) => {
      const segments = line.split("\r");
      return [segments.at(-1) || ""];
    })
    .join("\n");
}

export function parseAgyModelsOutput(raw: string): CodexModelChoice[] {
  const cleaned = stripTerminalNoise(raw);
  const models: CodexModelChoice[] = [];
  const seen = new Set<string>();
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)) continue;
    if (/^(fetching|usage:|quota:|available models)/i.test(line)) continue;
    const match = line.match(/^([a-zA-Z0-9][a-zA-Z0-9_.-]{1,119})\s+(.+?)\s*$/);
    if (!match) continue;
    const [, id, name] = match;
    if (seen.has(id)) continue;
    seen.add(id);
    const hasEmbeddedEffort =
      EFFORT_SUFFIX_RE.test(id) || NAME_EFFORT_RE.test(name);
    const efforts: ReasoningEffort[] = hasEmbeddedEffort
      ? []
      : ["low", "medium", "high", "xhigh"];
    models.push({
      id,
      name: name.slice(0, 120),
      efforts,
      ...(efforts.length ? { defaultEffort: "medium" as const } : {}),
      supportsFast: false,
    });
  }
  return models;
}

export async function antigravityCliStatusAndCatalog(
  forceRefresh = false,
): Promise<{ status: CodexCliStatus; catalog?: CodexCatalog }> {
  const executable = agyExecutable();
  if (!executable) return { status: "missing" };
  if (
    !forceRefresh &&
    cachedCatalog &&
    cachedCatalog.executable === executable &&
    Date.now() - cachedCatalog.at < CACHE_TTL_MS
  ) {
    return cachedCatalog.value;
  }
  const result = await new Promise<{
    status: CodexCliStatus;
    catalog?: CodexCatalog;
  }>((resolve) => {
    let launch;
    try {
      launch = agyInvocation(executable, ["models"]);
    } catch {
      resolve({ status: "unavailable" });
      return;
    }
    execFile(
      launch.command,
      launch.args,
      {
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        cwd: os.tmpdir(),
        timeout: 12000,
        env: agyEnvironment(),
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const combined = `${stdout || ""}\n${stderr || ""}`;
        const models = parseAgyModelsOutput(stdout || "");
        if (models.length > 0) {
          const preferred =
            models.find((m) => /gemini.*high/i.test(m.id)) ||
            models.find((m) => /gemini/i.test(m.id)) ||
            models[0];
          resolve({
            status: "ready",
            catalog: {
              models,
              defaults: {
                model: preferred.id,
                ...(preferred.defaultEffort
                  ? { effort: preferred.defaultEffort }
                  : {}),
                fast: false,
              },
            },
          });
          return;
        }
        if (error) {
          if (
            /not logged in|unauthenticated|sign in|login required/i.test(
              combined,
            )
          ) {
            resolve({ status: "signed-out" });
            return;
          }
        }
        resolve({ status: "unavailable" });
      },
    );
  });
  cachedCatalog = { executable, at: Date.now(), value: result };
  return result;
}

export async function antigravityCliStatus(
  forceRefresh = false,
): Promise<CodexCliStatus> {
  return (await antigravityCliStatusAndCatalog(forceRefresh)).status;
}

export async function antigravityCliCatalog(
  forceRefresh = false,
): Promise<CodexCatalog | undefined> {
  return (await antigravityCliStatusAndCatalog(forceRefresh)).catalog;
}

function makeAbortError() {
  return Object.assign(new Error("已停止"), { name: "AbortError" });
}

type AntigravityTurnParams = {
  workspace: string;
  threadId?: string;
  onThread: (id: string) => void;
  fullPrompt: string;
  images?: ModelImages;
  options?: CodexOptions;
  signal?: AbortSignal;
  onDispatch?: () => void;
  onProgress?: (progress: { turnId?: string; text: string }) => void;
};

async function runAntigravityTurn({
  workspace,
  threadId,
  onThread,
  fullPrompt,
  images = [],
  options,
  signal,
  onDispatch,
  onProgress,
}: AntigravityTurnParams): Promise<string> {
  const executable = agyExecutable();
  if (!executable) {
    throw new AppError(
      "未找到本机 Antigravity CLI（agy），可先安装并登录，或改用 Codex CLI / 模型 API。",
      409,
    );
  }
  signal?.throwIfAborted();
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });

  const batchFile = isWindowsBatchFile(executable);
  const turnTag = randomUUID().slice(0, 8);
  const inlineLimit = process.platform === "win32" ? 6000 : 100_000;
  let tempDir: string | undefined;
  let promptFile: string | undefined;
  let imagePaths: string[] = [];

  try {
    if (batchFile || images.length > 0 || fullPrompt.length > inlineLimit) {
      tempDir = path.join(workspace, `.kwb-agy-${turnTag}`);
      fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
      imagePaths = images.map(({ data, mime }, index) => {
        const extension =
          mime === "image/jpeg"
            ? "jpg"
            : mime === "image/webp"
              ? "webp"
              : "png";
        const imgPath = path.join(tempDir!, `image-${index + 1}.${extension}`);
        fs.writeFileSync(imgPath, Buffer.from(data, "base64"), { mode: 0o600 });
        return imgPath;
      });
      promptFile = path.join(tempDir, "prompt.txt");
      fs.writeFileSync(promptFile, fullPrompt, {
        encoding: "utf8",
        mode: 0o600,
      });
    }

    let effectivePrompt = promptFile
      ? [
          `请先使用 view_file 工具只读读取任务文件：${promptFile}`,
          ...(imagePaths.length
            ? [
                `并按顺序使用 view_file 查看以下本地图片（编号一一对应）：\n${imagePaths
                  .map((p, idx) => `- 图 ${idx + 1}: ${p}`)
                  .join("\n")}`,
              ]
            : []),
          "严格遵守任务文件中的所有格式与只读边界要求，不要修改任何本地文件或执行写操作，直接输出最终要求的回复内容。",
        ].join("\n\n")
      : fullPrompt;

    if (batchFile) {
      const taskDirectory = path.basename(tempDir!);
      effectivePrompt =
        "Read the task file " +
        taskDirectory +
        "/prompt.txt using view_file and follow the instructions in read-only mode.";
      if (imagePaths.length) {
        effectivePrompt +=
          " Read the image files in order " +
          imagePaths
            .map((file) => taskDirectory + "/" + path.basename(file))
            .join(" ") +
          ".";
      }
    }

    const args = [
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--sandbox",
    ];
    if (options?.model) args.push("--model", options.model);
    if (
      options?.effort &&
      (!options.model || !EFFORT_SUFFIX_RE.test(options.model))
    ) {
      args.push("--effort", options.effort);
    }
    if (threadId) args.push("--conversation", threadId);
    args.push(`--print=${effectivePrompt}`);
    const launch = agyInvocation(executable, args);

    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      let accumulated = "";
      let stderrText = "";
      let eventError: unknown;
      let finalResult: {
        status?: string;
        response?: string;
        error?: string;
        conversation_id?: string;
      } | null = null;

      const child = spawn(launch.command, launch.args, {
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        cwd: workspace,
        env: agyEnvironment(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanupTimers = () => {
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener("abort", onAbort);
      };
      const finishError = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        reject(err);
      };
      const finishSuccess = (text: string) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        resolve(text);
      };
      const terminateChild = () => {
        if (batchFile && child.pid && child.exitCode === null) {
          execFile(
            windowsSystemCommand("taskkill.exe"),
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true },
            (error) => {
              if (error && child.exitCode === null) child.kill("SIGTERM");
            },
          );
          return;
        }
        if (child.exitCode === null && !child.killed) {
          child.kill("SIGTERM");
          killTimer = setTimeout(() => {
            if (child.exitCode === null) child.kill("SIGKILL");
          }, 2000);
        }
      };
      const onAbort = () => {
        terminateChild();
        finishError(makeAbortError());
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stderr.on("data", (chunk) => {
        if (stderrText.length < 16384) stderrText += String(chunk);
      });

      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        if (settled || !line.trim()) return;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg?.event === "init") {
          const convId = msg.conversation_id || msg.init?.conversation_id;
          if (typeof convId === "string" && convId) {
            try {
              onThread(convId);
            } catch (err) {
              eventError = err;
              terminateChild();
              return;
            }
          }
          onDispatch?.();
        } else if (msg?.event === "step_update") {
          const step = msg.step_update;
          if (
            step?.step_type === "agent_response" &&
            typeof step.text_delta === "string" &&
            step.text_delta
          ) {
            accumulated += step.text_delta;
            onProgress?.({
              turnId:
                step.step_index !== undefined
                  ? String(step.step_index)
                  : undefined,
              text: accumulated,
            });
          }
        } else if (msg?.event === "result") {
          finalResult = msg.result || null;
          if (
            typeof finalResult?.conversation_id === "string" &&
            finalResult.conversation_id
          ) {
            try {
              onThread(finalResult.conversation_id);
            } catch (err) {
              eventError = err;
              terminateChild();
            }
          }
        }
      });

      child.once("error", (err) => {
        finishError(
          new AppError(
            `本机 Antigravity CLI 启动失败：${err.message}`,
            502,
            "ANTIGRAVITY_CLI_FAILED",
          ),
        );
      });

      child.once("close", (code) => {
        lines.close();
        if (settled) return;
        if (signal?.aborted) {
          finishError(makeAbortError());
          return;
        }
        if (eventError) {
          finishError(eventError);
          return;
        }
        const combinedError = `${finalResult?.error || ""}\n${stderrText}`;
        if (
          threadId &&
          /conversation not found|not found|no conversation/i.test(
            combinedError,
          )
        ) {
          finishError(
            new AppError(
              "本机 Antigravity 找不到原会话。已保存的修改意见可以在工作台对话记录中查看。",
              409,
              "ANTIGRAVITY_SESSION_MISSING",
            ),
          );
          return;
        }
        if (
          finalResult?.status === "ERROR" ||
          (code !== 0 && !finalResult?.response && !accumulated.trim())
        ) {
          const detail =
            finalResult?.error ||
            stderrText.trim().split(/\r?\n/).slice(-3).join(" ");
          finishError(
            new AppError(
              detail
                ? `本机 Antigravity CLI 未完成请求：${detail}`
                : "本机 Antigravity CLI 未完成请求，请检查登录状态后重试。",
              502,
              "ANTIGRAVITY_CLI_FAILED",
            ),
          );
          return;
        }
        const answer = (finalResult?.response || accumulated).trim();
        if (!answer) {
          finishError(
            new AppError("本机 Antigravity CLI 没有返回可用文字", 502),
          );
          return;
        }
        finishSuccess(answer);
      });
    });
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function callAntigravityCli(
  prompt: string,
  images: ModelImages = [],
  signal?: AbortSignal,
  profile?: ResearchProfileSnapshot,
  options?: CodexOptions,
  conversation?: ReviewConversation,
) {
  const tempWorkspace = !conversation?.workspace
    ? fs.mkdtempSync(path.join(os.tmpdir(), "kwb-agy-"))
    : undefined;
  const workspace = conversation?.workspace || tempWorkspace!;
  try {
    const runtimeDir =
      typeof __dirname === "string"
        ? __dirname
        : path.join(process.cwd(), "server");
    fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    const guide = readUtf8(
      path.join(runtimeDir, "../desktop/codex-workspace/AGENTS.md"),
    );
    atomicWrite(path.join(workspace, "AGENTS.md"), guide);
    const instruction = organizingInstructions(profile);
    const fullPrompt = `${guide}\n\n${instruction}\n\n${prompt}`;
    return await runAntigravityTurn({
      workspace,
      threadId: conversation?.threadId,
      onThread: (id) => conversation?.onThread(id),
      fullPrompt,
      images,
      options,
      signal,
      onDispatch: conversation?.live?.onDispatch,
      onProgress: conversation?.live?.onProgress,
    });
  } finally {
    if (tempWorkspace)
      fs.rmSync(tempWorkspace, { recursive: true, force: true });
  }
}

export const callAntigravityNoteChat: NoteChatRunner = async ({
  workspace,
  threadId,
  onThread,
  prompt,
  images = [],
  options,
  signal,
  onDispatch,
  onProgress,
}) => {
  const fullPrompt = `${NOTE_CHAT_INSTRUCTIONS}\n\n${prompt}`;
  return await runAntigravityTurn({
    workspace,
    threadId,
    onThread,
    fullPrompt,
    images,
    options,
    signal,
    onDispatch,
    onProgress,
  });
};
