# haoyue-desktop（Rust / Tauri 2 原生壳）

本目录是 Haoyue（浩玥）桌面端的 Rust 原生壳，对应 Electron 版 `../src/main`。
它复用同一份 Vue 3 渲染层（构建产物 `../out/renderer`），通过 `../src/renderer/src/desktop/tauri-bridge.ts`
注入与 Electron preload 一致的 `window.haoyue` 契约。

迁移背景、能力对照与差异说明见仓库文档：`docs/Rust桌面壳迁移说明-20261220.md`。

## 目录

```
src/
├── main.rs          # 入口：插件、主窗口、关闭到托盘、启动 RT、退出清理
├── commands.rs      # 69 个 Tauri 命令（对应 window.haoyue 全部方法 + 审批弹窗/浮层/自绘窗口按钮/内置浏览器）
├── state.rs         # 全局 AppState、主窗口辅助、应用动作队列、退出
├── models.rs        # IPC serde 模型（camelCase，与 src/shared/ipc.ts 对齐）
├── paths.rs         # userData、默认工作区、Runtime 可执行文件解析、app_info
├── util.rs          # 时间/扩展名等小工具
├── daemon.rs        # Daemon 客户端（管道 / socket / TCP + 握手 + 多路复用）
├── connection.rs    # 连接偏好读写与校验
├── supervisor.rs    # 受管 Runtime 拉起、就绪探测、崩溃重启、优雅停止
├── log.rs           # daemon.log 轮转与脱敏
├── events.rs        # daemon 事件副作用（通知 / 浮层 / 托盘刷新 / 广播）
├── notify.rs        # 系统通知
├── overlay.rs       # 电脑操作浮层窗口 + Esc 取消
├── approval.rs      # 审批交互弹窗（主窗口不在前台时置顶展示，允许 / 拒绝 / 在应用中查看）
├── tray.rs          # 系统托盘与最近会话菜单（脏标记看门狗 500ms 防抖 + 1s 最小间隔 + 60s 兜底）
├── shortcuts.rs     # 全局快捷键（专属线程持有 GlobalHotKeyManager）
├── screenshot.rs    # Windows GDI 截图提问
├── updates.rs       # 更新检查 + 后台下载（SHA-256 校验）+ Windows NSIS 静默安装状态机
├── envdetect.rs     # 新手引导环境探测（硬件 + Ollama / LM Studio）
├── assets.rs        # 产物中心（扫描 / watch / 缩略图 / 回收站 / 预览）
├── ooxml.rs         # docx / xlsx / pptx → HTML
├── project.rs       # 终端 / Git / worktree / 回滚 / 密钥扫描
├── browser.rs       # 内置浏览器原生子 WebView（browser 标签，on_navigation 白名单拦截；Windows 使用 WebView2 原生历史栈）
└── web_guard.rs     # 可视化浏览器白名单校验（地址栏 + browser.rs 导航拦截共用）
```

## 更新（Windows 自更新）

- 启动 4 s 后 / 手动「检查更新」→ 读 GitHub Releases 最新正式版，定位 `Haoyue-Rust-Setup-<版本>-win-x64.exe` 与 `SHA256SUMS.txt`（仅信任本仓库 Releases 下载地址）。
- `phase=available → downloading → downloaded`：`ureq` 流式下载到 `userData/updates/`（`.part` 断点文件，进度经 `updates:status-changed` 推送），写完后对整份文件做 SHA-256 并与官方摘要比对；校验失败清理残留、回到 `error` 并提示。
- **断点续传**：下载中断、停滞超时或用户取消时保留 `.part`（重试 / 下次启动可继续）；再次请求带 `Range: bytes=<已有字节>-`，服务器返回 `206` 追加写入（`416` 且 `bytes */总长` 与本地大小一致时直接校验已有文件），返回 `200`（忽略 Range）则截断重下。续传拼接后若 SHA-256 不匹配，自动丢弃旧断点从头重下一次；校验失败则删除 `.part` 并报错。更新安装器与 CUDA12 扩展包共用该逻辑，旧版本残留由下载目录清理时移除。
- **超时与慢源切换**：下载用 `timeout_per_read`（30 s 单次读取停滞超时）而非 `timeout_per_call`（后者是单次 HTTP 交换总时长上限，会把慢速网络下超过 30 s 的大包误杀），另设域名解析 10 s / 连接 15 s / 响应头 20 s 超时；若还有备用源，连接后 25 s 内收到不足 512 KiB 视为过慢并切换下一候选源（保留 `.part` 续传）。
- `updates.install()`：仅当安装包存在且版本匹配时生效 → 隐藏 `cmd.exe` 延时 1 s（等本进程退出）→ 安装器 `/S` 静默安装 → `start` 重新拉起新版本 → 壳走 `shutdown_and_exit` 优雅退出（先停 Runtime）。`cmd.exe` 参数经 `CommandExt::raw_arg` 以 `/D /S /C "<脚本>"` 原样传入（Rust 默认参数转义会把脚本内引号变成 `\"`，`cmd.exe` 不识别，会破坏带空格的安装器 / 重启路径）。
- 非 Windows 或 Release 缺少上述资产时自动降级为 `manualDownload=true`（引导前往 Releases）；「跳过版本 / 切换通道 / 重新检查」会作废在途下载并清理临时文件。
- **镜像回退（国内网络直连 GitHub 受阻时）**：校验清单与安装包均按「官方 GitHub 主站 → 镜像前缀 + 官方 URL」依次尝试；默认镜像 `https://gh-proxy.com/`，可用 `HAOYUE_DOWNLOAD_MIRRORS`（逗号分隔的 `https://.../` 前缀，设为空或 `none` 禁用）覆盖。信任锚点来自 GitHub Release API 资产自带的官方 `digest`（`sha256:<hex>`，不经过镜像）：`SHA256SUMS.txt` 本身先按清单资产摘要校验，再取目标条目并与目标资产摘要交叉核对；任一候选源下载的安装包都必须匹配官方 SHA-256，镜像无法伪造内容。清单暂不可用但 API 提供了目标资产摘要时以 API 摘要兜底。
- 未签名安装器可能触发 SmartScreen；签名复用 `WINDOWS_CSC_LINK`（见 `RELEASING.md`）。
- 测试钩子：设置 `HAOYUE_INSTALL_SCRIPT_OUT=<路径>` 时，`updates.install()` 只把生成的安装脚本写入该文件而不真正拉起安装器，供端到端测试校验脚本内容；未设置钩子时由 `windows_install_launcher_runs_script_without_hook` 用无害 `echo` 替身脚本验证真实 `cmd.exe` 拉起链路。

## 本地模型 GPU 加速（CUDA 12 扩展包）

- Rust 精简安装器默认只带 CPU 后端（不包含 `runtimes/win-x64/native/cuda12/`）。「关于」对话框在 Tauri 壳下显示「本地模型 GPU 加速（CUDA 12）」面板。
- `accel_status()`：仅 Windows 且找到受管 Runtime 时 `supported=true`；当 `runtimes/win-x64/native/cuda12/` 下 `ggml-base.dll`、`ggml-cuda.dll`、`ggml.dll`、`llama.dll`、`mtmd.dll` 五个文件齐全时判定 `installed`，否则 `missing`。非 Windows 或找不到 Runtime 返回 `unsupported`。
- `accel_install()`（异步）：拉取最新 Release → 定位 `Haoyue-Cuda12-Extension-<版本>-win-x64.zip` 与 `SHA256SUMS.txt` → 复用自更新下载器流式下载并校验 SHA-256 到 `userData/accel/`（与自更新共用镜像回退、官方摘要锚定、慢源切换与 `.part` 断点续传，下载前清理旧版本残留但保留当前版本 `.part`）→ 逐条校验 zip 条目（只允许 `runtimes/win-x64/native/cuda12/` 目录条目与其下直接 `*.dll`，拒绝绝对路径、盘符、`..`、子目录与非 dll，且必须包含 `ggml-cuda.dll`）→ 解压到受管 Runtime 目录并删除 zip → 状态变为 `installed`（提示重启应用生效）。进度与状态变更经 `accel:status-changed` 推送。
- `accel_remove()`：仅删除 Runtime 目录下的 `runtimes/win-x64/native/cuda12/`（保留 CPU 后端文件），下载进行中忽略请求；移除后重启应用恢复 CPU 推理。关于页「已安装」状态提供「移除加速扩展（恢复 CPU）」按钮。
- `accel_import()`（异步，关于页「导入本地扩展包（离线）」）：用户在无法直连 GitHub 时可手动下载扩展包 zip 后离线导入——查询最新 Release（GitHub API），用官方资产摘要约束的 `SHA256SUMS.txt` 校验所选文件的 SHA-256（与最新 Release 的 `Haoyue-Cuda12-Extension-<版本>-win-x64.zip` 比对），通过后按同一套安全规则解压到 Runtime 目录，**不删除用户原始 zip**；校验或解压失败会清理残留 `cuda12/` 目录。`HAOYUE_ACCEL_IMPORT_PATH` 为 E2E/自动化钩子（设置后跳过文件选择框）。下载与导入共用同一镜像回退与官方摘要锚定逻辑。
- Release 缺少扩展资产时返回错误提示，不修改本地文件；Electron 版不受影响（继续整包内置 CUDA 12）。

## 配置

- `tauri.conf.json`：`withGlobalTauri: true`、`frontendDist: "../out/renderer"`、`beforeBuildCommand: "pnpm build"`、`identifier: com.hoilai.haoyue`、`version: 1.3.49`
- `tauri.windows.conf.json`：Windows 平台覆盖——目标 `nsis`；`resources: { "../runtime-slim/win-x64": "runtime" }` 把**不含 `cuda12/`** 的精简受管 Runtime 打进安装包（安装后位于 exe 旁 `runtime\`，与 `paths.rs` 的 exe 相对查找顺序一致）；完整 Runtime（含 CUDA 12）另行打成扩展包供按需下载；NSIS 为当前用户安装（`currentUser`）、语言 `SimpChinese`/`English`、`lzma` 压缩
- `capabilities/default.json`：`main`、`computer-overlay` 与 `approval` 三个窗口授予 `core:default`，另为主窗口无边框自绘标题栏放行 `core:window:allow-start-dragging` 与 `core:window:allow-internal-toggle-maximize`；内置浏览器子 WebView（label `browser`）不在白名单内，且远端页面无法调用任何 Tauri 命令
- 内置浏览器历史栈：Windows 下经 `Webview::with_webview` 调用 WebView2 原生 `CanGoBack / CanGoForward / GoBack / GoForward`，并注册 `HistoryChanged` 事件实时同步 `browser:state` 的 `canBack / canForward`（页面加载完成时主动同步兜底），同时读取 `ICoreWebView2::Source()` 修正 `pushState` / 重定向后的地址栏当前条目；重定向 / `history.pushState` 场景与真实历史栈一致；非 Windows 回退 Rust 侧启发式栈。依赖仅在 `cfg(windows)` 目标新增 `webview2-com` 与 `windows-core`（均已在 `Cargo.lock` 中传递存在）。
- `build.rs`：`tauri_build::build()`

## 打包分发（NSIS 安装器）

```powershell
pnpm desktop:rust:dist
```

- 不传参时默认 `tauri build --bundles nsis`；第一次会执行 `beforeBuildCommand`（`pnpm build`）并编译 release，随后产出
  `src-tauri/target/release/bundle/nsis/Haoyue_1.3.49_x64-setup.exe`（CPU 精简包，实测 35.54 MiB）；同时产出 CUDA12 扩展包 `haoyue_desktop/dist/Haoyue-Cuda12-Extension-<版本>-win-x64.zip`（实测 213.5 MiB）。
- `scripts/tauri-dist.mjs`（Windows）会在构建前：① 把 `runtime/win-x64` 复制为 `runtime-slim/win-x64`（跳过 `runtimes/win-x64/native/cuda12`）供 `tauri.windows.conf.json` 打进安装器；② 用系统 `tar.exe` 把 `runtimes/win-x64/native/cuda12` 打成 `dist/Haoyue-Cuda12-Extension-<版本>-win-x64.zip`；构建完成后在日志打印安装器与扩展包体积。
- 安装后目录布局：`<安装目录>\haoyue-desktop.exe` + `runtime\haoyue.exe` 及 CPU native 库（`avx2/llama.dll` 等，约百 MB 量级）；CUDA 12 加速文件不在安装器内，用户在「关于」中按需下载扩展（约 213 MiB 压缩包），解压后位于 `runtime\runtimes\win-x64\native\cuda12\` 并重启生效；开始菜单快捷方式与卸载器随装随卸。
- 脚本 `scripts/tauri-dist.mjs` 会先在 `%LOCALAPPDATA%\tauri` 准备并校验 NSIS 3.13 工具链（`NSIS-3.13\`）与 `nsis_tauri_utils-0.6.1` 插件缓存（哈希校验失败/缺失时才下载，顺序为 `TAURI_BUNDLER_TOOLS_GITHUB_MIRROR_TEMPLATE` → `TAURI_BUNDLER_TOOLS_GITHUB_MIRROR` → GitHub 源站），再以 `NSIS_PATH` 指向本地 NSIS 目录调用 `tauri build`，避开国内直连 GitHub 超时与 CLI 自动解压 rename 被杀软占用报 `拒绝访问 (os error 5)` 的问题。非 Windows 平台直接透传 `tauri build`。
- 可选签名：设置 `WINDOWS_CSC_LINK`（或 `CSC_LINK`，支持文件路径 / https URL / Base64 的 `.pfx`）与 `WINDOWS_CSC_KEY_PASSWORD`（或 `CSC_KEY_PASSWORD`）后，脚本会临时把证书导入 `Cert:\CurrentUser\My`，以 `--config` 传入 `bundle.windows.certificateThumbprint`（`sha256` + `http://timestamp.digicert.com`，可用 `WINDOWS_CSC_DIGEST_ALGORITHM` / `WINDOWS_CSC_TIMESTAMP_URL` 覆盖）由 Tauri CLI 调 signtool 签名，结束后自动从证书存储移除并清理临时文件；未设置时保持未签名。
- 更新器：Windows 打包版内置「检查 → 后台下载 → `SHA256SUMS.txt` 校验 → NSIS `/S` 静默安装 → 重启」闭环（见上文「更新」）；安装器版本从 `tauri.conf.json` / `Cargo.toml` 同步读取。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `HAOYUE_DEV=1` | 开发态行为（默认工作区指向仓库根、允许切换开机自启的判断） |
| `HAOYUE_E2E=1` | E2E 冒烟：跳过阻塞式对话框、跳过真实全局热键注册；同时放开仅 debug 构建可用的 E2E 探针命令 |
| `HAOYUE_MANAGED_BY_DESKTOP=1` | 由壳注入给受管 Runtime，表明由桌面端托管 |
| `HAOYUE_RUNTIME_EXECUTABLE` | 显式指定受管 Runtime 可执行文件路径（优先于所有候选） |
| `CARGO_NET_OFFLINE=true` | 依赖已 fetch 后离线编译 |
| `HAOYUE_INSTALL_SCRIPT_OUT` | 测试钩子：`updates.install()` 只把生成的安装脚本写入该路径，不真正拉起安装器 |
| `HAOYUE_DOWNLOAD_MIRRORS` | 更新 / 扩展包下载的镜像前缀列表（逗号分隔、`https://` 开头且以 `/` 结尾，最多 5 个；未设置默认 `https://gh-proxy.com/`，设为空或 `none` 禁用） |
| `HAOYUE_ACCEL_IMPORT_PATH` | 测试/自动化钩子：`accel_import` 跳过文件选择框，直接导入指定 zip 路径 |

## 常用命令（在 `haoyue_desktop/` 下）

```powershell
pnpm desktop:rust:prepare # 创建 runtime/win-x64 与 runtime-slim/win-x64 占位目录（tauri-build 校验 resources 路径存在；dev/test/build 已自动前置）
pnpm build              # 先产出 out/renderer
pnpm desktop:rust:dev   # 开发预览（需先 pnpm build 产出 out/renderer）
pnpm desktop:rust:test  # cargo test
pnpm desktop:rust:build # 仅产出裸可执行文件 target/release/haoyue-desktop.exe
pnpm desktop:rust:dist  # 产出 NSIS 安装器（含 runtime，见上）
pnpm test:e2e:tauri     # Rust 壳 UI 冒烟（需先 pnpm build + cargo build 产出 debug 可执行文件）
cargo fmt     --manifest-path src-tauri/Cargo.toml --check
cargo clippy  --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test    --manifest-path src-tauri/Cargo.toml
cargo check   --manifest-path src-tauri/Cargo.toml
cargo run     --manifest-path src-tauri/Cargo.toml
cargo build --release --manifest-path src-tauri/Cargo.toml
```

- 质量守门：`cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test`（105 条测试，覆盖 25 个 Rust 源文件、71 个 Tauri 命令（含 2 个仅 debug + `HAOYUE_E2E=1` 可用的 E2E 探针命令）；含假 daemon 的请求多路复用、错误码映射、断线重连、超时、配置切换、局域网证明握手、supervisor 重启退避与 `stop_child` 真实子进程回收、`MockRuntime` 下 `watch_daemon_exit_loop` 的退出回收 → 退避计时 → 自动重启闭环、`updates` 下载校验/官方摘要锚定/镜像回退/`Range` 断点续传/续传被篡改断点丢弃重下/服务器忽略 Range 重新下载/416 完成态直通/慢源切换判定/真实安装脚本拉起（含无钩子真实 `cmd.exe` 执行）、CUDA12 扩展检测/解压/卸载/本地导入/本地假 HTTP Release 端到端/恶意 zip 拒绝、supervisor 真实替身进程连续崩溃到上限、Windows WebView2 原生历史栈快照优先与 `pushState` 地址栏同步等）在本地与 CI 的 `desktop` job 均会执行；`pnpm desktop:rust:dist` 由 CI 的 `desktop-rust-package` job（push 触发）做「体积趋势记录与扩展包拆分校验（安装器 < 60 MiB）→ 静默安装 → 断言无 cuda12 且含 CPU native → 启动拉起 Runtime → 卸载」冒烟，并上传安装器与扩展包 artifact；`pnpm test:e2e:tauri` 在 `desktop` job 通过 WebView2 CDP 驱动 debug 应用跑 6 项 UI 冒烟（主窗口 / 自绘最大化还原 / 设置 17 分区 / 关于页 CUDA 12 面板 / 审批弹窗 / 托盘与快捷键探针）。
- UI 端到端冒烟（`e2e/tauri-ui-smoke.mjs`）：仅 Windows，需先 `pnpm build` 与 `cargo build --manifest-path src-tauri/Cargo.toml`。主进程在 debug 且 `TAURI_WEBVIEW_AUTOMATION=true` 时会把 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 透传给主窗口、审批弹窗与操作浮层（`paths::automation_browser_args()`），脚本用 WebView2 CDP 驱动并在结束时清理应用进程；`tauri-driver 2.2 + msedgedriver` 因 EdgeDriver 临时用户数据目录与 Tauri `app_local_data_dir` 不兼容未采用。
- 版本号：`python version.py check` / `python version.py set X.Y.Z` 同时管理 `tauri.conf.json` 与 `Cargo.toml` 的 `version`（`build.py` 升版时经 `version.py` 自动同步）。
- 渲染层回归：`src/renderer/src/desktop/tauri-bridge.test.ts` 覆盖桥接命令映射（含 `web.browser` 原生浏览器方法与 `accel` 加速扩展方法）、事件订阅与拖放扩展；`tauri-window.test.ts` 覆盖自绘窗口控制按钮桥接；`native-browser-bounds.test.ts` 覆盖内置浏览器占位元素 → 物理像素边界换算；Electron 版 `src/main/daemon-log.test.ts` 覆盖与 `log.rs` 一致的脱敏顺序。

运行时查找受管 Runtime 的顺序：环境变量 `HAOYUE_RUNTIME_EXECUTABLE` → 安装版查 exe 旁的 `runtime/`、`resources/runtime/` → 仓库内 `haoyue_desktop/runtime/<平台rid>/haoyue(.exe)` → 开发态额外的 `haoyue_cli/bin/...` 候选。

已开启 `tauri` 的 `tray-icon`、`devtools`（release 版 F12 开发者工具同样可用）与 `unstable`（`Window::add_child` 原生子 WebView，供内置浏览器使用）特性。
主窗口采用无边框（`decorations(false)`）+ 渲染层自绘标题栏：`AppTitleBar.vue` 在 Tauri 下渲染最小化 / 最大化 / 关闭按钮，拖动与双击最大化由 `data-tauri-drag-region` 驱动，窗口控制命令为 `window_minimize` / `window_toggle_maximize` / `window_maximized` / `window_close`。

## CI / 发布

- `.github/workflows/ci.yml`：`desktop` job 在 `pnpm build` 后执行 Rust `fmt / clippy / test`；`desktop-rust-package` job（push）复用 `build.py --target portable` 准备 `runtime/win-x64`，再 `pnpm desktop:rust:dist`（产出精简安装器与 CUDA12 扩展包）并做安装版冒烟，上传 `desktop-rust-windows` artifact（含扩展包）。
- `.github/workflows/release.yml`：`desktop-windows` job 在 Electron 打包后构建 Tauri NSIS 安装器并冒烟（含安装器 < 60 MiB 体积检查、安装后无 `cuda12` 断言与作业摘要体积记录），以 `Haoyue-Rust-Setup-<版本>-win-x64.exe` 纳入发布资产与 `SHA256SUMS.txt`，并将 `Haoyue-Cuda12-Extension-<版本>-win-x64.zip` 一并纳入资产与 `SHA256SUMS.txt`。配置 `WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD` 时，`scripts/tauri-dist.mjs` 会临时导入证书并通过 `--config` 传入证书指纹交给 Tauri/signtool 签名，Release 校验步骤同时检查 Electron 与 Tauri 两套安装器的 `Get-AuthenticodeSignature` 为 `Valid`；未配置则保持未签名。主推包策略与 Linux 平台决策见仓库根 `RELEASING.md`。