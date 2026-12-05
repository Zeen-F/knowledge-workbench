import { BrowserWindow, session } from "electron";
import { randomUUID } from "node:crypto";

const scheme = "kwb-interactive";
const title = "笔记互动演示";
const headers = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy":
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; " +
    "style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-DNS-Prefetch-Control": "off",
};

let previewSession;
let active;

function configureSession() {
  if (previewSession) return previewSession;
  const isolated = session.fromPartition(scheme, { cache: false });
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_contents, _permission, done) =>
    done(false),
  );
  isolated.setDevicePermissionHandler(() => false);
  isolated.on("will-download", (event) => event.preventDefault());
  isolated.enableNetworkEmulation({ offline: true });
  // WebRTC has its own transport. Its TCP proxy has no reachable port, and
  // the preview's webContents also disables WebRTC's non-proxied UDP.
  const ready = isolated.setProxy({
    mode: "fixed_servers",
    proxyRules: "http://127.0.0.1:0",
    proxyBypassRules: "<-loopback>",
  });
  isolated.webRequest.onBeforeRequest((details, done) =>
    done({
      cancel:
        details.url !== active?.url || details.resourceType !== "mainFrame",
    }),
  );
  isolated.protocol.handle(scheme, (request) =>
    request.method === "GET" && active && request.url === active.url
      ? new Response(active.html, { headers })
      : new Response(null, { status: 404 }),
  );
  previewSession = { isolated, ready };
  return previewSession;
}

export function closeInteractivePreview() {
  active?.window.destroy();
  active = undefined;
}

export async function openInteractivePreview(parent, html) {
  const { isolated, ready } = configureSession();
  closeInteractivePreview();
  const preview = new BrowserWindow({
    parent,
    title,
    width: 960,
    height: 740,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      session: isolated,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      navigateOnDragDrop: false,
    },
  });
  const entry = {
    window: preview,
    url: `${scheme}://preview/${randomUUID()}`,
    html,
  };
  active = entry;
  preview.on("closed", () => {
    if (active === entry) active = undefined;
  });
  preview.on("page-title-updated", (event) => event.preventDefault());
  const contents = preview.webContents;
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  for (const event of [
    "will-frame-navigate",
    "will-redirect",
    "will-attach-webview",
  ])
    contents.on(event, (navigation) => navigation.preventDefault());
  try {
    await ready;
    if (active !== entry) return;
    await preview.loadURL(entry.url);
    if (active === entry) preview.show();
  } catch (error) {
    if (active !== entry) return;
    closeInteractivePreview();
    throw new Error("互动演示窗口未能打开", { cause: error });
  }
}
