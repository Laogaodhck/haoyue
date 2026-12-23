# Haoyue 发布手册

面向维护者。Haoyue 采用「统一版本号 + Git Tag 驱动」的发布流程：CLI、桌面端与 npm 包共享同一个版本号（`major.minor.patch`），推送 `vX.Y.Z` tag 后由 GitHub Actions 自动完成构建与发布。

## 版本号来源

统一版本号同时存在于以下四处，必须始终一致，统一由 `version.py` 管理：

| 位置 | 作用 |
| --- | --- |
| `haoyue_cli/Ui/Banner.cs` | CLI 横幅与版本输出的展示来源 |
| `haoyue_desktop/package.json` | 桌面端应用与安装包版本 |
| `haoyue_runtime/Providers/ApiVersionContract.cs` | 运行时产品版本（连接器 `minRuntimeVersion` 的比对基准） |
| `packaging/npm/staging/packages/*/package.json` | npm 包快照（含 optionalDependencies 平台子包） |

- **CI 强校验**：每次推送 `main` 时运行 `python version.py check`，版本漂移直接失败；发布流水线额外校验 tag 与版本号一致。
- **本地构建自动同步**：`build.py` 默认将版本号 patch+1 并同步全部版本源（构建失败自动回滚）；加 `--use-current-version` 则不递增（CI 使用该模式）。
- 查看与手动操作：`python version.py`（报告）、`current`（输出统一版本）、`set X.Y.Z`（一键同步）。

## 构建后端与锁文件（维护者必读）

Haoyue 用 `packages.lock.json` 锁定依赖图（`Directory.Build.props` 开启 `RestorePackagesWithLockFile`），CI 以 locked-mode 还原。**仓库基准口径固定为「无 RID + 默认 CPU 后端」**，原因是锁文件会同时记录「直接引用集合」和「RID 段」：

| 构建方式 | 对锁文件的影响 |
| --- | --- |
| `dotnet restore Haoyue.slnx`（默认） | 与基准一致，不产生变更 |
| `-r win-x64`（发布） | 追加 `net10.0/win-x64` 组 |
| `-p:LlamaBackend=Cuda12` | 把 `LLamaSharp.Backend.Cuda12` 记为直接引用，`Backend.Cpu` 降为传递依赖 |

因此**带 RID 或 GPU 后端的构建必然改写锁文件**。若随代码提交，CI 第一道 `dotnet restore --locked-mode` 就会 NU1004 失败。

约定：

- 改依赖后按基准口径重算：`dotnet restore Haoyue.slnx --force-evaluate`，一次提交到位。
- `build.py` 在 GPU/RID 发布结束后会自动把「本次构建新造成」的锁文件漂移还原（构建前已存在的改动不会被触碰）；手工 `dotnet publish` 后请自行 `git checkout -- '*packages.lock.json'`。
- CI 的 `.NET build & test` 作业末尾有漂移守卫：锁文件被改写即失败并给出修复命令。

### SDK 版本必须与锁文件一致（global.json 精确固定）

锁文件不只记录项目里写明的包，还记录 **SDK 隐式注入**的两个包：

| 隐式包 | 来源 | 版本取自 |
| --- | --- | --- |
| `Microsoft.NET.ILLink.Tasks` | 裁剪（`PublishTrimmed`） | SDK 内置 `KnownILLinkPack` 的 `ILLinkPackVersion` |
| `Microsoft.AspNetCore.App.Internal.Assets` | Web SDK 静态资源 | SDK 内置 `KnownAspNetCorePack` 的目标版本 |

这两个版本跟 **SDK 捆绑的运行时补丁号**绑定（例如 SDK `10.0.401` 捆运行时 `10.0.12`，两者即为 `10.0.12`）。所以只要 CI 换到更新的 SDK 补丁，`--locked-mode` 就会报 `NU1004: version has changed from [10.0.12, ) to [10.0.13, )`——**跟代码无关，纯粹是工具链漂移**。

因此仓库用 `global.json` 把 SDK 精确固定（`"rollForward": "disable"`），所有工作流的 `setup-dotnet` **不写 `dotnet-version`**，一律跟随 `global.json`（单一真相源）。

升级 SDK 的正确姿势：

```bash
# 1. 改 global.json 的 sdk.version（安装好目标 SDK 后）
# 2. 按基准口径重算锁文件
dotnet restore Haoyue.slnx --force-evaluate
# 3. 用 locked-mode 自证一致
dotnet restore Haoyue.slnx --locked-mode   # 必须 exit 0
# 4. global.json 与锁文件一起提交（分两次提交会让 CI 必然红一次）
```

## 更新日志（CHANGELOG.md）

根目录 [CHANGELOG.md](CHANGELOG.md) 是用户可见变化与工程护栏调整的唯一汇总：

- 日常改动写入 `## [未发布]`，按「安全 / 修复 / 工程护栏 / 桌面」分组；
- 发版时把 `[未发布]` 改为 `[X.Y.Z] - YYYY-MM-DD`，并在顶部新开一个空的 `[未发布]`；
- GitHub Release 正文直接引用该版本条目，不再手写第二份变更说明。

## 标准发版流程

```bash
# 1. 同步版本号并自检
python version.py set 1.4.0
python version.py check --tag v1.4.0

# 2. 更新 CHANGELOG：[未发布] → [1.4.0] - YYYY-MM-DD，并新开 [未发布]

# 3. 提交并打标签推送
git add -A
git commit -m "chore: 发布 v1.4.0"
git tag v1.4.0
git push origin main --tags
```

4. 观察 Actions → 「Release」流水线（约 15–25 分钟）：

   `validate`（版本校验）→ `verify`（标签溯源 + 全量 lint / format / test 门禁）→ `cli`（6 平台 CLI 打包，配置了 NPM_TOKEN 则同步发布 npm）→ `desktop-windows` / `desktop-linux`（并行）→ `release`（创建 GitHub Release 并附全部产物与校验和）。

5. 在 GitHub Releases 核对产物（见下表）。

## 发布门禁与升级数据保护

- **Release `verify` 作业**：位于 `validate` 之后，`cli` / `desktop-windows` / `desktop-linux` 全部依赖它。标签发布（`vX.Y.Z`）要求：标签提交是 `main` 的祖先（`compare/main...<sha>` 为 `ahead` 或 `identical`），且该提交最新一次已完成的 `ci.yml` 运行结论为 `success`；`workflow_dispatch` 干跑不创建 Release，跳过来源校验。随后执行 `version.py check`、`dotnet restore --locked-mode` / 构建 / `generate_ts_sdk.py --check` / 全量测试、前端 `lint` / `format:check` / `typecheck` / `test:coverage` / `contract:check` / `guard:components` / `guard:tauri-contract` / `build`、Rust `cargo fmt --check` / `clippy --all-targets -D warnings` / `test --all-targets`。打标签前应先在 `main` 上等待 CI 全绿，再推 tag。
- **升级前 SQLite 快照**：Windows Rust 壳在 `updates::install()` 拉起安装器前调用安装目录的 `runtime\haoyue.exe db backup <dest>`，把快照写入 `~/.haoyue/backups/pre-upgrade/haoyue-<from>-to-<to>-<时间戳>.db`（每对版本保留最新 5 份）。备份失败时中止升级，保留已下载安装器与「下载完成」状态并提示错误；`HAOYUE_INSTALL_SCRIPT_OUT` 测试钩子路径不触发备份。
- **手动备份 / 恢复**：
  - `haoyue db backup [path]`：生成一致性快照（SQLite 在线 `BackupDatabase` + `PRAGMA integrity_check`）；不传路径时写入 `~/.haoyue/backups/haoyue-yyyyMMdd-HHmmss.db` 并自动保留最新 10 份。
  - `haoyue db restore <path>`：需先退出桌面端 / daemon；校验源快照非空且完整性通过后覆盖当前数据库，再校验目标库完整性并提示重启生效。
  - 升级冒烟（`haoyue_desktop/scripts/upgrade-smoke.ps1`）在升级到目标版本后会使用隔离的 `HAOYUE_HOME` 实跑一次 `runtime\haoyue.exe db backup / restore` 并断言语义产物存在。

## 双壳收敛与 i18n 边界

**双壳（Electron 与 Rust / Tauri 2）共用同一份渲染层**（`haoyue_desktop/src/renderer/`）与统一 `DesktopApi` 契约：

- Electron 是 Windows 主推与 Linux 唯一形态；Tauri 仅面向 Windows x64 灰度同发（macOS 不做桌面端）。两套壳不各自维护页面，差异只落在 Electron preload / 主进程与 `src/renderer/src/desktop/tauri-bridge.ts`、`tauri-window.ts` 及 Rust 原生模块。
- Tauri 关闭 `withGlobalTauri`，渲染层通过 `@tauri-apps/api` 的 `invoke` / `isTauri` / `listen` / `getCurrentWebview` 访问原生能力，不再依赖 `window.__TAURI__`；CSP 为显式白名单（默认 `'self'`，按需放行 IPC、子框架与本地开发连接）。审批弹窗与电脑操作浮层为 Vite 多页入口（`approval.html` / `overlay.html` + 模块脚本），与主界面共用构建产物。
- 新增前端能力优先放在共享渲染层与组合式模块中；仅当 Electron 与 Tauri 都存在平台实现时才写入对应桥接，不引入第二套 UI 框架或状态管理库。

**国际化（i18n）边界**：

- 当前桌面端界面文案仅提供简体中文，未接入 i18n 字典或语言切换；`README_EN.md` 与英文文档是文档翻译，不代表界面支持英文。
- 新增界面文案、错误提示与无障碍标签统一使用简体中文；RPC / 协议错误码（`DaemonErrorCode` 等）保持语言无关，由界面层映射展示文案。
- 未来引入多语言时：字典与格式化必须落在共享渲染层（单一入口同时覆盖 Electron 与 Tauri）；Rust 侧原生菜单、托盘、通知、安装器文案与 Electron 主进程菜单 / 更新提示需同步接入同一语言选择并保持一致；在完成上述两侧同步前不发布单壳多语言。
## 发布产物

| 产物 | 说明 |
| --- | --- |
| `haoyue-cli-<版本>-<rid>.zip / .tar.gz` | CLI 自包含二进制 ×6（win/linux/macos × x64/arm64）；Windows 为 `.zip`，其余为 `.tar.gz` |
| `Haoyue-Setup-<版本>-win-x64.exe` | Windows NSIS 安装包（Electron 壳，**当前主推包**；配置签名证书后自动 Authenticode 签名；未配置则未签名，安装时有 SmartScreen 提示） |
| `Haoyue-Rust-Setup-<版本>-win-x64.exe` | Windows NSIS 安装包（Rust / Tauri 2 原生壳，灰度同发；内含 CPU 精简 `runtime\`（无 `cuda12`），安装包约 36 MiB；复用 `WINDOWS_CSC_LINK` 签名；不进入 `latest.yml` 自动更新链路，而是由 Rust 壳内置更新下载器直接读取本资产 + `SHA256SUMS.txt` 校验后应用内静默安装） |
| `Haoyue-Cuda12-Extension-<版本>-win-x64.zip` | Rust 壳的 CUDA 12 加速扩展包（约 214 MiB，按需下载；在「关于 → 本地模型 GPU 加速（CUDA 12）」下载并校验后解压到安装目录 `runtime\runtimes\win-x64\native\cuda12\`，重启生效；随 `SHA256SUMS.txt` 校验） |
| `latest.yml` + `Haoyue-Setup-<版本>-win-x64.exe.blockmap` | 应用内自动更新元数据（electron-updater GitHub provider）：`latest.yml` 给出最新版本号 / 下载地址 / SHA-512，`.blockmap` 支持增量下载；两者与安装包一起随 Release 上传，`latest.yml` 的 `path` 必须与安装包文件名一致（由 `package.json` 的 `build.win.artifactName` 保证）。**每个正式版本的 Release 都不能省略这两个文件**，否则已安装桌面端检查更新会失败；只指向 Electron 安装器，切换主推包前不得改动 |
| `Haoyue-portable-<版本>-win-x64.zip` | Windows 免安装便携版 |
| `Haoyue-portable-<版本>-linux-x64.tar.gz` | Linux 免安装便携版 |
| `Haoyue-<版本>_amd64.deb` / `Haoyue-<版本>.x86_64.rpm` | Debian/Ubuntu 与 RHEL/Fedora 安装包 |
| `SHA256SUMS` | 全部产物的 SHA-256 校验和（GNU coreutils 格式，`sha256sum -c SHA256SUMS` 核对） |
| `sbom.cdx.json` | CycloneDX 1.5 软件物料清单（由 `tools/generate_sbom.py` 汇总 `pnpm-lock.yaml`、`Cargo.lock` 与各 `packages.lock.json` 生成，纳入 `SHA256SUMS` 的 `dist/sbom.cdx.json`）；Release 作业同时用 `actions/attest-build-provenance` 对 `dist/*` 生成构建来源证明（需 `id-token: write` / `attestations: write`） |
| npm `haoyue-cli` 及平台子包 | 需配置 `NPM_TOKEN`，见下文 |

## Windows 代码签名（可选，一次性配置）

流水线会读取两个仓库 secret，交由 electron-builder 对安装包与便携版 exe 做 Authenticode 签名：

| Secret | 内容 |
| --- | --- |
| `WINDOWS_CSC_LINK` | PFX 证书的 base64 文本、本地路径或 https URL（electron-builder 的 `CSC_LINK`） |
| `WINDOWS_CSC_KEY_PASSWORD` | PFX 密码（`CSC_KEY_PASSWORD`） |

未配置时两个变量为空串，electron-builder 自动跳过签名，产物保持可用但带 SmartScreen 提示。签名后再分发到用户手上可减少「未知发布者」警告；证书轮换时只需更新 secret，无需改流水线。

同一组 secret 也会被 Rust 壳打包脚本（`haoyue_desktop/scripts/tauri-dist.mjs`）读取：脚本按相同约定解析证书（文件路径 / https URL / Base64 `.pfx`），临时导入当前用户证书存储，通过 `--config` 把 `bundle.windows.certificateThumbprint`、`sha256` 摘要与时间戳地址传给 Tauri CLI（由 signtool 完成签名），构建结束（无论成败）移除临时证书。可选覆盖变量：`WINDOWS_CSC_DIGEST_ALGORITHM`、`WINDOWS_CSC_TIMESTAMP_URL`（默认 `http://timestamp.digicert.com`）。

配置与排查要点：

1. 将代码签名证书（EV / OV PFX）转为 base64 写入 `WINDOWS_CSC_LINK`，PFX 密码写入 `WINDOWS_CSC_KEY_PASSWORD`；也可直接填 https URL。
2. 配置后重新触发 Release 流水线，`desktop-windows` 作业会先由 electron-builder 对 Setup 与便携版 exe 做 Authenticode 签名（含 RFC 3161 时间戳），Tauri 壳安装器随后以同一证书签名；两套安装器都会执行 `Get-AuthenticodeSignature`，任一状态不是 `Valid` 时直接失败，避免发布未签名或证书链不完整的包。
3. 本地复核：`Get-AuthenticodeSignature .\publish\Haoyue-Setup-<版本>-win-x64.exe | Format-List Status, StatusMessage, SignerCertificate`（Tauri 安装器对 `haoyue_desktop\src-tauri\target\release\bundle\nsis\Haoyue_*_x64-setup.exe` 同样复核）；若流水线在校验步骤失败，优先检查 PFX 是否过期、密码是否正确以及证书链是否包含中间证书。
4. 若仓库改用硬件令牌 / 云签名服务（Azure Trusted Signing 等），保留两个 secret 的注入位置，改为在 `desktop-windows` 作业调用对应签名工具即可；校验步骤无需改动。

**应用内更新的签名强制**：Rust 壳在 Windows 拉起已下载安装器前会调用系统 `Get-AuthenticodeSignature` 校验（存在 `HAOYUE_INSTALL_SCRIPT_OUT` 测试钩子时跳过）：状态为 `Valid` 放行；`NotSigned` 仅在构建期未设置 `HAOYUE_REQUIRE_SIGNED_UPDATE=1` 时放行；`HashMismatch` / `NotTrusted` / `UnknownError` 等一律拒绝。`release.yml` 在 `secrets.WINDOWS_CSC_LINK` 非空时自动为 Rust 构建注入 `HAOYUE_REQUIRE_SIGNED_UPDATE=1`，即配置证书后的正式包会拒绝未签名安装器；未配置证书的过渡版本仍允许未签名自更新以保持兼容。

**自有下载镜像**：`release.yml` 将仓库变量 `vars.HAOYUE_OFFICIAL_MIRROR_BASE`（逗号分隔的镜像前缀，如自有对象存储 / CDN）注入 Rust 构建期 `HAOYUE_OFFICIAL_MIRROR_BASE`。运行期镜像候选顺序为：`HAOYUE_DOWNLOAD_MIRRORS` 显式覆盖（空串或 `none` 禁用）→ 构建期自有前缀 → 默认兼容镜像 `https://gh-proxy.com/`；无论走哪个源，安装器 / 扩展包都必须通过 GitHub Release API 官方资产 `digest` 与 `SHA256SUMS.txt` 双重校验。

## Windows 主推包决策（Electron 与 Rust / Tauri 双轨）

当前执行**双轨灰度**：`Haoyue-Setup`（Electron）为默认推荐与自动更新通道，`Haoyue-Rust-Setup`（Tauri 2 原生壳）同名发布供先行试用。公共说明与 Release Notes 按以下口径书写：

- 默认下载 / 普通用户：选择 `Haoyue-Setup-<版本>-win-x64.exe`；`latest.yml` 与 `.blockmap` 只服务这套安装包。
- 愿意尝鲜 / 关注体积与内存：选择 `Haoyue-Rust-Setup-<版本>-win-x64.exe`（CPU 精简安装器约 36 MiB、安装后约 120 MB 量级；GPU 加速通过「关于 → 本地模型 GPU 加速（CUDA 12）」按需下载 `Haoyue-Cuda12-Extension-<版本>-win-x64.zip` 扩展包，约 213 MiB，解压到安装目录 `runtime\` 下并重启生效；无法直连 GitHub 时下载会自动回退镜像（默认 `https://gh-proxy.com/`，可用 `HAOYUE_DOWNLOAD_MIRRORS` 覆盖或禁用，仍以 GitHub Release API 官方资产摘要与 `SHA256SUMS.txt` 校验；主站可通但过慢时自动切换备用源；下载中断/取消后重试从 `.part` 断点续传），也可在关于页「导入本地扩展包（离线）」选择手动下载的 zip（同样先校验官方 SHA-256 再解压，不删除原始 zip）；与 Electron 共用 `%APPDATA%\haoyue-desktop` 数据目录）；不接入 `electron-updater`，但 Rust 壳自带应用内更新下载器：检查到新版本后后台下载本资产，按同一 Release 的 `SHA256SUMS.txt` 做 SHA-256 校验，再拉起 NSIS 静默安装（`/S`）并重启。发布时这三个资产名（`Haoyue-Rust-Setup-<版本>-win-x64.exe`、`Haoyue-Cuda12-Extension-<版本>-win-x64.zip`、`SHA256SUMS.txt`）必须保持原样：缺少安装器或清单时 Rust 壳自动降级为「前往 Releases 手动下载」；缺少扩展包时关于页返回明确错误提示，不影响 CPU 后端运行。
- 两套安装器使用不同安装目录（Electron 默认 `%LOCALAPPDATA%\Programs\haoyue-desktop`，Tauri `%LOCALAPPDATA%\Haoyue`），可并存但同一时刻只运行一个（单实例锁按数据目录生效，切换前请退出另一套）。

**切换 Tauri 为 Windows 主推包的准入清单**（全部满足后再改 Release Notes 与下载入口）：

1. 连续至少 2 个正式版本 `desktop-rust-package` 与 Release Tauri 步骤在 GitHub runner 全绿，且 `Haoyue-Rust-Setup` 进入 `SHA256SUMS.txt` 并签名 `Valid`。
2. 自建更新下载器（`ureq` 下载 + 校验 + 拉起 NSIS 静默安装）落地并通过实机升级验证，取代「前往 Releases 手动下载」。（代码已落地：下载 + `SHA256SUMS.txt` SHA-256 校验 + `/S` 静默安装 + 重启拉起，见 `docs/Rust桌面壳迁移说明-20261220.md` §7.4；v1.3.50 已验证 Release 资产、SHA-256、安装态与真实扩展包解压，见 §7.7；剩余完整 GUI 升级端到端需「旧版 → 新版」两个 Release。）
3. `applyUpdate` 等「重启并安装」相关路径在 Tauri 壳上与 Electron 行为对齐，且关于页/自动检查提示无误导。
4. 关键用户路径（审批交互弹窗、BrowserPanel、托盘菜单、全局快捷键、拖放附件、截图、电脑操作浮层）在 Windows 10/11 实机完成回归。
5. `latest.yml` / 安装器命名约定明确迁移方案（例如保留 `Haoyue-Setup` 命名或提供过渡期），并同步更新本文件与 README。

## Linux 桌面端更新策略

Linux 官方产物为 `deb / rpm / tar.gz`，没有 AppImage 自更新载体，因此不启用 `electron-updater` 静默安装，而是采用「自动检查 + 引导下载」模式：

- 打包版启动后由主进程 `createUpdateManager`（`platform === 'linux'` 分支）静默请求 GitHub Releases 最新正式版并比较版本号；
- 发现新版本时 `UpdateStatus.phase = 'available'` 且 `manualDownload = true`，关于页展示「前往下载」与「跳过此版本」，不显示下载进度；
- 手动「检查更新」会重新纳入已跳过版本；检查失败（离线 / 限流 / 超时）展示错误信息并可重试；
- Windows 平台行为不变：`electron-updater` 静默下载，下载完成后在关于页「重启并安装」。

- `.github/workflows/release.yml` 的 `desktop-windows` 作业会在打包 Rust 壳时检查安装器体积（预算 < 60 MiB）并把安装器、CUDA12 扩展包（`Haoyue-Cuda12-Extension-<版本>-win-x64.zip`）一并纳入 `dist/desktop-win/` 与 `SHA256SUMS.txt`，同时在作业摘要中记录体积趋势。

### Release 实跑验收记录

- **v1.3.50（2026-12-21，首次实跑）**：Release run `50729917797` 全绿，main CI run `50729899565` 六作业全绿；Release 资产含 `Haoyue-Rust-Setup-1.3.50-win-x64.exe`（35.55 MiB）、`Haoyue-Cuda12-Extension-1.3.50-win-x64.zip`（213.55 MiB）与 `SHA256SUMS.txt`（15 行，两资产条目在内），下载后 SHA-256 与清单一致；真实安装器静默安装到临时目录验证了 CPU 精简布局（无 `cuda12`、含 `avx2/llama.dll`）、启动拉起安装目录 `runtime\haoyue.exe`、卸载无残留；真实扩展包经 `accel::finish_extension_zip` 校验解压并通过 `remove_cuda_files` 移除。签名校验步骤因 secrets 未配置 skipped；应用内升级与 GUI 扩展下载端到端待可直连 GitHub 的网络及下一版本继续验证（详见迁移说明 §7.7、§8）。
- **后续链路实测（未发版，迁移说明 §7.8）**：用真实 v1.3.50 Release 实测生产下载函数的镜像回退（直连 `github.com` 超时后经 `gh-proxy.com` 下载安装器 35.5 MiB 并通过官方资产摘要校验）与本地 zip 导入（真实扩展包 213.5 MiB 校验并解压 5 个 CUDA DLL）；带界面的完整升级/扩展安装待下个版本发布时走查。
- **断点续传实测（未发版，迁移说明 §7.9）**：真实 v1.3.50 安装器下载至约 4 MiB 取消（保留 `.part` 4,210,480 字节）→ 重试从断点偏移续传（主站过慢自动切备用源）→ 37,277,955 字节落盘并通过官方 SHA-256 校验，续传阶段 93.9s；同时修复下载 `timeout_per_call` 误杀慢速大包、Windows 安装脚本 `cmd.exe` 引号转义两个问题。带界面的完整升级/扩展安装仍待下个版本发布时走查。
- **v1.3.51（2026-12-21，第十二轮）**：Release run `50799478997` 全绿，main CI run `50799417201` 六作业与 CodeQL run `50799417198` 全绿；Release 共 16 个资产，含 `Haoyue-Rust-Setup-1.3.51-win-x64.exe`（37,326,576 字节，SHA-256 `8425f5bd…0e837a`）、`Haoyue-Cuda12-Extension-1.3.51-win-x64.zip`（223,919,574 字节，SHA-256 `5cb06e8e…899dba`）与 `SHA256SUMS.txt`，下载哈希与清单一致；签名校验步骤仍因 secrets 未配置 skipped。安装态 GUI 走查通过：干净安装 `v1.3.51`（无 `cuda12`）→ 关于页「下载并安装加速扩展」经 API 摘要锚定与镜像回退下载、校验并解压 5 个 DLL（529,796,608 字节）→ 重启后显示已安装 → 移除恢复 CPU（目录删除）→「导入本地扩展包（离线）」用官方 zip 校验解压成功且保留源 zip。`v1.3.50 → v1.3.51` 应用内升级在本机因直连 GitHub 资产超时未完成（v1.3.50 尚无镜像回退），改由下个正式版用 `v1.3.51` 安装态复测（详见迁移说明 §7.13、§8）。
- **v1.3.52（2026-12-21，第十三轮）**：Release run `50831681681` 全绿，main CI run `50831610835` 六作业与 CodeQL run `50831610820` 全绿；Release 共 16 个资产，含 `Haoyue-Rust-Setup-1.3.52-win-x64.exe`（37,324,189 字节，SHA-256 `ec491565…c652a9`）、`Haoyue-Cuda12-Extension-1.3.52-win-x64.zip`（223,919,574 字节，SHA-256 `93187c8d…33c05d`）与 `SHA256SUMS.txt`；签名校验步骤仍因 secrets 未配置 skipped。本机 `v1.3.51` 安装态应用内升级端到端通过：关于页自动发现 `v1.3.52` → 后台下载（主站停滞经镜像回退，37,324,189 字节，SHA-256 与清单一致）→ 点击「重启并安装」→ `/S` 静默安装并拉起新版 → 关于页显示 `v1.3.52` 与「已是最新版本」；原有 CUDA 12 扩展（529,796,608 字节）保留并显示已安装。P1 #1 完成，P1 仅剩签名实跑（详见迁移说明 §7.14、§8）。
- **v1.3.53（2026-12-23，第十五轮）**：发布提交 `31593b2`（含发布门禁 runtime 占位目录修复 `ae58ab3` 与 es-toolkit 1.54.0 安全覆盖 `31593b2`）；main CI run `51181919245` 七作业全绿；Release run `51184927871` 全绿（新增 `verify` 标签溯源与全量门禁通过），Release 共 17 个资产，含 `Haoyue-Rust-Setup-1.3.53-win-x64.exe`（37,315,360 字节）、`Haoyue-Cuda12-Extension-1.3.53-win-x64.zip`（223,919,574 字节）、`Haoyue-Setup-1.3.53-win-x64.exe`（308,689,626 字节）与 `SHA256SUMS.txt`；签名校验步骤仍因 secrets 未配置 skipped（连续第四次）。`desktop-upgrade-smoke.yml` run `51192377067`（`from_tag=v1.3.52`、`to_tag=v1.3.53`）通过：静默安装 v1.3.52 → 原位静默升级 v1.3.53（ProductVersion 与 `runtime\haoyue.exe` 拉起均断言通过）→ 隔离 `HAOYUE_HOME` 实跑 `runtime\haoyue.exe db backup / restore`（176,128 字节快照恢复校验通过）→ 卸载清理。外部待办仅剩配置 `WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD` 后实跑签名，以及可选配置 `HAOYUE_OFFICIAL_MIRROR_BASE`（详见迁移说明 §7.17、§8）。
- **v1.3.54（2026-12-23，第十六轮）**：发布提交 `e27ef9e`（回复命中率专项：知识检索问句剥离与独立 token 计分、35 条评测集、事实层中文整句分词与当前输入相关性、确定性知识自动召回、`PromptSlot.Turn` 与规则/专家稳定槽位、共享读加固）；main CI run `51245034394` 七作业全绿；Release run `51246566098` 全绿（`Release gate` 通过），Release 共 17 个资产，含 `Haoyue-Rust-Setup-1.3.54-win-x64.exe`（37,312,819 字节）、`Haoyue-Cuda12-Extension-1.3.54-win-x64.zip`（223,919,574 字节）、`Haoyue-Setup-1.3.54-win-x64.exe`（308,693,154 字节）与 `SHA256SUMS.txt`（1,560 字节）；签名校验步骤仍因 secrets 未配置 skipped（连续第五次）。`desktop-upgrade-smoke.yml` run `51252660507`（`from_tag=v1.3.53`、`to_tag=v1.3.54`）通过：静默安装 v1.3.53（ProductVersion 1.3.53、`runtime\haoyue.exe` 拉起）→ 原位静默升级 v1.3.54（ProductVersion 1.3.54、runtime 拉起）→ 隔离 `HAOYUE_HOME` 实跑 `runtime\haoyue.exe db backup / restore`（176,128 字节快照恢复校验通过）→ 卸载清理。外部待办仍为 Authenticode 签名实跑与可选镜像变量（详见迁移说明 §7.19、§8）。
- **v1.3.55（2026-12-23，第二十一轮）**：发布提交 `b76bc2c`（含版本同步 `e73de18` 与守护日志持久化测试竞态修复：等待 WARN 与 ERROR 两行同时落盘后再断言，修复首次 main CI `51293945356` 中 `DaemonServerTests.WarningAndErrorEvents_ArePersistedToDaemonFileLog` 偶发失败）；main CI run `51296008624` 七作业与 CodeQL run `51296008663` 全绿；Release run `51298481643` 全绿（`Release gate` 通过），Release 共 17 个资产，含 `Haoyue-Rust-Setup-1.3.55-win-x64.exe`（37,335,305 字节）、`Haoyue-Cuda12-Extension-1.3.55-win-x64.zip`（223,919,574 字节）、`Haoyue-Setup-1.3.55-win-x64.exe`（308,700,511 字节）与 `SHA256SUMS.txt`（1,560 字节）；签名校验步骤仍因 secrets 未配置 skipped（连续第六次）。`desktop-upgrade-smoke.yml` run `51304779154`（`from_tag=v1.3.54`、`to_tag=v1.3.55`）通过：静默安装 v1.3.54 → 原位静默升级 v1.3.55（ProductVersion 与 `runtime\haoyue.exe` 拉起断言通过）→ 隔离 `HAOYUE_HOME` 实跑 `runtime\haoyue.exe db backup / restore` → 卸载清理。本版本内容涵盖回复准确性、回复结果优化、豆包功能对标（消息划词 / 全局划词提问 / 悬浮球 / 追问建议）与思考过程智能化（详见迁移说明 §7.20–§7.24）。外部待办仍为 Authenticode 签名实跑与可选镜像变量（详见迁移说明 §8）。

### 供应链与工作流门禁

- **工具链固定**：根目录 `rust-toolchain.toml` 固定 Rust `1.98.1`（含 `rustfmt` / `clippy`），CI 通过 `dtolnay/rust-toolchain` 指定同一版本；`haoyue_desktop/src-tauri/Cargo.toml` 使用 `edition = "2024"`。
- **依赖准入（cargo-deny）**：`haoyue_desktop/src-tauri/deny.toml` 定义依赖图目标（`x86_64-pc-windows-msvc`、`x86_64-unknown-linux-gnu`）、`advisories` 拒绝 yanked、`licenses` 白名单、`bans` 禁止通配符依赖并提示重复版本、`sources` 仅允许 crates.io。CI `desktop` 作业在 clippy 后安装 `cargo-deny@0.22.3` 并执行 `cargo deny check bans licenses sources advisories`。
- **契约防漂移**：`pnpm contract:check`（`generate-contract.mjs --check`）确认 `daemon-contract.gen.ts` 与契约快照一致；`pnpm guard:tauri-contract`（`check-tauri-contract.mjs`）校验 `main.rs::generate_handler!` 注册、`src/commands/*.rs` 的 `#[tauri::command]` 实现与 `tauri-bridge.ts` 的 `invoke()` 桥接三方一致，两项均纳入 CI `desktop` 作业。
- **工作流安全**：所有工作流的第三方 Action 固定到 40 位 commit SHA（尾部注明版本 tag）；`actions/checkout` 统一 `persist-credentials: false`；补齐顶层最小权限（默认 `contents: read`）；Release 将 `github.ref_name` / 标签通过环境变量传入脚本，禁止直接插值到 `run`；CI 新增 `workflows` 作业执行 `actionlint` 与 `zizmor`（Release 关闭依赖缓存并使用 `lookup-only` 的 rust-cache，避免缓存投毒）。
- **本地复核**：`cargo deny check bans licenses sources`（`CARGO_NET_OFFLINE=true`）可离线复核；`cargo deny check advisories` 需联网拉取 RustSec advisory-db；`pipx`/`pip` 安装 `zizmor==1.33.1` 后可执行 `zizmor --persona regular .github/workflows`。

### N-1 → N 升级冒烟工作流

`.github/workflows/desktop-upgrade-smoke.yml` 与 `haoyue_desktop/scripts/upgrade-smoke.ps1` 用于验证「旧版静默安装 → 原位升级到新版」链路：

1. 手动触发 `workflow_dispatch` 时传入 `from_tag` / `to_tag`（形如 `v1.3.51`、`v1.3.52`）；定时触发（每周一 03:00 UTC）自动从 GitHub Releases 取最近两个非预发布版本。
2. 脚本经 GitHub Release API 查找两个版本的 `Haoyue-Rust-Setup-<版本>-win-x64.exe` 与 `SHA256SUMS.txt`，逐个核对 SHA-256 后在 Windows runner 上静默安装 `FromTag`，断言安装目录 exe 的 `ProductVersion` 与 `runtime\haoyue.exe` 拉起。
3. 原位静默安装 `ToTag` 后再次断言版本与 Runtime，随后在隔离 `HAOYUE_HOME` 下执行安装目录 `runtime\haoyue.exe db backup / restore` 冒烟，最后执行卸载清理。
4. 工作流采用最小权限、Action SHA 固定、checkout 关闭凭据持久化，`from_tag` / `to_tag` 经环境变量注入脚本避免模板注入。

## 平台支持范围

- 桌面端（Electron）：**Windows x64**（NSIS 安装包 / 便携版）与 **Linux x64**（deb / rpm / 便携版）。
- 桌面端（Rust / Tauri 2 原生壳）：**仅 Windows x64**（`Haoyue-Rust-Setup-<版本>-win-x64.exe`，另可用 `pnpm desktop:rust:dev` / `pnpm desktop:rust:build` 本地运行与构建裸 exe）。
- **Linux 暂留 Electron（已决策）**：Rust 壳目前只有 `tauri.windows.conf.json` 打包配置，未提供 `tauri.linux.conf.json`（Linux WebKitGTK 运行库依赖、deb/rpm 资源布局与无边框等差异需单独适配）；在补齐前，Linux 官方产物继续由 Electron 版提供，不发布 Tauri Linux 安装器。后续接入条件：新增 `tauri.linux.conf.json`（`bundle.linux` 的 deb/rpm 依赖与 `runtime/linux-x64` 资源映射）、在 `desktop-linux` 或独立 job 增加 Linux 构建冒烟（`cargo clippy/test` 已由 CI `desktop` job 覆盖），并复核通知、托盘、全局快捷键与自动更新在 WebKitGTK 下的行为。
- macOS 桌面端**不在支持范围**：仓库不构建、不发布 `.dmg`/`.app`，`electron-builder` 配置中也已移除 `mac` 目标，避免产出缺少自管 runtime 的残缺包。macOS 用户可用 CLI + Runtime 的 `osx-x64`/`osx-arm64` 自包含二进制。

## 启用 npm 自动发布（一次性）

1. 登录 npmjs.com → Access Tokens → 生成 **Automation** 类型 token（该类型可绕过 2FA，适合 CI）。
2. GitHub 仓库 → Settings → Secrets and variables → Actions → New repository secret，名称 `NPM_TOKEN`。
3. 未配置时流水线自动跳过 npm 发布，其余产物照常。

注意：npm 不允许重复发布同一版本号；若发布在个别包上失败，可对缺失的包手动补发（`npm publish <平台包目录>`），或递增版本后重发。

## 干跑（不产生任何发布）

Actions → 「Release」→ Run workflow（手动触发）。将按当前仓库版本完整构建全部产物并上传为工作流附件（Artifacts），**不**创建 GitHub Release、**不**发布 npm。适合验证流水线改动。

## 本地发布（保留流程）

```bash
# 桌面端全量：自动 patch+1 并同步全部版本源（交互式菜单）
python build.py

# 桌面端：按当前版本构建（与 CI 一致，不递增）
python build.py --platform windows --target all --use-current-version

# CLI → npm（默认仅 win-x64；--rids 支持逗号分隔多平台）
python publish_npm.py --rids win-x64 --pack      # 仅生成 tarball
python publish_npm.py --rids win-x64 --publish   # 打包并发布到 npm

# 生成 GitHub Release 分发归档（zip / tar.gz，附 LICENSE 与 README）
python publish_npm.py --rids win-x64 --pack --release-assets dist/cli
```

SHA256SUMS 校验和默认随全部平台的产物统一生成，无需额外参数。Linux 产物可追加 `--sign` 生成 GPG 分离签名（内置默认签名密钥指纹，可用环境变量 `HAOYUE_GPG_KEY_ID` 覆盖）。

### 输出目录重定向（IDE / 监视器环境下必需）

`build.py` 默认把 electron-builder 产物写到 `haoyue_desktop/release/`、最终归档写到仓库根 `publish/`。IDE 的文件监视器（如 Qoder）会对刚生成的 `app.asar` 等文件持续持有句柄，于是 electron-builder 的清理/改名步骤报 `EBUSY`（WinError 32），构建开头的 `reset_directory(publish/)` 同样会被挡住。用 `--output-dir` / `--publish-dir`（或等价环境变量，CLI 参数优先）可把产物整体移出监视范围：

```bash
py build.py --platform windows --target all --use-current-version --skip-install \
  --output-dir C:/Temp/haoyue-out --publish-dir C:/Temp/haoyue-out/publish
```

| 参数 / 变量 | 作用 |
| --- | --- |
| `--output-dir` / `HAOYUE_BUILDER_OUTPUT` | electron-builder 输出目录（默认 `haoyue_desktop/release`） |
| `--publish-dir` / `HAOYUE_PUBLISH_DIR` | 最终产物目录（默认仓库根 `publish/`），`build-manifest.json` 一并落此处 |

`publish` 目录嵌在输出目录之下（如上面的示例）也没问题：构建结束清理时只清理产物目录之外的中间件，产物会保留。`remove_directory` 对 Windows 临时文件锁（IDE 监视器 / 杀软）带指数退避重试。

产物完整性可在重定向后核对：目标目录应出现 `Haoyue-win-x64/`、`Haoyue-portable-*.zip`（安装包构建另有 `Haoyue-Setup-*.exe`、`latest.yml`、`Haoyue-Setup-*.exe.blockmap`）、本次产物清单 `build-manifest.json` 与全平台校验和 `SHA256SUMS`（`sha256sum -c SHA256SUMS` 逐个核对）。

`publish/` 按版本目录（`v1.3.48/` 等）归档后会持续膨胀（每个 Windows 版本约 2 GB）；定期清理用 `python tools/prune_publish.py`（默认预览保留最新 3 个），确认后加 `--apply`。

构建脚本的纯函数（清理、目录配置、版本号递增、发布目录保留策略）有单测：`python -m unittest discover -s tools/tests -v`（CI 的 connectors 作业用 pytest 跑同一批用例）。

> Windows 下 Git Bash 无 `python` 别名，本手册所有 `python …` 命令在 Git Bash 中用 `py …` 执行（CI 用 `python`，无需改动）。

### 打包版验收要点

运行时（.NET）修复必须重新打包才对使用安装版/便携版的用户生效。多客户端相关的改动（广播、事件泵）要在打包版上实测：同时拉起桌面端与一个 daemon 探针连接，确认两侧都收到 `model.load.progress` / `delta` / `done`，且 `%APPDATA%\haoyue-desktop\logs\daemon.log` 无 `Unhandled exception`、无 `Daemon broadcast failed`、结尾为正常退出而非 `exit code=1`。诊断链路见 [本地模型回合无输出诊断与修复](haoyue_doc/本地模型回合无输出诊断与修复-2026-10-14.md)。

## 运行期回滚（2026-10-21，7.7）

发布后用户侧出现回归时，回滚是显式流程而不是「重装一遍试试」：

1. **定位上一可用版本**：GitHub Releases 页按时间取上一个 tag（如当前 `v1.3.30` 回归，回滚目标 `v1.3.29`）。
2. **校验下载产物**：`sha256sum -c SHA256SUMS.txt`（Release 页附带的清单只覆盖本版文件；历史版本的清单在其自己的 Release 页）。
3. **卸当前版 → 装上一版**：
   - 桌面（Windows）：设置 → 应用 → 卸载 Haoyue，然后运行上一 tag 的 `Haoyue-Setup-*.exe`；便携版直接替换目录。用户数据（`~/.haoyue/` 与 `%APPDATA%\haoyue-desktop\`）各版本共享，无需迁移。
   - CLI（npm）：`npm i -g haoyue@<上一版本号>`（精确版本，不用 `@latest`——那会装回回归版）。
4. **验证回滚生效**：`haoyue doctor` 应正常完成并退出 0；桌面关于页的「Runtime 协议」版本应显示为上一 tag 的 daemon。协议主版本不一致时桌面端会明确报「协议版本不兼容」——这本身就是回滚到位的信号。
5. **登记回归**：在 GitHub 给回归版 Release 评论已知问题 + 在下一版修复说明中引用，避免其他用户中招。

发布链路的冒烟护栏（CI 内已强制）：CLI 归档解压后 `--version` + `doctor` 必须退出 0；桌面便携包启动后 30 秒内存活。冒烟不过 = 发布作业红，交付物永远不会处于「构建成功但起不来」的状态。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| `validate` 失败：版本不一致 | 运行 `python version.py set X.Y.Z`，提交后重新打 tag 推送 |
| tag 与版本号不符 | 删除并重建 tag：`git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`，再重新打 |
| npm 提示版本已存在 | npm 不支持覆盖发布；递增版本重发 |
| 桌面端 electron 下载缓慢/失败 | 流水线已固定使用官方下载源；本地默认走 npmmirror 镜像，可用 `ELECTRON_MIRROR` 覆盖 |
| 本地打包 `EBUSY` / `WinError 32`（清理 `win-unpacked.tmp` 或重置 `publish/` 时） | IDE 文件监视器仍持有刚生成的 `app.asar`。用 `HAOYUE_BUILDER_OUTPUT` 与 `HAOYUE_PUBLISH_DIR` 把产物重定向到仓库外（见「输出目录重定向」）；残留的 `win-unpacked.tmp` 删不掉就先重跑一次（句柄通常已释放），仍占用则留在原地——它已被 gitignore，不影响产物 |
| 需要重跑 | Actions → 该次运行 → Re-run failed jobs |
