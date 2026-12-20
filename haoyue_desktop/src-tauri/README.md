# haoyue-desktop（Rust / Tauri 2 原生壳）

本目录是 Haoyue（浩玥）桌面端的 Rust 原生壳，对应 Electron 版 `../src/main`。
它复用同一份 Vue 3 渲染层（构建产物 `../out/renderer`），通过 `../src/renderer/src/desktop/tauri-bridge.ts`
注入与 Electron preload 一致的 `window.haoyue` 契约。

迁移背景、能力对照与差异说明见仓库文档：`docs/Rust桌面壳迁移说明-20261220.md`。

## 目录

```
src/
├── main.rs          # 入口：插件、主窗口、关闭到托盘、启动 RT、退出清理
├── commands.rs      # 53 个 Tauri 命令（对应 window.haoyue 全部方法 + 审批弹窗/浮层）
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
├── updates.rs       # 更新检查与状态机（检查 → 引导前往 Releases 下载）
├── envdetect.rs     # 新手引导环境探测（硬件 + Ollama / LM Studio）
├── assets.rs        # 产物中心（扫描 / watch / 缩略图 / 回收站 / 预览）
├── ooxml.rs         # docx / xlsx / pptx → HTML
├── project.rs       # 终端 / Git / worktree / 回滚 / 密钥扫描
└── web_guard.rs     # 可视化浏览器白名单校验
```

## 配置

- `tauri.conf.json`：`withGlobalTauri: true`、`frontendDist: "../out/renderer"`、`beforeBuildCommand: "pnpm build"`、`identifier: com.hoilai.haoyue`、`version: 1.3.49`
- `tauri.windows.conf.json`：Windows 平台覆盖——目标 `nsis`；`resources: { "../runtime/win-x64": "runtime" }` 把受管 Runtime 整目录打进安装包（安装后位于 exe 旁 `runtime\`，与 `paths.rs` 的 exe 相对查找顺序一致）；NSIS 为当前用户安装（`currentUser`）、语言 `SimpChinese`/`English`、`lzma` 压缩
- `capabilities/default.json`：`main`、`computer-overlay` 与 `approval` 三个窗口仅授予 `core:default`
- `build.rs`：`tauri_build::build()`

## 打包分发（NSIS 安装器）

```powershell
pnpm desktop:rust:dist
```

- 不传参时默认 `tauri build --bundles nsis`；第一次会执行 `beforeBuildCommand`（`pnpm build`）并编译 release，随后产出
  `src-tauri/target/release/bundle/nsis/Haoyue_1.3.49_x64-setup.exe`（约 122 MiB）。
- 安装后目录布局：`<安装目录>\haoyue-desktop.exe`（约 20.7 MB）+ `runtime\haoyue.exe` 及配套目录（约 605 MB，解包后总大小约 626 MB）；开始菜单快捷方式与卸载器随装随卸。
- 脚本 `scripts/tauri-dist.mjs` 会先在 `%LOCALAPPDATA%\tauri` 准备并校验 NSIS 3.13 工具链（`NSIS-3.13\`）与 `nsis_tauri_utils-0.6.1` 插件缓存（哈希校验失败/缺失时才下载，顺序为 `TAURI_BUNDLER_TOOLS_GITHUB_MIRROR_TEMPLATE` → `TAURI_BUNDLER_TOOLS_GITHUB_MIRROR` → GitHub 源站），再以 `NSIS_PATH` 指向本地 NSIS 目录调用 `tauri build`，避开国内直连 GitHub 超时与 CLI 自动解压 rename 被杀软占用报 `拒绝访问 (os error 5)` 的问题。非 Windows 平台直接透传 `tauri build`。
- 可选签名：设置 `WINDOWS_CSC_LINK`（或 `CSC_LINK`，支持文件路径 / https URL / Base64 的 `.pfx`）与 `WINDOWS_CSC_KEY_PASSWORD`（或 `CSC_KEY_PASSWORD`）后，脚本会临时把证书导入 `Cert:\CurrentUser\My`，以 `--config` 传入 `bundle.windows.certificateThumbprint`（`sha256` + `http://timestamp.digicert.com`，可用 `WINDOWS_CSC_DIGEST_ALGORITHM` / `WINDOWS_CSC_TIMESTAMP_URL` 覆盖）由 Tauri CLI 调 signtool 签名，结束后自动从证书存储移除并清理临时文件；未设置时保持未签名。
- 更新器仍沿用「检查 GitHub Releases → 引导前往 Releases 下载」；安装器版本从 `tauri.conf.json` / `Cargo.toml` 同步读取。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `HAOYUE_DEV=1` | 开发态行为（默认工作区指向仓库根、允许切换开机自启的判断） |
| `HAOYUE_E2E=1` | E2E 冒烟：跳过阻塞式对话框、跳过真实全局热键注册 |
| `HAOYUE_MANAGED_BY_DESKTOP=1` | 由壳注入给受管 Runtime，表明由桌面端托管 |
| `HAOYUE_RUNTIME_EXECUTABLE` | 显式指定受管 Runtime 可执行文件路径（优先于所有候选） |
| `CARGO_NET_OFFLINE=true` | 依赖已 fetch 后离线编译 |

## 常用命令（在 `haoyue_desktop/` 下）

```powershell
pnpm desktop:rust:prepare # 创建 runtime/win-x64 占位目录（tauri-build 校验 resources 路径存在；dev/test/build 已自动前置）
pnpm build              # 先产出 out/renderer
pnpm desktop:rust:dev   # 开发预览（需先 pnpm build 产出 out/renderer）
pnpm desktop:rust:test  # cargo test
pnpm desktop:rust:build # 仅产出裸可执行文件 target/release/haoyue-desktop.exe
pnpm desktop:rust:dist  # 产出 NSIS 安装器（含 runtime，见上）
cargo fmt     --manifest-path src-tauri/Cargo.toml --check
cargo clippy  --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test    --manifest-path src-tauri/Cargo.toml
cargo check   --manifest-path src-tauri/Cargo.toml
cargo run     --manifest-path src-tauri/Cargo.toml
cargo build --release --manifest-path src-tauri/Cargo.toml
```

- 质量守门：`cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test`（45 条单测）在本地与 CI 的 `desktop` job 均会执行；`pnpm desktop:rust:dist` 由 CI 的 `desktop-rust-package` job（push 触发）做「构建 → 静默安装 → 启动拉起 Runtime → 卸载」冒烟并上传 artifact。
- 版本号：`python version.py check` / `python version.py set X.Y.Z` 同时管理 `tauri.conf.json` 与 `Cargo.toml` 的 `version`（`build.py` 升版时经 `version.py` 自动同步）。
- 渲染层回归：`src/renderer/src/desktop/tauri-bridge.test.ts` 覆盖桥接命令映射、事件订阅与拖放扩展；Electron 版 `src/main/daemon-log.test.ts` 覆盖与 `log.rs` 一致的脱敏顺序。

运行时查找受管 Runtime 的顺序：环境变量 `HAOYUE_RUNTIME_EXECUTABLE` → 安装版查 exe 旁的 `runtime/`、`resources/runtime/` → 仓库内 `haoyue_desktop/runtime/<平台rid>/haoyue(.exe)` → 开发态额外的 `haoyue_cli/bin/...` 候选。

已开启 `tauri` 的 `tray-icon` 与 `devtools` 特性（后者让 release 版 F12 开发者工具同样可用）。

## CI / 发布

- `.github/workflows/ci.yml`：`desktop` job 在 `pnpm build` 后执行 Rust `fmt / clippy / test`；`desktop-rust-package` job（push）复用 `build.py --target portable` 准备 `runtime/win-x64`，再 `pnpm desktop:rust:dist` 并做安装版冒烟，上传 `desktop-rust-windows` artifact。
- `.github/workflows/release.yml`：`desktop-windows` job 在 Electron 打包后构建 Tauri NSIS 安装器并冒烟，以 `Haoyue-Rust-Setup-<版本>-win-x64.exe` 纳入发布资产与 `SHA256SUMS.txt`。配置 `WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD` 时，`scripts/tauri-dist.mjs` 会临时导入证书并通过 `--config` 传入证书指纹交给 Tauri/signtool 签名，Release 校验步骤同时检查 Electron 与 Tauri 两套安装器的 `Get-AuthenticodeSignature` 为 `Valid`；未配置则保持未签名。主推包策略与 Linux 平台决策见仓库根 `RELEASING.md`。