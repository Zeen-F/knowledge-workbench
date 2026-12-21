import { useEffect, useState } from "react";
import { Settings2 } from "lucide-react";
import type { CodexOptions } from "../shared/codex-options";
import { CodexOptionsFields } from "./CodexOptions";
import { api, nativeAction } from "./client";
import { CaptureShortcutSettings } from "./CaptureShortcut";
import { Modal, type PanelCommon as Common } from "./PanelPrimitives";
import {
  antigravityCliLabels,
  codexCliLabels,
  useAiCliStatus,
  useCodexCliStatus,
} from "./AiCliStatus";

export function Settings({
  capabilities,
  onClose,
  notify,
  refresh,
}: { onClose: () => void; capabilities: Record<string, boolean> } & Common) {
  const canSaveDefaults = capabilities.codexCli && !window.workbench?.panel;
  const cli = useCodexCliStatus(capabilities.codexCli, canSaveDefaults);
  const [pickedCodex, setPickedCodex] = useState<CodexOptions>();
  const [savingCodex, setSavingCodex] = useState(false);
  const codexDefaults = pickedCodex ?? cli.defaults;
  const canSaveAgyDefaults =
    capabilities.antigravityCli && !window.workbench?.panel;
  const agyCli = useAiCliStatus(
    "antigravity-cli",
    capabilities.antigravityCli,
    canSaveAgyDefaults,
  );
  const [pickedAgy, setPickedAgy] = useState<CodexOptions>();
  const [savingAgy, setSavingAgy] = useState(false);
  const agyDefaults = pickedAgy ?? agyCli.defaults;
  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1"),
    [model, setModel] = useState(""),
    [key, setKey] = useState(""),
    [protocol, setProtocol] = useState("responses"),
    [hasKey, setHasKey] = useState(false),
    [paperdesk, setPaperdesk] = useState("http://127.0.0.1:4317"),
    [busy, setBusy] = useState(false),
    [result, setResult] = useState(""),
    [plugin, setPlugin] = useState("");
  useEffect(() => {
    void api("GET", "/settings")
      .then((s) => {
        if (s.provider) {
          setBaseUrl(s.provider.baseUrl);
          setModel(s.provider.model);
          setProtocol(s.provider.protocol);
          setHasKey(s.provider.hasKey);
        }
        if (s.paperdesk) setPaperdesk(s.paperdesk.baseUrl);
      })
      .catch((e) => notify(e.message, true));
  }, []);
  const providerAction = async (test: boolean) => {
    setBusy(true);
    setResult("");
    try {
      const result = await api(
        test ? "POST" : "PUT",
        test ? "/settings/provider/test" : "/settings/provider",
        { baseUrl, model, protocol, apiKey: key || undefined },
      );
      if (test) setResult(`${result.output} · ${result.elapsedMs} ms`);
      else {
        setHasKey(true);
        setKey("");
        setResult("配置已加密保存在本机。");
      }
    } catch (e) {
      setResult((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  async function saveCodexDefaults() {
    setSavingCodex(true);
    try {
      await api("PUT", "/settings/codex-cli", codexDefaults);
      setPickedCodex(undefined);
      cli.recheck();
      notify("已保存 Codex CLI 默认配置。");
    } catch (error) {
      notify((error as Error).message, true);
    } finally {
      setSavingCodex(false);
    }
  }
  async function saveAgyDefaults() {
    setSavingAgy(true);
    try {
      await api("PUT", "/settings/antigravity-cli", agyDefaults);
      setPickedAgy(undefined);
      agyCli.recheck();
      notify("已保存 Antigravity CLI 默认配置。");
    } catch (error) {
      notify((error as Error).message, true);
    } finally {
      setSavingAgy(false);
    }
  }
  return (
    <Modal title="工作台设置" onClose={onClose}>
      <CaptureShortcutSettings />
      <section className="settings-section">
        <div className="section-label">界面主题</div>
        <div className="theme-choices">
          {[
            ["paper", "素纸"],
            ["ink", "墨夜"],
          ].map(([value, label]) => (
            <button
              key={value}
              className={"theme-choice theme-" + value}
              aria-pressed={document.documentElement.dataset.theme === value}
              onClick={() =>
                void api("PUT", "/settings/appearance", { theme: value })
                  .then(() => {
                    document.documentElement.dataset.theme = value;
                    return refresh();
                  })
                  .catch((e) => notify(e.message, true))
              }
            >
              <i />
              {label}
            </button>
          ))}
        </div>
        <p className="muted">
          日间「素纸」与夜间「墨夜」双主题偏好保存在本机，重新打开后沿用。
        </p>
      </section>
      {capabilities.codexCli && (
        <section className="settings-section">
          <div className="section-label">本机 Codex CLI（首选）</div>
          <p className="muted">
            沿用本机 Codex 登录，确认整理后将所选材料交给
            Codex，结果进入待审稿。
          </p>
          <div className="executor-status">
            <span role="status">{codexCliLabels[cli.state]}</span>
            <button
              className="secondary"
              disabled={cli.state === "checking"}
              onClick={cli.recheck}
            >
              重新检查
            </button>
          </div>
          {canSaveDefaults && (
            <>
              <CodexOptionsFields
                catalog={cli.catalog}
                value={codexDefaults}
                disabled={savingCodex || cli.state === "checking"}
                onChange={setPickedCodex}
              />
              <button
                className="secondary"
                disabled={savingCodex || cli.state === "checking"}
                onClick={() => void saveCodexDefaults()}
              >
                {savingCodex ? "正在保存…" : "保存为默认配置"}
              </button>
            </>
          )}
        </section>
      )}
      {capabilities.antigravityCli && (
        <section className="settings-section">
          <div className="section-label">本机 Antigravity CLI</div>
          <p className="muted">
            沿用本机
            Antigravity（agy）登录，在收集箱整理、笔记优化、审稿交互与侧栏对话中作为可选
            AI 引擎。
          </p>
          <div className="executor-status">
            <span role="status">{antigravityCliLabels[agyCli.state]}</span>
            <button
              className="secondary"
              disabled={agyCli.state === "checking"}
              onClick={agyCli.recheck}
            >
              重新检查
            </button>
          </div>
          {canSaveAgyDefaults && (
            <>
              <CodexOptionsFields
                title="Antigravity CLI 运行设置"
                catalog={agyCli.catalog}
                value={agyDefaults}
                disabled={savingAgy || agyCli.state === "checking"}
                onChange={setPickedAgy}
              />
              <button
                className="secondary"
                disabled={savingAgy || agyCli.state === "checking"}
                onClick={() => void saveAgyDefaults()}
              >
                {savingAgy ? "正在保存…" : "保存为默认配置"}
              </button>
            </>
          )}
        </section>
      )}
      {window.workbench?.panel ? (
        <section className="settings-section">
          <div className="section-label">模型 API（备用）</div>
          <p className="muted">
            模型和密钥请在桌面工作台设置。此面板沿用已保存的配置；使用 Codex
            整理无需填写 API 密钥。
          </p>
        </section>
      ) : (
        <section className="settings-section">
          <div className="section-label">
            <Settings2 size={15} />
            模型 API（备用）
          </div>
          <p className="muted">
            仅在你开始整理时发送选定材料。测试连接只发送一条固定短句。
          </p>
          {!capabilities.secureCredentials && (
            <p role="status">
              当前入口不支持系统密钥加密，请在桌面应用配置模型。
            </p>
          )}
          <fieldset
            disabled={!capabilities.secureCredentials || busy}
            style={{ border: 0, padding: 0, margin: 0 }}
          >
            <label>
              服务地址
              <input
                value={baseUrl}
                onChange={(e) => {
                  setBaseUrl(e.target.value);
                  setResult("");
                }}
              />
            </label>
            <div className="form-row">
              <label>
                协议
                <select
                  value={protocol}
                  onChange={(e) => setProtocol(e.target.value)}
                >
                  <option value="responses">Responses</option>
                  <option value="chat-completions">Chat Completions</option>
                </select>
              </label>
              <label>
                模型名称
                <input
                  value={model}
                  placeholder="支持图像输入的模型"
                  onChange={(e) => {
                    setModel(e.target.value);
                    setResult("");
                  }}
                />
              </label>
            </div>
            <label>
              API 密钥
              <input
                type="password"
                autoComplete="off"
                value={key}
                placeholder={
                  hasKey
                    ? "已保存；留空沿用现有密钥"
                    : "输入密钥，仅在本机加密保存"
                }
                onChange={(e) => {
                  setKey(e.target.value);
                  setResult("");
                }}
              />
            </label>
            <div className="button-row">
              <button
                className="secondary"
                disabled={busy || !model}
                onClick={() => void providerAction(true)}
              >
                测试连接
              </button>
              <button
                className="primary"
                disabled={busy || !model}
                onClick={() => void providerAction(false)}
              >
                保存配置
              </button>
            </div>
            {result && (
              <p role="status" className="settings-result">
                {result}
              </p>
            )}
          </fieldset>
        </section>
      )}
      <section className="settings-section">
        <div className="section-label">纸间 Paperdesk</div>
        <label>
          本机服务地址
          <input
            value={paperdesk}
            onChange={(e) => setPaperdesk(e.target.value)}
          />
        </label>
        <button
          className="secondary"
          onClick={() =>
            void api("PUT", "/settings/paperdesk", { baseUrl: paperdesk })
              .then(() => notify("纸间资料库已绑定"))
              .catch((e) => notify(e.message, true))
          }
        >
          核对并连接
        </button>
        <p className="muted">
          接收纸间导出的选区，编辑其阅读笔记正文，并按原页回查。
        </p>
      </section>
      <section className="settings-section">
        <div className="section-label">Codex 插件</div>
        {!window.workbench?.panel && !capabilities.plugin && (
          <p className="muted">
            当前入口不能准备本地插件，请在桌面应用完成准备。
          </p>
        )}
        <p className="muted">
          先在收集箱建立共享批次，再在 Codex
          对话中要求整理。插件只读取你共享的材料，返回待审草稿。
        </p>
        {capabilities.antigravityCli && (
          <section className="settings-section">
            <div className="section-label">本机 Antigravity CLI</div>
            <p className="muted">
              沿用本机
              Antigravity（agy）登录，在收集箱整理、笔记优化、审稿交互与侧栏对话中作为可选
              AI 引擎。
            </p>
            <div className="executor-status">
              <span role="status">{antigravityCliLabels[agyCli.state]}</span>
              <button
                className="secondary"
                disabled={agyCli.state === "checking"}
                onClick={agyCli.recheck}
              >
                重新检查
              </button>
            </div>
            {canSaveAgyDefaults && (
              <>
                <CodexOptionsFields
                  title="Antigravity CLI 运行设置"
                  catalog={agyCli.catalog}
                  value={agyDefaults}
                  disabled={savingAgy || agyCli.state === "checking"}
                  onChange={setPickedAgy}
                />
                <button
                  className="secondary"
                  disabled={savingAgy || agyCli.state === "checking"}
                  onClick={() => void saveAgyDefaults()}
                >
                  {savingAgy ? "正在保存…" : "保存为默认配置"}
                </button>
              </>
            )}
          </section>
        )}
        {window.workbench?.panel ? (
          <p role="status">
            Codex 原生面板已连接。可直接编辑、收集材料和审核草稿。
          </p>
        ) : (
          <button
            className="secondary"
            disabled={!capabilities.plugin}
            onClick={() => {
              if (window.workbench)
                void window.workbench
                  .invoke("DESKTOP", "/plugin/setup")
                  .then((r) => {
                    setPlugin(r.message);
                    notify("本地插件配置已生成");
                  })
                  .catch((e) => notify(e.message, true));
              else
                void nativeAction("plugin")
                  .then((r) => setPlugin(r.message))
                  .catch((e) => notify(e.message, true));
            }}
          >
            准备本地插件
          </button>
        )}
        {plugin && <pre className="plugin-instructions">{plugin}</pre>}
      </section>
      <footer className="modal-footer">
        <button className="secondary" onClick={onClose}>
          完成
        </button>
      </footer>
    </Modal>
  );
}
