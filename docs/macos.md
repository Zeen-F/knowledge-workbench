# macOS 适配

代码基线为 Windows 主工作区 `C:\Users\86177\Desktop\File\知识库开发` 对应的 GitHub `700dfec`。Mac 工作区通过 Git 克隆，适配在 `codex/macos-adaptation` 分支完成。Windows 工作区与个人资料保持原样。

## 开发与打包

需要 Node.js 24+，首次执行 `npm ci`，再执行 `npm run check`。`npm run dev` 使用合成库；`npm run build` 后 `npm start` 打开 Electron 桌面。首次启动选择已有 Obsidian 库；选择正式资料库前先完成示例验收。

```sh
npm run desktop:pack:mac
npm run desktop:dist:mac
```

默认按当前 Mac 架构构建：Apple Silicon 输出到 `release/mac-arm64/Distillory.app`，Intel 输出到 `release/mac/Distillory.app`。应用图标取自 `packaging/macos-icon.png`。包内主程序为 `Contents/MacOS/Distillory`。升级并打开萃思后，重新准备和核对原有插件连接。安装包在 `release/`，文件名包含架构。要构建另一架构可追加 `-- --x64` 或 `-- --arm64`；能产出安装包不等于在该硬件上实际通过验收。

日常正式使用只保留 `/Applications/萃思.app` 一份安装；请将整个 `.app` 放入 `/Applications`，不要单独复制内部可执行文件，原位更新并验收通过后及时运行 `npm run clean:artifacts` 清理 `release/` 与测试产物。当前使用本地 ad-hoc 签名，未配置 Developer ID 或 Apple 公证。下载后的系统验证与本地构建启动分别验收。

## 正式签名与公证

Apple 公证需要开发者计划的权限、带私钥的 Developer ID Application 签名身份及公证凭据。免费账号与本地 ad-hoc 签名不能替代这些前提；凭据应放入钥匙串或专用密钥存储，不进入源码。

具备凭据后，需启用 Hardened Runtime、使用 Developer ID 重新签名并构建，再向 Apple 提交。只有收到 Accepted、附加并验证公证票据、通过 Gatekeeper 检查，以及对最终签名成品重做桌面和插件验收后，才标记为已公证。当前预览构建仍关闭公证；生成 DMG 或本地签名验证通过不代表完成公证。

依据：[Apple Developer ID 证书](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)、[Apple 公证要求](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)。

## Mac 操作

- 选择现有 Obsidian 仓库后，默认进入“我的知识库”，专属文件夹为 `KnowledgeWorkbench/`。目录、数量、最近编辑和搜索只显示此范围；左侧“笔记范围”可切到“整个 Obsidian 仓库”。切换前等待保存，原有笔记保持原位置。每次重开默认回到专属空间。
- 使用 ⌘S 保存、⌘N 新建、⌘Z 撤销；复制、粘贴、全选等也使用 Command。
- ⌘W 或关闭按钮先等待保存，再隐藏窗口，保留本地服务和 Codex 面板连接。从 Dock 点图标重开。⌘Q 退出时等待保存，停止服务；保存失败保留窗口并提示处理。
- ⌘⌥S 框选截图。macOS 需要“系统设置 → 隐私与安全性 → 屏幕与系统音频录制”许可；正式应用对应 Knowledge Workbench，开发运行对应 Electron。按系统提示授权并重启。没有授权时提示原因，不把空白屏幕记为采集成功。
- 截图选区按当前显示器的逻辑坐标换算原始像素；单次选区仍不跨屏。真实 Retina、多屏和全屏空间行为需要分别验证。

用户配置、索引和队列默认放在 `~/.knowledge-workbench/`，正文和附件继续在用户选择的库内。不将 Windows 的本机运行配置或加密密钥搬到 Mac；模型设置在本机重新填写。iCloud 的完整下载与两机轮流编辑另行验收。

启动与普通笔记操作不访问钥匙串；实际保存或读取模型密钥时才检查系统加密，并可能出现 macOS 授权提示。加密不可用时拒绝该操作，不退回明文。预览版更换签名后，系统可能要求重新确认钥匙串访问，详见 [Electron safeStorage 说明](https://www.electronjs.org/docs/latest/api/safe-storage/)。

## Codex 插件

桌面“设置 → 准备本地插件”生成本机路径，再按界面命令安装。建议先把应用放到固定位置，再准备插件；移动 `.app` 后重新准备，避免启动配置指向旧位置。开发运行也支持 `npm run plugin:setup`。

开发插件通过 Electron 包提供的实际执行路径找到 `.app/Contents/MacOS/Electron`；成品插件直接使用应用内自带运行时。原生面板与桌面后端必须配套使用。关闭 Mac 窗口后服务仍可用；完全退出后插件可以根据已记录的本机路径唤起后台服务。

## 可重放验收

```sh
npm run check
npm run test:mcp
npm run test:codex-host
npm run test:ui
KWB_TEST_BROWSER=chrome npm run test:panel
KWB_TEST_BROWSER=chrome npm run test:reliability-ui
KWB_TEST_EXE="$PWD/release/mac-arm64/Distillory.app/Contents/MacOS/Distillory" npm run test:ui
```

浏览器协议测试也可不设置 `KWB_TEST_BROWSER`，在 `npx playwright install chromium` 后使用 Playwright Chromium。桌面测试使用带中文及空格路径的系统临时库，验证 Mac 原生菜单、Command 编辑、关闭保留服务、Dock 重开、退出清理，以及桌面生成的插件配置经实际 Electron stdio 连接；全部测试在结束后清理自身临时库。

GitHub `macOS checks and preview` 工作流执行检查、浏览器回归、构建和成品桌面回归，并保存预览构建产物。新增工作流不等于远端 CI 已通过。当前实际验证结果另记于 [实施记录](implementation.md)。屏幕权限、真实输入法、实际 Codex 菜单点击、真实模型和正式 iCloud 库不由这些自动测试代替。

平台行为依据：[Electron 菜单](https://www.electronjs.org/docs/latest/tutorial/menus)、[屏幕采集与授权](https://www.electronjs.org/docs/latest/api/desktop-capturer)、[electron-builder v26 Mac 打包](https://www.electron.build/v26/docs/mac/)。

## 2026-10-11 历史远端核验与主分支集成记录

`805bde2edf21ef2ea93eb851ec644828e25df790` 的 push 运行 [38068956888](https://github.com/Zeen-F/knowledge-workbench/actions/runs/38068956888) 已成功；macOS 15 ARM64 的源码桌面与打包 `.app` 桌面测试分别通过。成品日志在 16:48:57–16:49:14 UTC 完成 21 项检查，包括首次启动、保存、关闭后服务保持、activate 重开、退出后重启、保存失败阻止退出、插件 Electron stdio、默认专属范围、搜索隔离和全库切换。旧运行 `38063619772` 的首窗口超时不能代表此提交的状态。

工件 [11676211954](https://github.com/Zeen-F/knowledge-workbench/actions/runs/38068956888/artifacts/11676211954) 记录当时有效（289086281 字节，SHA-256 为 `0e8408014d218f4200d49c6cfedd21875314ab99b0b0f36c9abebc6e53da7fa7`，到期时间为 2026-10-24，现已过期）。其中安装包版本为 alpha.2；该工件不代表后续集成提交的验证结果。Windows push 运行 [38068956886](https://github.com/Zeen-F/knowledge-workbench/actions/runs/38068956886) 同样成功。部分连接器只列出 PR 事件运行，返回空列表时不能据此断言没有 CI。

集成主分支 `baaa9ad` 时保留 alpha.3 与跨平台描述。下一次 macOS 成品测试将 `.app` 复制到 checkout 外、含中文与空格的临时安装目录再启动，以验证插件配置不依赖构建目录。该步骤仍不是 DMG 挂载安装、下载隔离属性或 Gatekeeper 验收。集成提交在 Linux 云环境通过 `npm run check`（41 项）与 `npm run test:mcp`（9 个工具）；本环境没有 macOS，未运行本机 Mac 安装版或真实 Codex 宿主 UI。集成后的远端结果需再次核对。
