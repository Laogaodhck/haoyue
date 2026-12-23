# 更新日志

记录用户可见变化与工程护栏调整。版本号由 `version.py` 统一管理，发布流程见 [RELEASING.md](RELEASING.md)。更早版本的发布说明见 GitHub Releases；本文件自 2026-10-31 起维护。

## [未发布]

## [1.3.55] - 2026-12-23

### 思考过程智能化（P1 / P2 / P3，2026-12-23）

- **自适应思考深度（P1）**：新增 `AgentReasoningPolicy`（`haoyue_runtime/Agents/AgentReasoningPolicy.cs`）。正常步骤沿用用户配置的推理档位；多步任务从 `low` 起手时至少抬到 `medium`；同一工具连续失败 ≥2 次、触发策略纠偏、无进展自检或构建修复回合自动升档（每次最多两档，封顶 `max`，`xhigh/ultra` 扩展档保持用户显式选择，`none` 关闭思考时绝不自动开启）。档位变化通过 `StatusEvent` 提示一次，工作流步骤显示「思考（深度 …）」。
- **结构化反思提示（P1）**：`[repeated tool failure]`、`[strategy pivot]`、`[no progress]`、`[plan stale]` 等运行时纠偏提示改为显式反思清单——失败现象与根因 → 证据与假设 → 备选方案与取舍 → 最小验证动作，并提醒原计划失效时用 `update_plan` 重排；系统提示词 `default.txt` 新增 `# Thinking discipline`（目标/约束/未知项、证据优先、失败先反思再重试、收尾自检），`coder.txt` 同步失败反思要求。
- **计划触发更准（P2）**：`AgentHeuristics.LooksLikeMultiStepTask` 在原长句规则外增加短指令多步识别（≥18 字且含排序连接词 + ≥2 个动作动词，或 ≥3 个动作动词配合并句/句读），如「先检查 build.py，然后修复编码异常并运行测试」也会得到计划提示；`planning hint` 要求每步写清可验证完成标准与依赖；简单输入如「修复这个 bug」仍不打扰。
- **思考进度展示（P2）**：新增 `thinking-progress.ts` 纯函数（`thinkingProgressLabel` / `thinkingPreview`）。`ConversationToolActivity.vue` 在思考中显示耗时与已输出字数，折叠态展示最新思路末行预览（剥离 Markdown 前缀并截尾），展开时限制 240px 高度并自动跟随滚动到底部；完成后显示「已完成思考 · N 字」。
- **验证与文档（P3）**：`AgentPrecisionTests` 新增自适应升档、策略边界、短指令计划提示与反思文案断言（共 38 条）；Vitest 新增 `thinking-progress.test.ts` 5 条。全量 `haoyue_tests` 1453 通过、`haoyue_cli_tests` 27 通过；Vitest 662 通过（82 文件）；README / README_EN / 迁移说明 §7.24、§8 计数同步 1453 / 27 / 662。

### 豆包功能对标：全局划词提问 / 桌面悬浮球 / 追问建议（P1 / P2 / P3，2026-12-23）

- **全局划词热键（P1）**：新增快捷键 `ask-selection`（默认 `Control+Alt+Q`，设置页自动出现「划词提问」），在任意前台应用选中文字后读取选区并打开主窗口，填入带引用块与「问题：」占位的可编辑提示词（不自动发送）。Electron 侧经隐藏 PowerShell 发送 Ctrl+C 并读取剪贴板（`src/main/selection-capture.ts`）；Tauri 侧用 `windows-sys` 原生 `keybd_event` + `GetClipboardSequenceNumber` / `CF_UNICODETEXT` 读取（`src-tauri/src/selection.rs`），先延迟 80ms 避让热键修饰键、仅在剪贴板序号变化后取值，非 Windows 返回明确不支持提示；未选中文字时发系统通知。
- **桌面悬浮球（P2）**：Electron 与 Tauri 双壳各新增 64×64 透明置顶小窗 `floating-ball`（主屏右下角，`ball.html` + `FloatingBall.vue`），外圈可拖动、中心按钮点击打开并聚焦主窗口（Electron 专用 `ball.cjs` preload + IPC，Tauri 命令 `floating_ball_open_main`，能力文件与多页构建同步）；E2E 模式（`HAOYUE_E2E=1`）自动跳过，避免干扰截图冒烟。
- **回答后追问建议（P3）**：新增 `follow-up-suggestions.ts` 纯函数规则，按回答含代码块 / 编号步骤 / 长文（≥600 字）/ 普通短答生成 2–3 个追问 chip（如「解释这段代码」「检查潜在问题」「展开第 1 步」「压缩成 3 条要点」「再详细一点」）；`ConversationMessage.vue` 最后一条完成的助手回答下方展示，点击经 `followUp` 事件上抛，`App.vue` 复用输入框填充与草稿保存并聚焦，不自动发送；错误回答、系统卡片与流式期间不展示。
- **验证**：新增 `selection-capture.test.ts` 3 条、`follow-up-suggestions.test.ts` 5 条、`selection-actions.test.ts` 补 `buildAskSelectionPrompt` 1 条；`pnpm test` 657 通过（81 文件）、`pnpm typecheck` / `pnpm lint` / `pnpm format:check` / `pnpm guard:components`（App.vue 1831 行）/ `pnpm guard:tauri-contract`（72 命令）/ `pnpm build` 均通过；`cargo test` 109 通过；README / README_EN 与迁移说明计数同步 657 / 81 / 109。

### 回复准确性专项（P1 / P2 / P3，2026-12-23）

- **项目事实注入精度（P1）**：带当前问题时只注入与问题有词面重合的事实，不再用低相关的高置信事实补位（无查询时才按置信度补）；相关命中不足时由模型调用 `fact_search`，避免无关事实误导回答。
- **知识自动召回精度与溯源（P1）**：`Agent.Recall.cs` 增加相对覆盖率下限——弱相关候选低于最佳命中 60% 时直接丢弃，不再稀释上下文；召回条目带有来源文档标题（来自 `AttributionMap` 的 `SourceTitle`），便于回答时标注原始出处。
- **知识检索零命中强制改写（P1）**：`knowledge_search` 返回 0 条且本回合没有自动召回兜底时，Agent 会注入一次 `[knowledge retry]` 提示，要求提取 2-4 个更短核心词/同义词再检索一次后再下结论，每回合最多一次。
- **知识引用落地核对（P1）**：`knowledge_search` 返回过条目但最终回答未提及任何条目标题或 `#id` 时，注入一次 `[knowledge grounding]` 提示，要求核对回答与检索内容是否一致并注明依据或说明未采用。
- **系统提示词准确性契约（P2）**：`default.txt` 新增 `# Answer accuracy` 章节：先回答问题、只引用工具/知识实际返回的路径/命令/数字/`#id`、工具失败或空结果时如实说明、来源冲突时并列说明、收尾前自查每个结论与实际执行是否一致。
- **验证**：新增 5 条测试（事实不补位、自动召回相对阈值、检索零命中改写、命中未引用落地核对、系统提示契约由现有测试覆盖）；`dotnet test Haoyue.slnx -c Release` 全绿（`haoyue_tests` 1447 通过、`haoyue_cli_tests` 27 通过）；README / README_EN 计数同步 1447。

### 回复结果优化（P1 / P2，2026-12-23）

- **回答结构与可读性契约（P1）**：`default.txt` 新增 `# Reply quality`：首句给结论或建议动作、去掉寒暄与复述问题、按请求复杂度匹配详略、过程用编号/并列用项目符号/对比才用表格、代码引用需真实读取后才写 `path:line`、区分已验证与不确定并给出最有用的下一步。
- **自动召回来源多样性（P1）**：同一导入文档最多召回 2 个分片（`AutoRecallMaxPerSource = 2`），长文档不会占满 3 个自动召回槽位，给其他证据留出位置；同时保留来源标注。
- **回答路径引用核对（P1）**：最终回答中反引号 `路径:行号`（带目录分隔符）指向工作区不存在的文件时，注入一次 `[path refs]` 要求核对或删除无法确认的引用，避免编造代码位置；裸文件名与 URL 不误报。
- **验证**：新增 3 条测试（自动召回同源分片上限与来源标注、缺失路径引用提示一次、存在路径不触发提示）；`dotnet test Haoyue.slnx -c Release` 全绿（`haoyue_tests` 1450 通过、`haoyue_cli_tests` 27 通过）；README / README_EN 计数同步 1450。

### 豆包功能对标：消息划词快捷操作（P1，2026-12-23）

- **划词工具条**：`ConversationMessage.vue` 捕获消息正文内非空选区（≥2 字），在选区上方浮出 `SelectionToolbar.vue`——「解释 / 翻译 / 总结 / 润色 / 引用」五个动作；滚动、窗口缩放、点击外部或 Esc 自动关闭，流式回答期间不弹出。
- **提示词构造**：新增纯函数 `selection-actions.ts`：选区统一换行、去首尾空白、折叠多余空行并按 4000 字截断；多行文本逐行加 `> ` 保持 Markdown 引用块；五个动作分别生成带引用块的提示词，「引用」只填引用块由用户补问题。
- **输入框衔接**：`App.vue` 接收 `quickAction` 事件后经 `Composer.setValue` 填入输入框并聚焦、同步当前任务草稿，不自动发送，保留用户编辑与确认。
- **验证**：新增 `selection-actions.test.ts` 5 条（动作顺序、选区规整、多行引用、各动作提示词、空值与超长截断）；`pnpm test` 648 通过（79 文件）、`pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm guard:components` 均通过；README / README_EN 计数同步 648。

## [1.3.54] - 2026-12-23

本次发布汇总第十六轮「回复命中率」专项改进，无破坏性变更。

### 回复命中率专项（P1 / P2 / P3 全部实施，2026-12-23）

- **知识检索精度（P1）**：`KnowledgeSearchRanker` 改为按句读标点切词、按最长优先剥离中英文问句填充词（请问 / 怎么 / 如何 / 应该 / 的时候等），每个内容片段与 CJK 二元词独立计 token；长问句需要多数内容词命中，不再被单个公共二元词拉满覆盖率。补充「位置 / 目录 / 路径 / 地址」「pnpm / npm → 包管理」同义词；检索评测集由 24 条扩至 35 条（自然长问句与负例），当前 HitRate@1 / HitRate@3 / MRR / 负例拒绝率均 100%，旧基线 HitRate@1/3 为 51.4%；混合检索双通道均 100%。
- **项目事实注入（P1）**：`FactsStore.Tokenize` 复用 `KnowledgeSearchRanker.ExtractTerms`（FormKC + 去填充词 + 中文二元切片），中文整句无空格的问题可命中相关事实而不是退回按置信度补位；`project-facts` 按当前用户输入 `current_input` 选择（不再使用含旧话题的多轮技能窗口）。
- **知识自动召回（P1）**：`Agent.Recall.cs` 在回合开始按当前问题从工作区知识库确定性召回覆盖率 ≥34% 的 top 3 条目，以 `#id`/标题/摘要附到仅本次请求的用户消息副本尾部（不写入会话；窗口预算计入）；存储或排序异常静默降级。
- **提示词前缀缓存（P2）**：新增 `PromptSlot.Turn`，`project-facts` 移到 `Skill` 之后；`workspace-rules` 与 `expert-mode` 移入 `Workspace` / `System` 稳定槽位，不再拼在 Skill 槽之后，技能或事实变化只重算尾部，保留工具 schema、MEMORY.md、规则与专家设定的最长公共前缀供 KV / prompt cache 复用。
- **回答契约与稳定性（P2/P3）**：`builtin/knowledge.txt` 增加检索改写、先答问题再给依据、引用条目标题/`#id`、冲突并列说明；`KnowledgeTuning.TryRead` 改为共享读（`FileShare.ReadWrite | FileShare.Delete`），避免 Windows 同义词文件热更新与并发读取互相锁文件。
- **验证**：`dotnet test Haoyue.slnx -c Release` 全绿（`haoyue_tests` 1443 通过，新增 6 条；`haoyue_cli_tests` 27 通过）；README / README_EN 计数同步 1443；本次随 v1.3.54 发布。

## [1.3.53] - 2026-12-23

本次发布汇总第十四轮技术栈加固与第十五轮项目核查改进，无破坏性变更。

- **依赖安全**：pnpm.overrides 将 mermaid 传递依赖 es-toolkit 提升到 >=1.53.1（锁文件解析 1.54.0），修复 GHSA-mc5p-3gj7-h877 高危公告；pnpm audit --prod --audit-level high 通过。

### 技术栈核查改进（P1 / P2 / P3 全部实施，2026-12-23）

- **发布门禁与标签溯源（P1）**：Release 流水线在 `validate` 后新增 `verify` 作业（`Release gate (tag provenance + lint/format/test)`），标签发布必须满足「提交是 `main` 祖先」且「该提交最新已完成的 `ci.yml` 运行结论为 `success`」，随后执行 `version.py check`、.NET `locked-mode` 还原/构建/契约生成校验/全量测试、前端 `lint / format:check / typecheck / test:coverage / contract:check / guard:components / guard:tauri-contract / build`、Rust `fmt / clippy -D warnings / test`；`cli`、`desktop-windows`、`desktop-linux` 均依赖 `validate` 与 `verify`。CI `desktop` 作业新增 `format:check` 与 `test:coverage`（v8 阈值：lines 40 / branches 35 / functions 33 / statements 38，覆盖含 `.ts/.vue` 的全部源码；生成文件 `daemon-contract.gen.ts` 不参与 Prettier）。
- **升级前数据库快照与恢复入口（P1）**：新增 `haoyue db backup [path]`（默认 `~/.haoyue/backups/haoyue-<时间戳>.db`，默认保留 10 份）与 `haoyue db restore <path>`（恢复前校验源库、恢复后校验目标库完整性，提示重启生效）；`HaoyueDatabase` 新增 `RestoreFrom` / `EnsureIntegrity`，`HaoyuePaths` 新增 `BackupsDir`。Rust 壳在 Windows 拉起安装器前自动调用 `runtime\haoyue.exe db backup` 写入 `~/.haoyue/backups/pre-upgrade/`（每个版本对保留最新 5 份），备份失败则中止安装并保留已下载安装器；`HAOYUE_INSTALL_SCRIPT_OUT` 测试钩子路径不触发备份。升级冒烟脚本在升级到目标版本后增加隔离 `HAOYUE_HOME` 的 `runtime\haoyue.exe db backup / restore` 校验。
- **Tauri CSP 与全局 API 收敛（P1）**：`tauri.conf.json` 关闭 `withGlobalTauri`（`false`）并配置显式 CSP（`default-src 'self'`、`object-src 'none'`、`base-uri 'self'`，按需放行 `ipc:` / `http://ipc.localhost`、`http:`/`https:` 子框架与本地开发连接）；渲染层改为依赖 `@tauri-apps/api` 的 `invoke` / `isTauri` / `listen` / `getCurrentWebview`，不再读取 `window.__TAURI__`；`approval.html` / `overlay.html` 迁入 Vite 多页入口并经模块脚本 `/src/approval.ts`、`/src/overlay.ts` 加载（无内联脚本），Electron 与 Tauri 共用同一构建产物。
- **前端质量与可访问性（P2）**：全仓库执行 Prettier 并纳入 CI `format:check`；Vitest 增加 v8 覆盖率报告、阈值硬门槛与 `pnpm test:coverage`；CodeQL 增加 Python 扫描矩阵；Dependabot 增加 Cargo 与 pip 生态并新增 `requirements-dev.txt`（`pytest`、`Pillow`）；9 个 `role="dialog"` 组件接入 `useFocusTrap` 焦点陷阱（含 Esc 关闭与焦点归还）；模型加载设置中 4 个「仅保存」实验字段增加说明文案与徽标；`App.vue` 从 1832 行进一步拆出 `app-thread-navigation.ts`、`app-turn-runner.ts`、`app-runtime-loader.ts`，当前 1809 行（预算 1850）。
- **双壳收敛与 i18n 边界（P3）**：在 `RELEASING.md` 增补「发布门禁与升级数据保护」「双壳收敛与 i18n 边界」章节，明确 Electron（Windows 主推 / Linux 唯一）+ Tauri（Windows x64 灰度）共用单一渲染层与 `DesktopApi` 桥接、平台差异只落在 preload / Tauri 桥接与原生模块；界面目前仅简体中文、无 i18n 字典，未来接入时字典必须落在共享渲染层并同步 Rust 原生菜单/托盘/通知与 Electron 主进程文案，协议错误码保持语言无关。README / README_EN 同步测试基线与语言范围说明。
- **测试与验证**：Rust `cargo test` 108 通过（+2：升级前快照路径清洗、旧快照保留清理；`cargo fmt --check` 与 `cargo clippy --all-targets -D warnings` 通过）；`haoyue_tests` 1437 通过（新增 2 条数据库恢复测试，`DocsFactsTests` 参数化用例计数兼容 Prettier 重排）；CLI 27 通过；Vitest 643 用例 / 78 文件全部通过，覆盖率 lines 40.55% / branches 35.83% / functions 33.49% / statements 38.94% 达标；`pnpm lint / format:check / typecheck / contract:check / guard:components / guard:tauri-contract / build` 全部通过。外部待办不变：仓库未配置 `WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD` 与 `HAOYUE_OFFICIAL_MIRROR_BASE`，Authenticode 签名实跑与自有镜像待配置后验证；N-1 → N 升级冒烟需新版本发布后实跑。
### 工程护栏与架构加固（技术栈改进建议 P1/P2/P3 全部落地）

- **Rust 命令层模块化与统一错误类型**：将 925 行单文件 `commands.rs` 按领域拆为 `commands/` 下 `mod.rs`、`error.rs`、`app.rs`、`update.rs`、`system.rs`、`assets_cmd.rs`、`project_cmd.rs`、`browser_cmd.rs`、`daemon_cmd.rs`（仍为 71 个 Tauri 命令，`commands::*` 导出路径不变）；新增 `CommandError` / `CommandResult<T>`（IPC 仍序列化为字符串，前端无感知），统一 20 处命令错误签名。Rust 升级到 `edition = "2024"`，新增根目录 `rust-toolchain.toml` 固定 `1.98.1`，工作流同步固定工具链版本。
- **更新安装与下载安全加固**：Windows 拉起安装器前用系统 `Get-AuthenticodeSignature` 校验签名——`Valid` 放行、`NotSigned` 仅在构建期未设置 `HAOYUE_REQUIRE_SIGNED_UPDATE=1` 时放行、其余状态一律拒绝；Release 配置签名证书后自动注入该强制开关。镜像解析新增构建期自有源优先：`HAOYUE_OFFICIAL_MIRROR_BASE`（镜像前缀，Release 从仓库变量读取）存在时优先于默认第三方镜像，运行期 `HAOYUE_DOWNLOAD_MIRRORS` 仍可覆盖或禁用；所有源继续以官方资产 `digest` 与 `SHA256SUMS.txt` 校验。
- **供应链与流水线安全**：新增 `src-tauri/deny.toml`，CI 通过 `cargo-deny` 检查 bans / licenses / sources / advisories；Release 生成 CycloneDX 1.5 SBOM（`tools/generate_sbom.py`，覆盖 pnpm / Cargo / NuGet 锁文件，`dist/sbom.cdx.json` 纳入 `SHA256SUMS.txt`）并通过 `actions/attest-build-provenance` 产出构建来源证明；全部工作流的第三方 Action 固定到 40 位 commit SHA，checkout 关闭凭据持久化（`persist-credentials: false`），补齐最小权限，修复 Release 标签拼入脚本的模板注入；新增 `workflows` CI 作业运行 `actionlint` 与 `zizmor`；将存在高危漏洞公告（GHSA-r5w3-c3gf-w53h）的 `YamlDotNet` 18.1.0 升级至 18.1.2 并刷新各项目锁文件。
- **契约防漂移与前端样式拆分**：`generate-contract.mjs --check` 校验契约快照；新增 `check-tauri-contract.mjs`（`pnpm guard:tauri-contract`）校验「`generate_handler!` 注册 ↔ `#[tauri::command]` 实现 ↔ `tauri-bridge.ts` invoke」三方一致（71 注册 / 61 桥接 / 71 实现）；`styles.css`（8576 行）拆为入口 + `styles/01-tokens.css` 至 `11-responsive.css`，单文件样式预算由 9000 下调至 2000（最大文件 1902 行），`App.vue` 维持 1833 行 / 预算 1850。
- **数据层与可观测性**：daemon 日志新增 `AsyncLocal` 关联 ID，RPC 分发日志统一前缀 `[cid=...]` 并记录 RPC 失败异常；SQLite 新增在线 `BackupTo`（`BackupDatabase` + `PRAGMA integrity_check`）；WebServer 连接字符串显式配置 `Mode=ReadWriteCreate` / 连接池 / 外键 / 超时，迁移后设置 `journal_mode=WAL`、`synchronous=NORMAL`、`busy_timeout=10000`、`foreign_keys=ON`。
- **N-1 → N 升级冒烟工作流**：新增 `haoyue_desktop/scripts/upgrade-smoke.ps1` 与 `.github/workflows/desktop-upgrade-smoke.yml`（手动指定版本或每周自动取最近两个正式版），下载并校验 SHA-256 后静默安装旧版 → 断言版本与 Runtime 拉起 → 原位安装新版 → 再断言 → 卸载。
- **测试**：Rust `cargo test` 105 → 106（新增安装器签名判定测试）；`haoyue_tests` 1433 → 1435（新增 `DatabaseMaintenanceTests` 与日志关联 ID 测试）；Vitest 保持 643 用例 / 78 文件；`cargo fmt` / `clippy -D warnings` / `pnpm lint` / `pnpm typecheck` / `pnpm build` 与 `cargo deny check bans licenses sources`（本地离线）均通过，`zizmor` clean；`cargo deny` advisories 需在 CI 联网拉取 RustSec 数据库。

## [1.3.52] - 2026-12-21

### 桌面端 Rust / Tauri 2 原生壳

- **稳定维护发布（应用内升级链路验证版）**：无新增功能；沿用 v1.3.51 的更新下载能力（GitHub Release 资产 `digest` 官方摘要锚定、镜像回退、慢源切换、`.part` 断点续传、`SHA256SUMS.txt` 校验、NSIS `/S` 静默安装与重启），用于完成「v1.3.51 安装态 → v1.3.52」的带界面应用内升级端到端验证。Electron 版与 CLI 同步版本号，行为不变。

## [1.3.51] - 2026-12-21

### 桌面端 Rust / Tauri 2 原生壳

- **更新 / CUDA 12 扩展下载镜像回退与官方摘要锚定**：GitHub Release API 返回的资产 `digest`（`sha256:<hex>`）解析为安装器、`SHA256SUMS.txt` 与 CUDA 12 扩展包的信任锚点；下载时先校验清单本身摘要，再取目标条目并与目标资产摘要交叉核对。直连 `github.com` 失败时自动按「官方主站 → 镜像前缀 + 官方 URL」回退（默认 `https://gh-proxy.com/`，可用 `HAOYUE_DOWNLOAD_MIRRORS` 覆盖或设为空 / `none` 禁用）；任一候选源下载内容都必须匹配官方 SHA-256，镜像无法伪造内容。
- **CUDA 12 扩展本地 zip 导入（离线）**：新增 Tauri 命令 `accel_import`（命令数 68 → 69）与 `AccelApi.importLocal()`，关于页在未安装状态提供「导入本地扩展包（离线）」按钮：选择本地 zip 后按最新 Release 官方摘要与 `SHA256SUMS.txt` 校验文件 SHA-256，通过后按同一套安全规则解压到 Runtime 目录，保留用户原始 zip，失败时清理残留 `cuda12/` 目录；提供 `HAOYUE_ACCEL_IMPORT_PATH` 自动化钩子。
- **验证与实跑**：Rust `cargo test` 96 条（+9：官方摘要解析、镜像解析/候选构造、镜像回退、镜像篡改清单拒绝、API 摘要兜底、全源失败聚合错误、本地导入成功/摘要不匹配/损坏 zip 清理）；用真实 v1.3.50 Release 实测镜像回退下载安装器（37,277,955 字节，43.6s，SHA-256 与官方清单一致）与本地导入真实扩展包（解压 529,796,608 字节，41.4s）；Vitest 643 用例 / 78 文件。
- **更新 / CUDA 12 扩展下载断点续传与慢源切换**：下载中断、停滞超时或取消时保留 `.part` 断点，重试 / 下次启动带 `Range: bytes=<已有字节>-` 续传（`206` 追加、`200` 忽略 Range 时从头覆盖、`416` 且本地已完整时直接校验落盘）；续传拼接后 SHA-256 不匹配自动丢弃旧断点从头重下一次。新增慢源切换：还有备用源时，连接后 25 s 内收到不足 512 KiB 视为过慢并切换下一候选源（保留断点续传）；下载超时改为 `timeout_per_read`（30 s 单次读取停滞）+ 解析 10 s / 连接 15 s / 响应头 20 s，修复 `timeout_per_call` 把慢速网络下超过 30 s 的大包误杀的问题。
- **修复 Windows 安装脚本拉起引号转义**：`updates.install()` 的隐藏 `cmd.exe` 改用 `CommandExt::raw_arg` 以 `/D /S /C "<脚本>"` 传入，修复 Rust 默认参数转义把脚本内引号变成 `\"` 导致带引号的安装器 / 重启路径无法执行的问题；新增无钩子真实拉起 `cmd.exe` 执行 `echo` 替身脚本的测试。
- **修复 daemon 断线状态广播顺序竞态**：`reader_task` 读到连接关闭时改为先广播 `disconnected` 状态、再拒绝在途请求（`fail_pending`），避免 CI 上 `connection_drop_rejects_inflight_and_auto_reconnects` 在请求返回后立刻断言状态时偶发失败。
- **验证与实跑（续）**：Rust `cargo test` 102 条（+6：断点续传、服务器忽略 Range 重下、被篡改断点丢弃重试、416 完成态直通、慢源判定、真实安装脚本拉起）；用真实 v1.3.50 Release 实测「下载至约 4 MiB 取消（`.part` 4,210,480 字节）→ 重试从该字节续传（主站过慢自动切备用源）→ 37,277,955 字节完整落盘并通过官方 SHA-256 校验」，续传阶段耗时 93.9s（含慢源切换）；Vitest 643 用例 / 78 文件保持全通过。
- **内置浏览器 WebView2 原生历史栈（Windows）**：`browser.rs` 通过 `with_webview` 直接调用 WebView2 原生 `CanGoBack / CanGoForward / GoBack / GoForward`，注册 `HistoryChanged` 事件实时同步 `browser:state` 的 `canBack / canForward`，并在页面加载完成时主动同步兜底；`go_back / go_forward` 优先走原生导航，调度失败才回退 JS。重定向、`history.pushState` 等场景下前进 / 后退按钮状态与真实历史栈一致；非 Windows 保留原启发式栈回退。
- **看护事件循环 MockRuntime 集成测试**：`watch_daemon_exit` 抽出可注入重启调度器的 `watch_daemon_exit_loop`，`AppState` 去掉未使用的 `AppHandle` 字段，`ensure_daemon_running` / `watch_daemon_exit` / `stop_managed_daemon` / `show_notification` 泛化为任意 `Runtime`；启用 `tauri` 的 `test` 特性新增 `watch_loop_reaps_child_schedules_backoff_and_fires_restart_on_mock_runtime`，在 MockRuntime 下用真实替身子进程覆盖「退出回收 → 记录退出码与重启次数 → 1 s 退避计时 → 自动重启回调」整条闭环。
- **验证与实跑（第九轮）**：Rust `cargo test` 102 → 104 条（+2：原生历史栈快照优先、看护事件循环闭环），`cargo fmt --check` / `cargo clippy --all-targets -- -D warnings` / `cargo build --release --offline` 全部通过；前端未改动，Vitest 643 用例 / 78 文件保持通过。
- **内置浏览器地址栏同步（`pushState` / `replaceState`）**：WebView2 `HistoryChanged` 回调同时读取 `ICoreWebView2::Source()` 修正历史栈当前条目 URL，修复实机发现的页内 `history.pushState` 后地址栏停留在旧 URL 的问题；新增单测 `native_history_source_updates_current_entry_url`。
- **Windows 10 实机回归（第十轮）**：在 Windows 10 专业工作站版 22H2（19045）实机启动 `target/release/haoyue-desktop.exe` 走查通过——无边框主窗口（自绘最大化 / 双击还原 / 标题栏拖动 / 高 DPI 布局）、页签切换时子 WebView 显隐与边界、内置浏览器 WebView2 原生前进 / 后退状态（普通导航、重定向、`pushState`、后退 / 前进）及地址栏同步均正常；Rust `cargo test` 104 → 105 条。
- **Rust 壳 UI 端到端冒烟（第十一轮）**：新增 `haoyue_desktop/e2e/tauri-ui-smoke.mjs` 与 `pnpm test:e2e:tauri`，通过 WebView2 CDP（Node 22 内置 `fetch` / `WebSocket`，零新增依赖）驱动真实 debug 应用；CI `desktop` 作业新增 debug 构建与 UI 冒烟，覆盖主窗口首屏、自绘最大化 / 还原、设置 17 分区、关于页 CUDA 12 扩展面板、真实审批弹窗、托盘创建与快捷键绑定探针 6 项。实测 `tauri-driver`/EdgeDriver 与 Tauri 强制 `app_local_data_dir` 不兼容，故采用同源 WebView2 CDP；debug-only 透传 WebView2 自动化参数（主窗口 / 审批 / 浮层）并新增仅 `debug_assertions && HAOYUE_E2E=1` 可用的 E2E 探针命令，release 安装包不受影响；Rust `cargo test` 105 条保持不变。

## [1.3.50] - 2026-12-21

### 桌面端 Rust / Tauri 2 原生壳（Windows 灰度）

- **Rust 原生桌面壳**：新增 `haoyue_desktop/src-tauri`（Tauri 2 + WebView2，25 个 Rust 源文件 / 68 个 Tauri 命令），渲染层经 `tauri-bridge.ts` 复用同一套 `DesktopApi`：受管 Runtime 拉起、就绪探测、日志脱敏落盘、崩溃指数退避重启（最多 5 次，健康运行 30 秒后清零）与优雅停止（1.5 秒宽限后强杀）；内置浏览器升级为原生子 WebView（label `browser`）并以导航白名单拦截（命中拦截时广播 `web:blocked`），不再使用 iframe 降级；审批请求改由独立置顶审批弹窗承接「允许 / 拒绝 / 在应用中查看」；托盘菜单改为脏标记看门狗（500ms 防抖 + 1s 最小间隔，60 秒仅兜底）；无边框主窗口 + 自绘最小化 / 最大化 / 关闭按钮（支持拖动、双击最大化与高 DPI）；全局快捷键、截图提问、电脑操作浮层、拖放附件、通知等能力与 Electron 版对齐。
- **精简安装包 + CUDA 12 加速扩展按需下载**：Rust 壳 NSIS 安装器改为 CPU 精简包（安装器约 35.5 MiB，较整包内置 CUDA 的约 122 MiB 降低约 70.9%；安装后约 120 MB），`runtime/win-x64` 的 `runtimes/win-x64/native/cuda12` 单独打包为 `Haoyue-Cuda12-Extension-<版本>-win-x64.zip`（约 213 MiB）随 Release 发布并纳入 `SHA256SUMS.txt`。关于对话框新增「本地模型 GPU 加速（CUDA 12）」面板：按需下载扩展包 → 按 `SHA256SUMS.txt` 校验 SHA-256 → 逐条校验 zip 条目（仅允许 `cuda12/` 下直接 `*.dll`，拒绝路径穿越）→ 解压到 Runtime 目录，重启应用生效；支持「移除加速扩展（恢复 CPU）」。Electron 安装包与便携版仍默认内置 CUDA 12，行为不变。
- **应用内自更新（Rust 壳）**：Windows 打包版启动后自动检查 / 手动检查 GitHub Releases 最新正式版，后台流式下载 `Haoyue-Rust-Setup-<版本>-win-x64.exe`（64 KiB 流式、进度推送、可取消），按同一 Release 的 `SHA256SUMS.txt` 校验后经隐藏 `cmd.exe` 执行 `/S` 静默安装并重启；非 Windows 或资产缺失时降级为「前往 Releases 手动下载」，支持跳过版本、切换稳定 / 测试通道。
- **签名与分发护栏**：`pnpm desktop:rust:dist` 复用 `WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD` 以 SHA-256 + DigiCert 时间戳对 Tauri 安装器做 Authenticode 签名；Release 同时校验 Electron 与 Tauri 两套安装器的签名状态；CI 的 `desktop` 作业加入 Rust `fmt / clippy / test`，`desktop-rust-package` 作业做构建 → 体积预算（安装器 < 60 MiB）→ 静默安装 → 断言无 `cuda12` 且含 CPU native → 启动拉起 Runtime → 卸载冒烟；`version.py` 纳入 `tauri.conf.json` 与 `Cargo.toml` 版本源；新增 [`docs/Rust桌面壳迁移说明-20261220.md`](docs/Rust桌面壳迁移说明-20261220.md)。
- **测试**：Rust `cargo test` 87 条（覆盖假 daemon 多路复用 / 错误码 / 重连 / 超时 / 局域网握手、supervisor 退避与真实子进程 / 真实替身进程连续崩溃到上限、自更新下载校验与安装脚本钩子、CUDA12 扩展本地假 HTTP Release 端到端 / 恶意 zip 拒绝 / 卸载）；渲染层新增 `tauri-bridge.test.ts`、`tauri-window.test.ts`、`native-browser-bounds.test.ts`，Vitest 共 643 用例 / 78 文件。

### 修复

- **侧栏时间分组单测跨午夜偶发失败**：`use-sidebar-tasks.test.ts` 的时间视图用例以 `Date.now()` 往前 1/2 分钟构造任务，在 UTC 午夜后 2 分钟内运行会把 2 分钟前的任务分到「昨天」导致断言失败；改为以本地当天正午为基准构造，消除与运行时刻相关的抖动（产品逻辑不变）。

### 体验与工具链加固（核查整改）

- **审批通知闭环**：点击原生「允许 / 拒绝」审批通知后，桌面端自动切到挂起该 `callId` 的会话并展示审批卡片，不再只唤起窗口。
- **应用内预览沙箱化**：`DocumentPreviewDialog` 不再使用 `v-html`，改为 `sandbox=""` 的 iframe 渲染 OOXML 生成 HTML，并明确提示「简化预览」范围。
- **产物中心体验治理**：主进程以 `nativeImage` 生成最长边 320px 缩略图（失败回退原文），一次最多 120 张、3 并发；资产列表默认分页 120 条可「显示更多」；监听各工作区 `.haoyue/outputs`（350ms 防抖）自动刷新；移入回收站文案明确可在系统回收站还原。
- **自动更新状态机与可观测性**：`UpdateStatus` 新增 `lastCheckedAt`，关于页显示上次检查时间与已跳过版本；`createUpdateManager` 支持注入 updater，新增假 `autoUpdater` 单测覆盖自动下载、跳过版本、手动覆盖、通道切换、失败时间戳。
- **首次引导增强**：环境探测新增磁盘可用空间（`statfs`），Windows 显卡探测结果缓存；本地模型卡片按内存档位提供一键复制 `ollama pull` 命令，并在磁盘不足 8 GB 时提示。
- **全局快捷键可配置**：新增 `shortcuts.json` 持久化与 `app:shortcuts-get/set`，设置 → 常规可编辑 / 禁用 / 恢复默认，并展示每一项注册结果（被占用 / 格式错误）；截图临时文件保留 24 小时自动清理；非 Windows 托盘菜单每 60 秒刷新最近会话与计划任务。
- **诊断包与崩溃转储治理**：日志尾部脱敏常见 API Key / Token 形态并限制 16 万字符，诊断包附脱敏说明；本地崩溃转储只保留最近 10 个。
- **可访问性基线**：新增 `useFocusTrap`（打开聚焦首个可交互元素、Tab 循环、关闭回焦），已接入关于、首次引导、产物中心、文档预览四个弹窗。
- **工具调用统一能力**：`ToolResult` 新增 `ErrorCode` / `Retryable` / `RetryAfterMs`；`ITool` 新增 `TimeoutSeconds` 与 `Idempotent`。Agent 执行层对带超时工具统一兜底、对只读幂等工具的可重试失败自动重试一次并提示重试原因。`WebFetch` 对 429/5xx/网络/超时返回可重试错误码与 `Retry-After`；`McpClient` 支持构造期配置超时，MCP 工具适配器声明 75 秒执行超时并区分瞬时传输错误。

### 架构遗留三项落地（大组件 / MCP 按需发现 / Linux 更新与签名）

- **`App.vue` 继续瘦身**：把会话消息派生（`buildConversationItems` / `buildActiveThreadSteps` / 分支构建 `buildBranchThread` / `branchTitleOf` / `branchKeepCount`）、虚拟列表高度测量指令（`v-measure.ts`）、全局快捷键处理（`useGlobalShortcuts`）与空任务工厂（`createEmptyThread`）拆为独立模块；`App.vue` 由 1974 行降至 1833 行，`check-line-budget.mjs` 行数预算同步由 2000 下调到 1850。
- **MCP 工具按需检索**：新增内置工具 `mcp_tool_search`（`McpToolSearchTool`）与提示词 `prompts/tool/mcp_tool_search.txt`。注册的 MCP 工具超过 8 个时，`ActiveTools` 默认只暴露 `mcp_tool_search` 与本回合已激活的 MCP 工具；模型按关键词检索后，匹配工具的摘要与完整参数 schema 返回并写入 `TurnExecutionScope` 激活集合，后续步骤直接调用；小目录（≤8）保持全量直出并隐藏搜索工具。
- **工具执行指标看板**：新增 `ToolMetricsStore`（按工具记录调用次数、失败、超时与耗时，追加写入 `~/.haoyue/tool-metrics.jsonl`，`HAOYUE_TOOL_METRICS_FILE` 可覆盖路径），Agent 工具执行完成后统一记录；新增 daemon RPC `tool.metrics`（契约同步、`contracts/daemon-contract.json` 快照与 TS SDK 更新，共 151 个 RPC）；设置 → 诊断与用量新增「工具执行指标」表，展示各工具调用量、成功率、平均 / P95 / 最大耗时与超时次数。
- **Linux 桌面端自动更新**：`createUpdateManager` 新增 Linux 检查模式（`platform: 'linux'`）——打包版启动后自动检查 GitHub Releases 最新正式版，发现新版本进入 `available` 状态并标记 `manualDownload`，关于页展示「前往下载」与「跳过此版本」，不再只依赖启动时弹窗；Windows 仍走 `electron-updater` 静默下载安装。补充 Linux 检查模式单测。
- **Windows 代码签名接入核对**：Release 工作流继续通过 `WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD` 映射 `CSC_LINK` / `CSC_KEY_PASSWORD` 交给 electron-builder 签名，并在配置证书时用 `Get-AuthenticodeSignature` 强制校验安装包证书链；`RELEASING.md` 补充证书配置、本地校验与失败排查说明。
- **文档与工作区维护**：`README.md` / `README_EN.md` 同步 MCP 按需检索、工具执行指标看板、Windows / Linux 更新与诊断入口说明；新增 [`docs/架构遗留落地说明-20261220.md`](docs/架构遗留落地说明-20261220.md)；更新测试与契约基线（运行时 1433 用例、桌面端 624 用例 / 75 文件、151 个 RPC 方法）；清理历史 `publish-backups/`、`coverage/`、`__pycache__/` 与 `%TEMP%` 下的测试临时目录。

## [1.3.49] - 2026-12-20

### 新功能（P0 体验闭环）

- **桌面端自动更新与版本中心**：Windows 安装版接入 `electron-updater`（`src/main/update-manager.ts`）——静默检查、后台下载、`update-prefs.json` 记录跳过版本与更新通道（稳定版 / 测试版），下载完成推送系统通知；关于弹窗重构为版本中心，展示当前版本、更新通道、更新说明、下载进度，支持「检查更新」「重启并安装」「跳过此版本」；`package.json` 增加 GitHub publish 配置与 `artifactName`（`Haoyue-Setup-${version}-win-x64.exe`），`build.py` 复制 `latest.yml` 与增量 `.blockmap` 到 publish 产物，Release 工作流随资产上传（electron-builder 调用加 `--publish never` 避免与 `gh release create` 冲突）。
- **首次使用引导**：新增 `OnboardingWizard.vue` 与 `src/main/onboarding-detect.ts`——探测本机内存 / CPU / 显卡（Windows CIM）与运行中的 Ollama / LM Studio，按内存给出可跑的本地模型档位；未配置任何模型提供商时自动弹出一次（可跳过并记忆），提供本地模型、云端 API（直接打开新增提供商编辑器，含 cURL / Python 导入）、局域网 Runtime 三条路径；「帮助 → 首次使用引导」可随时重开。
- **一键诊断包与崩溃转储**：新增 `crashReporter` 本地 minidump 留存（`userData/crash-dumps`，不上传）；抽出 `diagnostics-export.ts` 供设置页与「帮助 → 导出诊断包」共用，诊断包追加本地崩溃转储清单；帮助菜单新增「反馈问题…」按环境信息预填 GitHub Issue。
- **全局快捷键、托盘与系统集成**：新增 `Ctrl+Alt+Space` 显示/隐藏窗口、`Ctrl+Alt+N` 新建任务、`Ctrl+Alt+Shift+S` 截图提问（主屏截图落盘后自动放入输入框）、`Ctrl+Alt+A` 产物中心；Windows 托盘右键按需重建菜单（最近 5 个会话、暂停 / 恢复全部计划任务、退出）；设置 → 常规新增开机自启开关（`setLoginItemSettings` + `--hidden` 后台启动）；窗口不在前台时审批请求弹出带「允许 / 拒绝」按钮的可操作通知。
- **产物中心（Asset Hub）**：侧栏新增「产物」页——主进程 `assets:list/trash/preview` 扫描各项目与用户目录 `.haoyue/outputs`，支持类型 / 工作区 / 关键词筛选、图片缩略图、应用内预览、一键「引用」到输入框（图片作附件、文档作文件）、资源管理器定位与批量移入回收站；新增 `DocumentPreviewDialog.vue`。
- **应用内文档预览**：新增 `src/main/ooxml-preview.ts`（基于 `fflate`）把 docx / xlsx / pptx 解析为安全转义的 HTML（段落与标题、共享字符串工作表、幻灯片文本），文本类文件直读原文，并支持「系统打开」。
- **E2E 冒烟扩充**：新增第 4 条用例覆盖帮助菜单 → 首次使用引导、侧栏产物中心、关于页更新通道（离线与已配置环境均通过）。

### 修复

- **外部输出目录打包后产物被清理**：按 `RELEASING.md` 示例把 `HAOYUE_PUBLISH_DIR` 嵌在 `HAOYUE_BUILDER_OUTPUT` 之下（如 `C:/Temp/haoyue-out` + `C:/Temp/haoyue-out/publish`）时，`build.py` 结束清理会整树删除构建输出目录，把刚生成的便携版与安装包一并删掉。现在检测到嵌套时只清理产物目录之外的构建中间件（目录递归删除、普通文件直接删除），保留 publish 产物。
- **生产依赖高危公告**：`pnpm audit --prod` 报 `mermaid > dompurify < 3.5.0` 高危（GHSA-hrxw-jjj6-2g2j，嵌套 `<form>` 使模板表达式在净化后重组），CI 的 `Audit production dependencies` 步骤因此失败。`package.json` 的 `pnpm.overrides.dompurify` 由 `>=3.4.17` 提升为 `>=3.5.0`（锁文件解析到 3.5.1），审计恢复通过（仅剩 1 条 moderate，不阻塞 high 门槛）。

### 工程护栏

- **供应链巡检自动化**：新增 `.github/dependabot.yml`（npm / NuGet / GitHub Actions 三生态每周分组升级 PR）与 `.github/workflows/security-audit.yml`（每周一跑 `pnpm audit --prod --audit-level high --registry https://registry.npmjs.org` 与 `dotnet list package --vulnerable`，发现漏洞自动创建或追加 `security-audit` Issue 并让作业失败）；CI 的依赖审计步骤固定 npm 官方源（镜像源无 audit 端点）。
- **桌面端 E2E 冒烟（Playwright Electron）**：新增 `haoyue_desktop/e2e/app-smoke.spec.ts` 与 `pnpm test:e2e`——首屏可交互、设置工作台 17 个分区逐一切换、「新增提供商」弹窗开/关；CI 桌面作业在 `pnpm build` 后真实拉起 Electron 主进程 + preload + 渲染进程；主进程在 `HAOYUE_E2E=1` 时跳过阻塞式 `showErrorBox`，无 Runtime 环境（CI）验证离线首屏、17 个设置分区切换与设置页只读态，本机有 Runtime 时额外覆盖「新增提供商」弹窗开/关；现已扩充到 4 条用例（含帮助菜单 / 首次引导 / 产物中心 / 关于页更新通道）。
- **build.py 单测与输出治理**：抽出 `cleanup_builder_output` / `configure_output_dirs` 纯函数并新增 10 条单测（`tools/tests/test_repo_tools.py`，CI connectors 作业以 pytest 运行）；新增 `--output-dir` / `--publish-dir` CLI 参数（优先于环境变量）；`remove_directory` 对 Windows 临时文件锁指数退避重试；新增 `tools/prune_publish.py --keep N [--apply]` 预览/清理历史 publish 版本目录（默认保留最新 3 个）。
- **双时区跑测**：CI 桌面端单测在 `TZ=Asia/Shanghai` 与 `TZ=UTC` 下各跑一遍，拦截忽略时区的日期断言。
- **CodeQL 静态扫描**：新增 `.github/workflows/codeql.yml`（javascript-typescript + csharp，push / PR / 每周定时）。
- **发布签名校验与徽章**：Release 工作流在配置 `WINDOWS_CSC_LINK` 时用 `Get-AuthenticodeSignature` 校验 Setup 证书链有效（未配置时跳过）；中英文 README 增加 CI / Release / CodeQL 状态徽章。

## [1.3.48] - 2026-12-19

### 修复

- **侧栏任务时间单测与日期解耦**：`use-sidebar-tasks.test.ts` 的「后台任务状态覆盖会话推导，行内取消走 task.cancel」把任务时间写死为 `2026-12-03T09:00:00` 并断言侧栏显示 `09:00`，而 `formatTaskTime` 的规则是「当天只显示 HH:mm」——隔天运行即失败（实际显示 `12-03 09:00`）。改为按本地当天 09:00 构造 `createdAt`，产品逻辑不变，桌面端用例恢复 601/601 全绿。

### 文档

- **UI 功能与按键核查报告**：新增 [`docs/核查报告-UI功能与按键-20261219.md`](docs/核查报告-UI功能与按键-20261219.md)——74 个组件 / 467 个 `<button>` / 643 处事件绑定静态接线核对（无死键、无空点击、无未声明处理函数），57 个组件 emit 消费、4 处 `defineExpose`、preload ↔ 主进程 IPC 通道（36/33）与 daemon 150 方法契约对账，设置 17 分区全可路由；`pnpm typecheck`、601 条桌面用例与 `guard:components` 全过，附「安装版 v1.3.38 冒烟 / HEAD 未逐页人工走查」的未覆盖边界。
- **README 与文档索引同步**：`README.md` / `README_EN.md` 的设计文档清单收录核查报告，`docs/` 与 `version.py`（四处版本源）结构说明对齐现状；`haoyue_doc/README.md` 索引登记新报告并更新日期；修复 README 尾部多余空行并统一为 LF 行尾（与 `.gitattributes` 一致）。

## [1.3.47] - 2026-12-03

### 重构

- **任务监控栏拆分**：四组开关配置、后台任务快照、记忆广播（只留最近 12 条）与 13 个区块的聚合计数下沉到 `use-task-monitor.ts`（内部只做数据域，不碰 DOM、不 emit）；355 行 scoped 样式迁到 `components/task-monitor.css`（`<style scoped src>`）。`TaskMonitorPanel.vue` 773 → 339 行，模板绑定与「打开会话 / 切换任务」事件未改。
- **侧栏拆分**：跨会话检索（2 字阈值、300ms 防抖、按序号丢弃过期响应、已加载会话去重）下沉到 `use-sidebar-search.ts`；项目折叠与视图模式持久化、`task.list` 快照与行内取消、任务列表裁剪（关键词/归档/一屏 40 行）、时间视图分组下沉到 `use-sidebar-tasks.ts`。`Sidebar.vue` 769 → 577 行，行内重命名、右键菜单上下翻转判定与对外事件留在组件里；`task.updated` 与重连补拉的订阅改由组合式统一启停。
- **两处纳入回归**：新增 `use-task-monitor.test.ts` 七条（配置与任务加载、未打开不请求、配置失败回落、列表失败清空、记忆广播截断、折叠态重置、时间/状态文案）、`TaskMonitorPanel.test.ts` 六条（分组渲染与 13 个区块、关闭不请求、task.updated 重拉、记忆区块只留 6 条、点击任务行抛 openSession、卸载退订）、`use-sidebar-search.test.ts` 四条（防抖检索与本地去重、单字不发请求、失败文案、dispose 取消定时器）、`use-sidebar-tasks.test.ts` 七条（折叠持久化、视图模式重置、后台任务状态与取消、取消交回父级、项目/全局分组、关键词裁剪与时间视图、事件订阅与解绑），侧栏组件测试补两条（远端命中渲染、行内取消走 task.cancel）。桌面用例 575 → 601（67 → 71 个文件）。

## [1.3.46] - 2026-12-03

### 重构

- **计划任务页拆分**：列表加载、新建/编辑草稿、保存校验、启停、立即运行、删除与运行结果摘要下沉到 `use-scheduled-tasks.ts`（任务域不含页面生命周期）；385 行 scoped 样式迁到 `components/scheduled-tasks.css`（`<style scoped src>`）。`ScheduledTasksDialog.vue` 789 → 243 行，模板绑定未改。
- **提供商编辑器拆分**：回填、模型列表增删、cURL/Python 导入、本地 GGUF 扫描与注册、高级选项默认值、保存载荷（未展开高级区时压回默认）下沉到 `use-provider-editor.ts`；模型列表与扫描结果拆为 `ProviderModelsSection.vue`（变更全部以事件抛回父级）。`ProviderEditorDialog.vue` 752 → 351 行，弹窗骨架、快捷键与两个子弹窗留在组件里。
- **两页纳入回归**：新增 `use-scheduled-tasks.test.ts` 十一条（未打开不请求、列表加载、新建/编辑草稿与自定义 cron、预设写入、空值拦截、create/update 分派、启停与运行 action、工作目录映射、时间/状态/摘要格式化）与 `use-provider-editor.test.ts` 十条（回填与高级区判定、批量加模型、cURL 导入与失败提示、本地 GGUF 与 mmproj 拦截、未开高级压回默认、删除密钥优先、扫描目录缺失、协议切换补地址）；另有 `ProviderModelsSection.test.ts` 四条（数量与空态、输入与添加事件、配置/删除与本地加载入口、扫描注册）。桌面用例 550 → 575（64 → 67 个文件）。

## [1.3.45] - 2026-12-03

### 重构

- **知识中心条目区拆分**：条目列表 / 检索 / 标签筛选 / 排序 / 增删改 / 导出与高亮下沉到 `use-knowledge-entries.ts`（组合式只做条目域，写入后的联动刷新仍走 `KnowledgeLinks`）；条目表单拆为 `KnowledgeEntryForm.vue`（本地草稿副本，提交整份交回页面），条目列表拆为 `KnowledgeEntryList.vue`（折叠展开、来源与标签徽章、编辑/删除入口，数据与动作全由页面传入）。`KnowledgeBaseDialog.vue` 818 → 535 行，模板绑定保持不变。
- **条目区纳入回归**：新增 `use-knowledge-entries.test.ts` 九条（list / retrieve 分流与 limit、标签筛选往返、三种排序、草稿填充与清空、新增带 notebookId 与编辑带 id、空标题与超长拦截、删掉被筛标签最后一条后清筛选、转义后高亮、写入后清检索词）、`KnowledgeEntryForm.test.ts` 六条（新增/编辑标题、空值禁用保存、提交整份草稿、草稿换引用重置、取消不发保存、超限标红）与 `KnowledgeEntryList.test.ts` 五条（加载态与两种空态、标签筛选不触发展开、折叠/展开的元信息、编辑删除与行点击事件）；桌面用例 530 → 550（61 → 64 个文件）。

## [1.3.44] - 2026-12-03

### 重构

- **输入框拆分**：图片/文件附件的模型与三条入口（选择、粘贴、拖拽）、去重互斥与上限校验、模型视觉能力切换时的升降级移到 `use-composer-attachments.ts`；`@` 引用与 `/` 命令两个本地面板（防抖、请求序号、互斥、键盘导航与插入）移到 `use-composer-completion.ts`；语音录制的会话与计时器生命周期移到 `use-composer-recording.ts`。组件只保留输入值、提示条、发送/停止、工具栏与对外暴露的快照接口，`Composer.vue` 928 → 456 行，模板绑定未改。
- **输入框纳入组合式回归**：新增 `use-composer-attachments.test.ts` 十条（格式/数量/单张上限拦截、同路径去重、图片与文件互斥、按视觉能力分流的文件选择、降级与纯截图保留）与 `use-composer-completion.test.ts` 八条（`/` 过滤与空格收起、与 `@` 互斥、命令填入、disabled 不弹面板、150ms 防抖只发最后一次、慢响应按序号丢弃、引用插入与收起）；桌面用例 512 → 530（59 → 61 个文件）。

### 修复

- **降级为文件附件实际不落地**：模型切到不支持视觉时，原实现一边遍历图片一边调用 `addFileByPath`，而该函数会排除「已在图片卡片里的同路径素材」，结果每张带路径的图片都被自己挡住，提示说「已自动转为文件附件」但列表是空的。改成先摘掉图片再逐个转文件，降级真正生效。

## [1.3.43] - 2026-12-03

### 重构

- **消息气泡拆分**：工具活动区（思考折叠、工具行入参与结果、文件修改汇总卡）拆为 `ConversationToolActivity.vue`，附件区（用户文件、用户图片宫格、助手「已查看」图片）拆为 `ConversationAttachments.vue`；耗时/摘要/diff 统计/工具分组下沉 `conversation-tools.ts`，正文内联媒体路径识别下沉 `conversation-media.ts`（去重并最多取 4 条），朗读状态与音频元素收进 `use-speech-playback.ts`（卸载自动停播）；332 行 scoped 样式迁到 `components/conversation-message.css`。`ConversationMessage.vue` 944 → 393 行。
- **消息组件纳入回归**：新增 `conversation-message.test.ts` 七条（用户文件与图片、工具行耗时与展开、修改卡统计与 `openDiff`、错误卡重试、复制反馈 1.5 秒复位、朗读合成与二次点击停止、压缩系统卡）与 `conversation-media.test.ts` 六条（媒体路径提取与分类、去重与上限、耗时格式、摘要优先级、diff 统计、工具分组）；桌面用例 499 → 512（57 → 59 个文件）。

## [1.3.42] - 2026-12-03

### 重构

- **设置外壳瘦身**：分区清单、扩展中心类目、搜索关键词与命中规则、分区归一化下沉到 `settings-sections.ts`；常规页（外观/回复语言/发送快捷键/运行时连接/工具执行策略）拆为 `SettingsGeneralPanel.vue`，技能页（启停、导入、打开位置、两段式删除、技能市场二级视图）拆为 `SettingsSkillsPanel.vue` 并自行加载列表，规则与记忆页拆为 `SettingsRulesMemoryPanel.vue`。外壳只留导航、分区路由、离线横幅、提示条与智能体页状态，`SettingsDialog.vue` 970 → 583 行。
- **设置页纳入组件回归**：新增 `settings-sections.test.ts` 六条（id 唯一且关键词齐全、扩展中心目录、按标签与关键词命中、空结果与空串、分区归一化）与 `settings-skills-panel.test.ts` 五条（列表与启用计数、启停载荷取反、工作区技能隐藏删除且全局技能两段式确认、多文件导入逐个上报、离线空态文案）；桌面用例 488 → 499（55 → 57 个文件）。

## [1.3.41] - 2026-12-03

### 重构

- **项目属性面板拆分**：工作区覆盖项的选项表、表单默认值、表单 → 规范化快照（缺失记 null，便于 diff）、配置回填与模型目录转下拉项下沉到 `project-agent-config.ts`；「读配置 → 填表」「表单 → diff → 保存 → 回读」两段异步流程与保存提示移到 `use-project-agent-config.ts`；462 行 scoped 样式迁到 `components/project-properties.css`。`ProjectPropertiesDialog.vue` 1010 → 443 行，模板绑定保持不变。
- **推理加速面板拆分**：本地模型看板、显存治理、回合预算、上下文压缩比例、提供商级默认、预热/卸载/基准测试与参数预设的全部状态和动作移到 `use-inference-panel.ts`；预设的 localStorage 读写与命名规则独立成 `inference-presets.ts`；223 行样式迁到 `components/settings-inference-panel.css`。`SettingsInferencePanel.vue` 1009 → 268 行，组件只保留排版与文档注释里的写入口约定。
- **两组面板纳入组件回归**：新增 `project-agent-config.test.ts` 六条（空表单全 null、验证链裁行、非数字温度不入库、三态自动验证、配置回填与快照往返、模型下拉首项继承）与 `inference-panel.test.ts` 七条（只读本地已启用模型、生效参数与来源/实测、模型级覆盖警告、驻留策略保存载荷、回合预算夹取、预设落盘与重名拦截、确认后删除预设）；桌面用例 475 → 488（53 → 55 个文件）。
- **会话阅读位下沉组合式**：滚动跟随、视口测量、虚拟列表窗口与长会话测高缓存从 `App.vue` 迁到 `use-conversation-scroll.ts`；窗口计算独立成纯函数 `computeVirtualWindow`（上下占位之和恒等于全文高度，检索时禁用裁剪）。测高仍然不触发重算（避免挂载 → 测量 → 换窗口自激），只在切任务清空缓存时用代次让窗口按估算高度重算一次。`App.vue` 1985 → 1933 行。
- **阅读位纳入组件回归**：新增 `conversation-scroll.test.ts` 十条——短会话全量挂载、长会话按视口开窗且占位补齐总高、检索时禁用裁剪、未测高行用估算值且负高度被忽略、测高/清空切换、滚出底部取消跟随、回到底部恢复跟随、非跟随时不自动滚底（`force` 强制）、`jumpToLatest` 平滑回底、未挂载元素与视口测量；桌面用例 465 → 475（52 → 53 个文件）。

## [1.3.40] - 2026-12-03

### 重构

- **智能体团体面板拆分**：草稿模型、协作模式/失败策略/工具选项、保存前校验与提交载荷集中到 `agent-teams-model.ts`；编辑表单拆到 `AgentTeamEditor.vue`（组件内维护本地副本，保存时整份交回父面板，避免直接改 prop），运行面板拆到 `AgentTeamRunPanel.vue`，运行轨迹拆到 `AgentTeamRunsList.vue`，各带自己的 scoped 样式。`SettingsAgentTeamsPanel.vue` 1056 → 448 行。
- **团体面板纳入组件回归**：新增 `agent-teams.test.ts` 六条——列表摘要徽章（只计启用成员）、编辑器创建并裁剪名称、空名称与无成员两条校验、成员行增删、运行面板发起 `team.run`、确认后 `team.delete`；桌面用例 453 → 459（50 → 51 个文件）。
- **模型加载配置拆分**：`LocalModelLoadSettings` 类型、表单默认值、`toLoad`/`applyLoad` 转换、`validateLoad` 校验与停用词增删下沉到 `model-load-settings.ts`（`ModelConfigModal` / `ProviderEditorDialog` 的导入随之改指向），311 行 scoped 样式迁到 `components/model-load-settings.css`。`ModelLoadSettingsDialog.vue` 1026 → 528 行。
- **加载配置纳入组件回归**：新增 `model-load-settings.test.ts` 六条——按已存配置回填（自动优化关闭时上下文可编辑）、保存走 `model.update` 且空值还原为 null、温度越界阻止保存、`model.test` 验证通过并报耗时、停用词 chip 增删、Esc 关闭；桌面用例 459 → 465（51 → 52 个文件）。

### 修复

- **团体运行测试串行化**：`TeamRunIndex` 是进程级单文件，`ReconcileOnStartup` 会遍历整份索引再清空；`TeamRunAsyncTests` 与 `TeamRunnerTests` 并行执行时，一方的 `TeamRunner` 写入 running 条目会让另一方的对账计数多出 1（CI 出现过 expected 1 / actual 2），清空索引还会抹掉对方数据。两个类改用 `[Collection(TeamRunCollection.Name)]` 的禁并行集合，串行执行。

## [1.3.39] - 2026-12-03

### 重构

- **MCP 面板拆分**：详情编辑（表单状态、凭据行、连接串识别与自动命名、保存/移除）下沉到 `use-mcp-editor.ts`，预设图标与 GitHub 品牌标移到 `mcp-preset-icons.ts`（图标统一 `markRaw`，消除 `<component :is>` 的响应式代理告警），653 行 scoped 样式迁到 `components/mcp-panel.css`（`<style scoped src>`）。`McpPanel.vue` 1432 → 487 行，模板里的 `(detail as McpServerSummary)` 强转改为 `editingServer` 计算属性。
- **MCP 面板纳入组件回归**：新增 `mcp-panel.test.ts` 五条——列表状态行与计数、启停走 `mcp.upsert` 切换载荷、打开服务器后名称锁定并保存、确认后 `mcp.remove`、自定义服务器按命令自动推断名称；桌面用例 442 → 447（48 → 49 个文件）。
- **知识中心拆分**：数据形状与共享选项集中到 `knowledge-types.ts`；来源区（文本收录 / 网页抓取 / 文件导入、预览窗口化读取、刷新与删除）迁到 `use-knowledge-sources.ts`，笔记本侧栏迁到 `use-knowledge-notebooks.ts`，语义索引的批循环与取消标记迁到 `use-knowledge-semantic.ts`，同义词表迁到 `use-knowledge-synonyms.ts`。各区块经一个 `KnowledgeLinks` 通道共享范围参数、RPC 与消息，页面只保留条目搜索/排序/增删改、导出与 Esc 分层。`KnowledgeBaseDialog.vue` 1256 → 818 行。
- **知识中心纳入组件回归**：新增 `knowledge-base.test.ts` 六条——笔记本/条目/语义状态加载、内联表单保存条目、输入后 350ms 防抖检索并高亮命中、选中笔记本限定条目与来源、标签精确筛选、Esc 先收表单再关页；桌面用例 447 → 453（49 → 50 个文件）。

## [1.3.38] - 2026-12-02

### 重构

- **模型目录下沉为共享 store**：新增 `model-catalog.ts`，集中 providers / models / 活动模型 / 目录选项与 provider 增删改、连通性探测、模型切换、加载验证；「模型与提供商」页迁移到 `SettingsModelsPanel.vue`，`SettingsDialog` 只保留绑定与 `runtimeChanged` 转发。根模型与视觉模型下拉继续读同一份目录，不再各拉一次。`SettingsDialog` 1819 → 970 行。
- **提供商操作纳入回归**：`settings-dialog.test.ts` 增加「活动提供商切换」「删除前确认」两条，桌面用例 438 → 440。
- **规则与记忆页拆分**：结构化规则与事实库分别下沉到 `use-managed-rules.ts` / `use-memory-facts.ts`，整页只保留规则文件正文与共用外壳；441 行 scoped 样式迁到同目录 `rules-memory.css`（`<style scoped src>`），`RulesMemoryDialog.vue` 1440 → 658 行。补两条回归：脏检查后 `Ctrl+S` 才保存规则文件、记忆页新增事实走 `facts.add`；桌面用例 440 → 442。

## [1.3.37] - 2026-12-02

### 完善

- **设置面板纳入组件回归**：新增 `settings-dialog.test.ts`（17 个设置分区与默认「常规」激活、扩展页收敛为连接器/技能/专家三类、按关键词过滤且无命中提示可清空、离线横幅与 Esc 关闭、诊断页按需加载并聚合用量 KPI）与 `rules-memory.test.ts`（整页 region 加载根规则并显示绝对路径、切到记忆页签读取 `MEMORY.md`、`Ctrl+N` 打开内联新建、无脏数据时 Esc 关闭）。桌面用例 429 → 438（46 → 48 个文件）。
- **诊断看板拆为独立组件**：`SettingsDialog.vue` 的「诊断与用量」整段（健康体检、用量 KPI、趋势图、后台日志、诊断包导出）迁到 `SettingsDiagnosticsPanel.vue`，自带加载态与 `usageDays` 监听，外壳不再为它套一层 loading；`SettingsDialog` 1819 → 1454 行，`styles.css` 分层索引不变。
- **`styles.css` 补分层索引**：文件头新增 8 层总览（令牌 / 基础元素 / 应用骨架 / 对话区 / 输入区 / 设置与功能面板 / 右侧工作区 / 适配层），并在各层起点插入 `===== 层 N` 标记，说明以标记而非行号定位；后续拆分按层移动即可，当前 8507 → 8533 行（预算 9000）。

## [1.3.36] - 2026-12-02

### 完善（2026-12-02）

- **已归档任务支持批量恢复**：面板头部新增「全部恢复」，与「全部删除」对称；批量恢复走 `applyBatch` 逐项处理，单条失败不中断其余任务，结束后统一提示失败数量，未加载项目的会话计入失败而不是静默跳过。
- **已归档分组措辞统一**：未绑定项目的分组由「任务」改为「不绑定项目」，与上方筛选器同名，避免同一批任务两种叫法。
- **侧栏搜索空体验补齐**：搜索无结果时提示「没有匹配「关键词」的任务」并提供行内「清除搜索」，不再只显示「无任务」让人以为列表坏了。
- **组件级测试从 0 到 3 个文件**：新增 `sidebar-grouping.test.ts`（时间视图不含项目任务、项目节点唯一归属、项目菜单归属、搜索空态清除）、`welcome-page.test.ts`（无推荐卡、四个快捷入口事件、未绑定目录引导）、`archived-tasks.test.ts`（按项目分组、只列已归档、恢复事件、批量恢复），桌面用例 410 → 421（41 → 44 个文件）。
- **输入区与消息组件纳入回归**：新增 `composer-toolbar.test.ts`（附件在左、语音第二；空输入禁用发送、有文本才可发；运行中停止按钮不会被挤掉且可排队发送；联网胶囊被全局闸门压制时的态）与 `message-list.test.ts`（用户气泡复制/编辑、助手模型标签与不满意反馈、仅流式中显示思考占位、会话搜索命中态 dimmed）。桌面用例 421 → 429（44 → 46 个文件）。

## [1.3.35] - 2026-12-01

### 修复（2026-12-01）

- **侧栏「按时间」视图重复列出项目任务**：时间分组的平铺来源此前是全部任务，绑定项目的任务因此同时出现在「今天 / 近 30 天」分组和项目文件夹下。现在时间分组只平铺不绑定项目的任务（`unboundThreads`），项目任务统一收在项目文件夹内；项目区在两种视图下都保持展开，避免项目任务看起来消失；空列表提示改为「无任务（项目任务在下方项目文件夹内）」，顶层区块标题统一为「任务」。

## [1.3.34] - 2026-12-01

### 界面（2026-12-01）

- **桌面端视觉重做为豆包风格**：新增最后一层 `theme-doubao.css`（叠加在 `styles.css` 与既有 `ide-theme.css` 之后，删掉 `main.ts` 的一行 import 即可整体回退）。主色改为蓝紫 `#4D6BFE`，侧栏改为 252px 浅灰轨道 + 白色主画布，取消主区左侧边线与卡片阴影；对话流收窄为 760px 居中列，用户消息改为右对齐浅灰气泡（18px 圆角、无边线），助手正文 15px / 1.75 行高，角色标签保留但去掉等宽大写；输入卡改为 22px 圆角、细描边 + 轻投影，聚焦时蓝圈，发送键为 32px 圆形蓝钮；同步覆盖深色与「跟随系统」两套令牌，滚动条、选中色一并收敛。
- **欢迎页**：头像 + 「你好，我是浩玥」+ 时段问候，项目路径降为 12px 说明行；按产品决定移除原「探索并理解代码 / 构建新功能、应用或工具 / 审查代码并提出修改建议 / 修复问题和失败」四张推荐卡（连同 `useStarterPrompt` 处理函数一并删除），新增「扩展与插件 / 知识库 / 计划任务 / 已归档」快捷胶囊，全部接到既有面板。窄窗（≤900px）按整幅宽度排版。
- **工作区速览**：目录明细默认收起（标题行仍显示路径、刷新与读取状态），把推荐卡留在首屏；展开后列表限高 240px 内部滚动。
- **输入区**：附件按钮前置为豆包式「+」起点，联网开关从纯图标改为带「联网」文字的胶囊（开启时蓝底蓝字，被全局闸门关闭时仍显示为抑制态），推理深度与模型选择保持原控件与语义。

### 工程治理（2026-12-01）

- **契约瘦身（153 → 150）**：移除四个没有任何一等前端调用、且与既有方法职责重叠的 RPC——`task.get`（`task.list` 可取）、`session.resume`（`session.get` / 回合参数 `sessionId` 已覆盖）、`knowledge.search`（`knowledge.retrieve` 是其超集）、`doctor`（`doctor.run` 的结构化版才是桌面在用的入口）、`lock.list`（锁视图并入 `doctor.run` 的「文件写锁」检查，诊断能力不减）。契约快照、TS SDK、桌面契约类型同步重生成；`DocsFacts` 与 README 中英双版数字对齐。
- **技能卸载**：新增 `skill.delete`（150 号方法）——只允许删除全局技能目录下的直接子目录，工作区技能属于项目文件、内置/外部目录一律拒绝并说明原因；删除时同步清理停用记录与版本账本，避免重装出现幽灵版本。桌面「设置 → 扩展 → 已安装」每个全局技能新增删除按钮（两段式确认，第二下变实心红底），工作区技能不显示入口。
- **生成物保留策略**：`.haoyue/outputs` 从「无界增长」改为按两条水位清理——`agent.outputsRetentionDays`（默认 30 天）与 `agent.outputsMaxMegabytes`（默认 1024 MB），取更严格的一侧；单文件被占用只跳过不中断，空目录顺手删掉。清理与每日会话维护同一周期执行，并新增 `workspace.cleanOutputs` 供设置页「立即清理」手动触发（返回删除数、释放字节与剩余量）。
- **撤销横幅标注边界**：撤销账本只覆盖 builtin 文件写入；本回合若还跑过 shell / 生成物 / MCP 工具，横幅现在会点名这些工具并说明「不在撤销范围内」，按钮 tooltip 同步改为「只恢复文件工具写入的内容」，避免把 `agent.undo` 误解为整回合回滚。
- **接线层测试补齐**：新增 `TeamApi`（团体列表 / 保存 / 复制 / 删除 / 运行拒绝 / 运行记录 / 取消）与 `RulesMemoryApi`（事实增删改、确认、置顶、取代与恢复、冲突解决）方法级回归 12 条，外加技能删除 4 条、生成物清理 7 条、撤销边界 2 条；runtime 用例 1406 → 1429，桌面 407 → 409。
- **前端护栏**：`App.vue` 的「本次允许」审批浮层拆为 `ApprovalDialog.vue`；行数预算新增 `.css` 维度（当前 8.5k 行，水位 9k），样式表不再是无护栏增长。

### 新增

- **设置 → 编码**：集中管理 Git 与安全工作流。Git 分支前缀（haoyue 新建分支时预填此前缀，留空则不添加前缀）与始终强制推送（haoyue 推送时使用 `--force-with-lease`：改写远端分支历史，但远端已变化时拒绝覆盖）经 `advanced.get/set` 的 coding 节持久化；Worktrees 子区展示当前工作区的 Git 工作树索引（`git worktree list`，支持刷新）；安全子区提供「三层渐进式扫描与自动修复」总开关。
- **Git 工作区面板行为接入**：面板新增「新建分支」（内联输入，按配置的分支前缀预填）与「推送」入口；开启安全开关后推送前先执行密钥 / 口令 / 私钥 / API 令牌快扫（第一层，含文件数与大小上限），命中即列出高 / 中级发现并需确认后再推送。新增主进程能力 `project:git-create-branch`、`project:git-push`、`project:git-worktrees`、`project:security-scan` 及对应 IPC / preload 桥接。
- **规则与记忆可控化**：新增结构化规则能力（`rules.list/save/delete/resolve`）——全局 / 项目作用域、启停与优先级，规则每回合重读、保存后下一回合生效；全局与项目同标题规则冲突时给出提示，并可显式选择「项目胜出 / 全局胜出 / 合并到项目」，解决结果与操作者写入命中记录。事实库新增用户侧管理（`facts.list/add/update/delete/pin/restore/confirm`），置顶事实优先注入；仲裁结果（保留哪条、取代了哪些）可见，误判可一键撤销并形成反向仲裁。规则、事实与命中记录按工作区隔离。
- **事件钩子扩展**：触发事件从 2 类扩到 5 类（`session.start` / `tool.before` / `tool.after` / `task.completed` / `schedule.completed`），支持通配符匹配、1–120 秒超时与失败策略（放行并告警 / 阻断，阻断仅对 `tool.before` 生效）；`session.start` 输出可注入系统提示。执行台账经 `hooks.list` 返回体的 `ledger` 节点读取，执行结果写入按工作区隔离的 JSONL 台账（`.haoyue/hooks-ledger.jsonl`，默认保留 2000 条，溢出按日期归档到 `.haoyue/hooks/archive/`）。
- **智能体团体**：新增 `team.list/save/delete/copy/run/cancel/runs`，按工作区管理团队与成员（角色、职责、模型、工具白名单、专家），支持顺序执行、并行执行、主管调度、评审制四种协作模式，可设轮次上限、整体超时、成员重试与失败策略（停止 / 跳过继续 / 降级汇总）。`team.run` 受理即返回 runId，进度经新增广播 `team.run.updated` 推送，任意阶段可取消并收敛为 cancelled；daemon 启动时把残留 running 运行对账为 interrupted 并清理临时产物。最终结果汇总为一条普通助手消息，不使用分组卡片。
- **工具细粒度权限**：工作区配置新增 `allowedTools`、`disabledTools` 与 `allowToolFallbackToGlobal`，按「全局硬禁用 > 工作区禁用 > 工作区白名单 > 角色预置 > 团体成员清单 > 单次调用清单」逐层收窄（deny 优先），支持 `server/tool`、`server/*`、`*/tool` 通配符。越权工具降级为「该工具不可用」并记入钩子台账，回合继续而不整体失败；角色 / 成员清单裁空时默认保持空集（fail-closed），仅在显式开启降级开关后回退工作区清单。桌面端「设置 → 工具权限」可编辑白名单与硬禁用清单（同一套模式校验，非法即拒绝保存）、校验模式格式并切换降级开关；保存后按 `config.save` 的 `applied` / `appliedReason` 回执区分「下一回合生效」「写入别的工作区」「当前工作区未受信」三种结果。磁盘上历史手工写入的非法条目在加载时单独列出并提供一键清理，不阻塞其它字段保存。
- **审批决策留痕**：每次审批（内置高危守卫、工具同意、风险分级）写入 `ApprovalDecisionEvent`——工具名、参数摘要、原因、工作区、回合 id、操作者与结果（批准 / 拒绝 / 超时 / 取消），可经 `events.recent` 回放核对；事件裁剪时审批记录单独保留最近 2000 条，不被普通事件挤出。
- **定时任务接入审批通道**：定时运行与手动回合共用交互式审批注册表，高风险工具不再被静默放行；`approval_request` 广播到已连接客户端，120 秒内无响应按拒绝处理（fail-closed），每次运行以 `schedule:<taskId>:<runId>` 标识写入审计。
- **项目任务目录**：项目内发起的后台 / 定时任务在项目根下建立独立目录 `.haoyue/tasks/<taskId>/`，产物写入其 `outputs/`；PathGuard 按真实路径（含符号链接 / junction）在创建前后校验，无法证明在项目内时拒绝受理，绝不静默写回全局目录。任务历史裁剪时对应任务目录一并清理，避免目录无限增长；无项目归属的全局任务保持原落点。
- **侧边栏项目任务**：项目节点下挂任务列表，支持展开 / 折叠（状态持久化）、状态徽标（排队 / 运行中 / 完成 / 失败 / 已取消）与最近时间、运行中一键取消（后台任务走 `task.cancel`、普通回合走 `agent.cancel`）、项目行内 `+` 新建任务；重启后恢复上次选中的会话，存储值失效时回退最近更新。
- **GitHub CLI（gh）连接器**：新增 `github-cli` 官方连接器与独立内置 MCP 服务器（`connectors/servers/haoyue_gh_server.py`），复用本机已登录的 `gh`。暴露 11 个白名单工具：8 个只读（`gh_auth_status` / `gh_repo_view` / `gh_repo_list` / `gh_issue_list` / `gh_issue_view` / `gh_pr_list` / `gh_pr_view` / `gh_pr_checks`）与 3 个显式写（`gh_issue_create` / `gh_issue_comment` / `gh_pr_create`）。参数按正则 / 枚举 / 长度收敛并拒绝 `-` 开头的选项注入，全部以参数列表交给子进程（不经 shell），不提供任意 `gh api` 透传；复用 gh 自身凭据，不读取 / 不落盘 / 不输出 token（输出统一脱敏与截断）。未安装 / 未登录 / 超时 / 404 / 速率限制均返回可执行中文提示。设置 → 扩展的连接器卡片展示 gh 安装版本、登录账号与可用性，并提供安装文档、复制 `gh auth login` 与登录文档引导。工具仍受既有权限体系约束：全局硬禁用 > 工作区 `disabledTools` > 工作区 `allowedTools` > 角色预置 > 团体成员清单 > 单次调用，逐层收窄、deny 优先；越权只返回「该工具不可用」并写入钩子台账；未新增 RPC（复用 `connectors.list` 返回体并附带 `ghCli` 快照）。
- **契约与测试计数（合并后）**：RPC 方法 138 → 150（本批新增 8 个后经瘦身移除 5 个、补入 `skill.delete` 与 `workspace.cleanOutputs`），新增广播 `team.run.updated`；桌面 vitest 409 用例（41 个文件），runtime 测试 1429 + CLI 27。新增覆盖测试类：审批留痕、事实用户控制、结构化规则、任务目录、团体同步 / 异步、工具权限、GitHub CLI 探测与连接器约束、侧边栏项目任务与工具权限桌面逻辑、接线层（团体 / 规则与记忆）、技能删除、生成物清理。

### 变更

- **钩子执行台账入口归一**：移除与 `hooks.list` 重复的 `hooks.runs` 方法；执行台账统一从 `hooks.list` 返回体的 `ledger` 节点读取，行为与保留条数不变。
- **契约登记握手与分发别名**：快照新增顶层 `handshake`（首帧必需，携带 token 与 protocolVersion，15 秒认证窗口）与 `methodAliases`（`agent/runTurn → agent.runTurn`）；方法目录按实际可调用面收敛为 153，TS SDK 与桌面契约类型同步重生成。
- **连接器安装状态与卸载按生效配置**：`connectors.list` 与 CLI 的安装状态改为「全局 + 受信工作区覆盖」判定；卸载同时清理全局项、受信工作区 `.haoyue/config.json` 与 `mcp/servers.json` 的同名覆盖，未受信工作区不读取也不改写。
- **连接器最低运行时版本生效**：`minRuntimeVersion` 由仅透出改为安装期 semver 拦截，低于声明版本直接拒绝并提示升级；运行时基准版本与桌面 `package.json` 由单测守护同步。
- **连接器目录扩至 12 个**：`connectors.list` 返回体新增 `ghCli` 快照（安装版本、登录账号、可用性、诊断原因），既有字段保持不变；扩展面板据此在 github-cli 卡片内展示状态与引导，无需额外请求。
- **`team.run` 改为异步受理**：不再同步等待整轮完成，立即返回 runId；进度与结果经事件通道推送，`team.cancel` 在排队 / 运行 / 收尾阶段均可取消并统一收敛为 cancelled。桌面端由等待结果改为订阅进度。
- **钩子等待语义可选**：「等待完成」为可选配置，超时只记入台账并告警，不阻断主流程；默认仍为 fire-and-forget。
- **事件裁剪分层**：普通事件仍保留最近 5000 条，审批决策记录单独保留最近 2000 条。
- **输入区固定贴底**：空会话不再把输入框脱离底栏悬浮居中并加宽到 820px，输入区始终作为主工作区网格第三行贴底，欢迎区留在消息列表内；消息列表成为唯一滚动容器并设置 `overscroll-behavior: contain`，滚到底不再带动父级；矮窗口（高度 ≤520px）下输入区限高 62vh、内部滚动并隐藏提示行，`#app` 使用 `100dvh` 跟随动态视口高度。布局调整不涉及接口与测试计数变化。
- **`config.save` 回执 `applied` 语义修正**：此前写入「非当前驻留工作区」时也会返回 `applied: true`（与实际内存状态相反）。现在仅在真正同步进当前引擎驻留工作区的内存时为 `true`；桌面端据此区分「已热生效」与「已写入配置文件，切换工作区后生效」，不再统一宣称已同步到内存。新增 `appliedReason`（`applied` / `other-workspace` / `untrusted`），把「写入了另一个工作区」与「写的就是当前工作区、但它尚未受信（内存中没有配置）」分开提示。

### 修复

- **工具权限面板被历史非法条目锁死**：此前磁盘 `disabledTools` 里有一条手工写入的非法模式，加载后整块清单报错并挡住保存。现在加载时把非法条目（非法模式 / 非字符串）单独列出并提供「一键清理」，合法条目照常编辑，其它字段保存不受影响；新输入的模式仍逐行校验、非法即拒绝落盘。
- **后台任务排队取消不收敛**：此前取消令牌在拿到并发槽后才创建，排队中的任务取消是空操作。现取消令牌在受理时创建，排队与运行中取消都以 cancelled 为终态，RPC 立即返回正确快照；只有真正拿到并发槽才归还信号量，避免等待被取消时误释放槽位；取消后即使回合返回成功，也不会把终态覆盖为 completed。
- **审批等待悬挂**：审批注册表与回合取消令牌绑定，回合取消 / 超时时正确收敛等待者，不再遗留悬挂请求或重复响应；定时任务复用同一注册表后，无客户端响应的审批按超时拒绝而非静默放行。
- **设置 → 编码开关点击无反馈**：开关行 `.coding-toggle-row` 缺少 `input:checked` 选中态 scoped 规则（全局样式仅覆盖 provider / model 开关行），点击后状态实际已切换并持久化，视觉上轨道不变色、滑块不动；按既有面板（McpPanel）模式补齐选中态底色、滑块位移与键盘焦点轮廓，`advanced.set` 仍逐键 patch + 失败回滚，行为不变。
- **KnowledgePdfImportTests 并行竞态（间歇失败）**：`PdfTextExtractor` 是进程级静态桥（HaoyueRuntime 装配时注册），`Pdf_WithoutBridge_FailsWithActionableMessage` 将其置空后调用时，并行测试恰好重新注册会导致断言读到「桥已注册」的文案而间歇失败（此前 Release 全量构建曾 1308/1309）。测试类归入既有非并行 `process-env` 集合，消除互踩。
- **离线连接器把出站工具误标只读**：`http_request` / `notify_send` 在 calendar / clipboard / email / http-api / notify / rss 六个连接器中被列为只读，只读或计划模式可触发外发请求；已移入 `mutatingTools`，并新增护栏测试禁止回退。
- **GitHub CLI 连接器路径迁移后失效**：内置 gh 服务端此前不在路径自愈范围内，`haoyue_gh_server.py` 随安装或升级移动后子进程立即退出；自愈逻辑覆盖两个内置服务端，并在全局配置条目上持久化新路径。
- **扩展初始化 / 启用失败残留半注册**：初始化或启用中途抛错时，已注册工具与提示词未被撤销，重试会出现重复注册；现在失败即回滚本次注册并释放扩展，保留工厂供重试。
- **新版 Edge 无头浏览器拿不到 DevTools 端点**：部分 Edge 版本不再向 stderr 打印 `DevTools listening on ...`，browser 工具固定等到 20 秒超时；新增 `DevToolsActivePort` 文件回读兜底，端点获取恢复到秒级。
- **README 示例不可执行**：CLI 示例参数与实际命令不一致，`ITool` 示例缺少必需成员；已按真实命令与接口重写，并由示例结构说明补齐。
- **Bash 沙箱用例按操作系统猜 shell**：Windows 装有 Git Bash 时运行时实际解析到 bash，用例却仍按 pwsh 语法发包，导致语法错误；改为按实际 shell 家族选择命令语法。
- **文档与生成物同步**：README / README_EN / CHANGELOG 的方法数与用例数、连接器说明、契约快照、桌面契约类型与 TS SDK 全部重算对齐（最终 150 方法 / 1429 runtime / 409 桌面）。

### 文档（2026-12-01）

- **README 中英双版**：桌面章节按豆包视觉层重写（视觉层与可回退性、欢迎页、输入卡、工作区面板），修掉 `task.get` 残留（已从契约删除）、桌面用例数 407 → 409、runtime 1406 → 1429；「工具与技能生态」补技能卸载、「工作区管理」补生成物保留策略与手动清理入口；文档清单新增本方案的链接。
- **新增实施方案文档**：[`haoyue_doc/桌面端豆包视觉层-2026-12-01.md`](haoyue_doc/桌面端豆包视觉层-2026-12-01.md)，记录令牌表、结构改动、推荐卡删除的产品取舍、响应式规则、验证记录与「覆盖而非重构」的代价；`haoyue_doc/README.md` 索引补行并更新日期。

## [1.3.33] - 2026-11-04

### 新增

- **任务监控**：右栏新增「任务监控」页签（固定模式）或独立悬浮窗（浮动模式），实时展示当前任务的进度回顾、执行活动、产出与来源；「设置 → 任务监控」分区控制展示形式与四个内容区块（进度与上下文 / 执行活动 / 结果与来源 / 辅助入口）的开关，偏好经 `advanced.get/set` 的 taskMonitor 节持久化；聚合层单测 13 例
- **事件钩子（Hooks）**：「设置 → 钩子」分区可查看已配置钩子、配置问题逐条诊断与最近执行状态，并支持添加 / 编辑 / 启用 / 立即测试 / 删除。钩子按触发事件（回合完成 `task.completed`、定时任务完成 `schedule.completed`）自动执行 Webhook（POST JSON、可选 Bearer 密钥）或本地命令（30 秒超时、参数化启动不拼 shell）；触发为 fire-and-forget，绝不拖慢 agent 与调度主流程；密钥只回「已配置」标记、不回传明文。设置页显式提示「使用前请确认自动执行的操作及其文件、网络访问安全」。新增 RPC `hooks.list/save/delete/test`，配置持久化于 config.json 的 Hooks 节
- **契约与测试计数**：RPC 方法 134 → 138、runtime 测试 1300 → 1309（新增 HookRunnerTests 9 例：配置诊断六类 + 状态复位）、巨类预算 `DaemonAdminApi` 4200 → 4400（新增 Hooks partial，聚合实测 4318）

## [1.3.32] - 2026-11-04

### 新增

- **doc_toolkit 表格块支持**：解析器把 Markdown 管道表格统一建模为 `TableBlock`（合并表头解析、单元格归属），docx / xlsx / pptx / markdown 渲染器对应输出真实表格——docx 用原生 Word 表格、xlsx 用行列写入、pptx 用图形表格、markdown 原样保真，不再退化为等宽文本。`doc_render` 文档创作链同步收益，含单元格对齐 / 边框 / 表头样式映射。
- **豆包式多模态能力**：新增 `image_edit`（图片编辑，与文生图共用 OpenAI 兼容 `images/generations` 端点，多传参考图——本地图转 `data:image/<fmt>;base64,<...>` data URI 或 HTTP(S) 图床 URL，交互式编辑支持 `<bbox>` / `<point>`，风格迁移 / 元素替换 / 局部修改 / 消除 / 延伸构图；未配置图像模型时工具自动隐藏）、`video_generate`（视频生成，seedance 同源异步任务：`POST {baseUrl}/contents/generations/tasks` 建任务 → 轮询 `GET .../tasks/{id}` → 下载 MP4 落 `.haoyue/outputs/videos/`，超时返回任务 ID 交 `video_status` 续查；`videoGen.model` 未配置时隐藏）、`speech_to_text` / `text_to_speech`（语音转写与合成，火山 openspeech 同源：ASR 录音文件极速版 `volc.bigasr.auc_turbo`、大模型语音合成 seed-tts-2.0，`speech.apiKey` 支持 `secret:` 加密引用，未配置时两个语音工具自动隐藏；TTS 流式多 JSON 响应逐块解码拼接）。全部复用现有 OpenAI 兼容 provider 配置体系与「产物落盘 + 视觉核验回灌」链路。
- **语音与媒体 RPC**：`speech.transcribe`（audioPath / audioUrl / audioData base64 三通道 → 文本）与 `speech.synthesize`（text / speaker → 落盘音频文件），契约方法 132 → 134，TS SDK 与桌面端契约类型同步重生成。
- **桌面端语音与媒体播放**：输入框工具条新增录音按钮（MediaRecorder 录音 → 16kHz 单声道 PCM WAV → daemon 转写，文本追加进输入框）；助手消息操作区新增朗读按钮（`speech.synthesize` → 主进程读媒体 → 就地播放）；消息内容中的视频 / 音频产物（`.mp4/.webm/.mov/.m4v/.mp3/.wav/.ogg/.opus/.m4a/.flac` 绝对路径）自动渲染为内联播放器（上限 4 个，经新增 IPC `app:read-media-base64` 读入，扩展名白名单 + 体积上限 audio≤30MB / video≤150MB）。
- **设置面板**：「设置 → 模型与提供商 → 外部能力」新增「视频生成」（模型引用 / 画幅 / 时长）与「语音服务」（API Key / 音色）两组配置，读写走既有配置文档加载与 diffPatch 保存。

### 桌面

- **对话框改豆包风格**：输入框从 940px 横贯收窄为 720px 居中胶囊（26px 大圆角、细边框、双层柔和阴影），发送钮加大为 37px 圆形主题色并带光晕（hover 加深）；空会话（无任务或任务无消息且运行时在线）时输入框脱离底部悬浮垂直居中并加宽至 820px，欢迎区上移让位，有消息 / 加载中 / 加载失败 / 离线自动回落底部固定布局。语音 / 附件 / 优化 / Agent 模式 / 模型 / 推理深度 / 联网 / 停止 / 发送全部功能按钮保留原位与交互。
- **右栏工作区面板改豆包风格**：面板头部 46 → 52px、左上 14px 圆角（呼应 workspace-main 圆角语言），页签从下划线式 IDE 页签改为 32px 胶囊式（hover 为 surface-hover 胶囊、激活态为 accent-soft 软色底 + accent 文字）；刷新 / 终端 / 关闭 / 拖拽调宽（300–720px，缩至 300px 自动关闭）与工具运行中徽标全部保留，五个内容组件（更改 / 提交记录 / 工具活动 / 浏览 / 后台任务）零改动。
- **会话列表豆包式对话摘要**：侧栏会话项标题下方新增摘要行——取首条用户消息正文（压缩空白、单行截断 46 字，title 悬浮显示全文），无用户消息自动隐藏；标题 + 项目标签 + 运行中 spinner 归入标题行，按项目 / 按时间 / 项目分组三处视图同步生效。
- **修复厂商前缀模型 ID 导致活动模型解析失败**：OpenAI 兼容网关常返回 `deepseek/deepseek-flash` 这类带斜杠的模型 ID，活动模型此前会被误拆成「提供商 deepseek + 模型 deepseek-flash」，解析失败后静默回退到全部模型（典型表现是调用落到本地 GGUF 并报文件不存在）。现在先按当前提供商拼接解析，再退回原值以兼容已存的全限定引用。
- **新增提供商支持 cURL / Python 导入**：「新增模型提供商」顶部新增可折叠导入区，粘贴 cURL、Python（OpenAI SDK / requests）或 JSON 调用片段后一键解析 API 地址、Bearer / api_key 与模型 ID，并自动回填表单；识别到预设厂商域名时同步切换接口协议。导入只在本地解析、不上传代码，粘贴内容回填后立即清空；API Key 仍走原有加密引用保存。
- **新增模型提供商支持国内云厂商预设**：「接口协议」下拉新增阿里云百炼、火山方舟、腾讯云混元、百度千帆、智谱 GLM 与 DeepSeek。选中后自动预填 OpenAI 兼容 Base URL，并按厂商给出模型 ID 与 API Key 示例；手动填过的地址不会被覆盖。运行时把这些厂商 kind 统一映射到 OpenAI 兼容客户端，健康检查、模型列表拉取与失败转移行为与普通 OpenAI 提供商一致；`provider.upsert` 校验并保留厂商 kind。
- **子智能体配置（Qoder 式 Markdown）**：「设置 → 智能体」新增子智能体列表与编辑器，兼容 `~/.haoyue/agents/*.md`（用户级）与 `<项目>/.haoyue/agents/*.md`（项目级）。frontmatter 声明名称、描述、模型与工具白名单，正文即工作指令；项目级覆盖用户级、同名覆盖内置预设，保存后下一次委派立即生效。委派工具按当前工作区动态列出可用子智能体，指定模型只作用于该子智能体（留空继承活动模型）。新增 RPC `agent.subagents.list/save/delete`。
- **设置新增「专家」分区**：原「智能体」页底部的专家参数整体移到独立的「专家」分区——回合步数、思考与工具输出预算、Bash 与计划任务超时、自动修复与续写次数、委派配额、事实注入、会话保留、记忆固化、人格、主系统提示词、额外可读目录与计划任务结果回调；原「高级设置 → 专家参数（直接编辑配置文档）」的 JSON 编辑器也并入「专家」，「高级设置」只保留网络与桌面权限及出厂重置。「智能体」只保留模型选择与行为边界，计划任务页的回调提示同步指向新位置。
- **回合预算与压缩保留比例移入「推理加速」**：单回合 token / 费用 / 时长上限与「压缩时保留的最近对话比例」从「智能体」迁到「推理加速」，与本地模型加载参数、驻留与显存治理同页管理；读写仍走 `agent.config.get/set`，现有配置无需迁移。

### 优化

- **本地模型无思考模式强制收束思考段**：R1 蒸馏等本地模型在未开启思考时仍会自发输出思考链（模板含 `</think>` 分隔符、训练使然，提示词无法抑制），此前会把整个输出窗口耗在不可见的思考上——CPU 实测 256 token 思考吃满预算、回答为空、总时长 50s+（真实回合 MaxTokens 更大时思考以分钟计）。现给无思考模式的思考段加字符上限（约 512 字符 ≈ 256 token，8B CPU 约 40–60s），耗尽即注入收束标记强制进入作答，回答不再为空、总时长有界；有思考模式仍按推理等级档位预算，不受影响。Stateless / KV 复用 / 多模态三条生成路径统一生效。
- **本地模型上下文注入预算减半**：本地模型（CPU/低算力）的记忆与 AGENTS.md 注入预算从 10000 token 降为 5000，优先保住核心指令，缩短大提示 prefill 与首 token 时间。
- **Windows 发布启用 CUDA12 本地推理后端**：Windows 打包自动以 `-p:LlamaBackend=Cuda12` 发布，NVIDIA 机器上 GGUF 权重卸载到显存（3070Ti 实测 DeepSeek-R1-0528-Qwen3-8B-Q4_K_M 解码约 39 tok/s，对比 CPU 约 5.4 tok/s，提速约 7 倍；一次简单问答从约 51s 降到约 11s）。无 GPU 的机器不受影响（运行时按可用后端加载）。
- **模型切换上下文连通性**：会话中随时切换模型（本地 ↔ 云端、不同提供商），历史消息完整延续——助手消息带来源模型标识（`ModelRef`）、思考段独立存储不污染正文，新模型按自身窗口自动适配；本地各模型独立 KV 缓存互不串扰，故障转移复用同一历史。该行为经真实模型往返实测（本地 → 云端 → 本地）并固化 Agent 层回归测试 2 例。

### 修复

- **本地模型加载期「停止键无反应」**：`LLamaWeights.LoadFromFile` 是同步读盘 + tensor 解析，此前 `Task.Run(..., ct)` 的取消令牌只在任务调度前生效——权重（4GB+，CPU 上可达数十秒）一旦开始加载，按停止键只能干等到加载完成，表现为「点了完全没反应」。现改为不受回合取消约束的后台加载 + `WaitAsync(ct)`：取消立即返回（探针实测冷加载期 5ms、生成中 138ms/1ms），后台加载完成后原子挂回缓存槽（`TryPutSlot` 防并发覆盖），下次请求直接复用已完成的加载，不泄漏权重也不重载。
- **doctor 对方舟 403 误报**：HealthChecker 原用手写的 `max_tokens=1 + stream=false` payload 探测方舟，与 reasoning 模型的参数要求不兼容，绕过真实客户端请求构造导致 doctor 显示 offline · auth failed (HTTP 403)，而真实调用链（provider test / agent 回合）正常。现改为注入 `ILlmClientFactory` 走与 provider test 相同的 `LlmRequest + client.StreamAsync` 管线，doctor 与真实调用链结果一致，透出方舟真实业务错误（如账户欠费）。
- **可用提供商误报 offline（探测目标与真实使用不一致）**：HealthChecker 此前固定用提供商的第一个模型探测——tokenhub 首模型 `deepseek/deepseek-flash` 免费额度耗尽返回 402，而配置的活动模型（`deepseek-v4-flash-202605`）调用正常，doctor 面板误导。现按配置的 provider / model 精确定位活动模型（支持 `/model` 后缀匹配），找不到再回退首模型与通用 ID，doctor 与真实调用链一致。
- **Windows 无真实 bash 时的执行缺陷**：本机只有 WSL bridge bash（`System32\bash.exe`）时，bash / terminal 工具选中它，命令经 Windows→WSL 参数转换后 `$` 变量展开为空、stdout 管道整体丢失，带变量的命令静默出错（命令截断 / 超时 / 终端 cwd 注记三个沙箱类测试同源失败）。现跳过 System32 与 WindowsApps 的 WSL bridge 别名、只接受真实 bash，否则回退 pwsh；pwsh 路径改 `-EncodedCommand`（UTF-16LE Base64 原文执行）绕开命令行引号解析，terminal 的 PowerShell 会话同路径。
- **Windows Job Object 分配竞态加固**：把进程 Assign 进沙箱围栏在并发负载下偶发瞬时失败，且原实现错误码恒为 0（P/Invoke 返回后 LastWin32Error 被后续 managed 调用重置，属诊断失真）。现 Assign 失败短重试（150ms×2）吸收进程启动过渡窗口，并透出真实 Win32 错误码；computer_exec 与 bash 沙箱共用该加固。

## [1.3.31] - 2026-11-02

### 新增

- **局域网连接**：桌面端「设置 → 局域网连接」可在「本机 Runtime」与同网段另一台电脑的 Runtime 之间切换。被连接方开启局域网监听（默认关闭，端口 47615，可改绑定地址），连接方填写地址、端口与令牌即可接入，支持测试连接与令牌查看/复制。局域网握手使用一次性 nonce + HMAC-SHA256 证明，令牌不上线、跨连接不可重放；并发上限 16，认证失败延迟断开。监听为明文 TCP（仅令牌不上线），仅建议用于可信局域网。新增 RPC `daemon.lan.get` / `daemon.lan.set`（热生效，无需重启），桌面连接偏好持久化于 `<userData>/connection.json`（POSIX 0600）；切换目标后会清空旧 Runtime 的会话列表并按新目标重新加载。

### 安全

- **技能说明书的链接与图片地址过滤**：Markdown 渲染前先校验链接/图片目标，`javascript:`、`data:` 等非白名单协议统一置为 `#`（可见文字保留）；技能主页在发布时要求完整的 http(s) 地址，渲染时不合格值降级为纯文本，第三方技能包无法借说明书注入脚本。
- **初始化与注册入口收紧**：首次初始化只接受部署方生成的 setup token（或本机回环 + 未初始化状态），注册开关默认关闭，外部无法抢占首个管理员账号。
- **会话与角色撤销即时生效**：Cookie 每次请求按数据库复核用户与角色，降权、改名校验即时反映；Blazor 管理页的高权限操作执行前再查一次数据库，长连接电路不会沿用旧角色。
- **密钥与配置原子落盘**：凭据库、daemon 令牌、workspace / 全局配置文件改为「同目录临时文件 + 落盘 + 原子替换」（POSIX 0600），写入中断不再留下截断文件；损坏的凭据库自动隔离为 `*.corrupt-*.bak` 而不是覆写。
- **桌面端 IPC 校验发送方与路径**：所有 `ipcMain.handle` 通道只接受主窗口顶层 frame，`<webview>` guest 与 iframe 一律拒绝；渲染层传入的路径必须是绝对路径，相对路径不再按主进程 cwd 解析。
- **CLI 密钥默认不走命令行**：`provider add/edit` 新增 `--api-key-stdin`，`connectors install --set KEY=-` 从标准输入读值；仍用 `--api-key` / `KEY=value` 时明确提示密钥会留在 shell 历史与进程列表里。
- **工作区信任门禁**：未受信工作区的 `.haoyue/config.json` 与 `mcp/servers.json` 不再参与加载，克隆来的仓库无法靠「打开一次」取得 MCP stdio / verify 的自动执行权。信任清单存于 `~/.haoyue/trusted-workspaces.json`，经 `workspace.trust` / `workspace.untrust` 显式放行或收回；清单损坏按「无受信工作区」处理（fail closed）。桌面端在未受信工作区顶部提示并可一键放行。
- **路径围栏按真实路径判定**：`PathGuard` 对符号链接 / Windows junction 逐段解析后再做边界与凭证判定；链接链无法解析时按越界拒绝，而不是信任逻辑拼写。
- **Unix socket 权限收紧**：POSIX 上 `~/.haoyue` 与 socket 目录设为 `0700`、socket 文件设为 `0600`，同机其他用户无法连接 daemon。
- **发布产物签名入口**：Windows 安装包与便携版支持 Authenticode 签名（`WINDOWS_CSC_LINK` / `WINDOWS_CSC_KEY_PASSWORD`）；未配置时保持未签名并在文档中如实标注。
- **内置浏览器权限收口与空白名单收紧**：桌面端 webview 的空白名单不再「全部放行」——默认只允许 localhost（127.x / ::1），外网站点必须显式加入「允许的网站」；guest 会话权限只保留全屏与剪贴板写入，摄像头、麦克风、屏幕共享、定位、通知、USB / 串口 / HID 一律拒绝。`web_fetch` 的空白名单语义保持不变（视为未启用白名单）。

### 修复

- **daemon 日志落盘前脱敏**：按整行拼接后再抹密钥（stdout 分块切断的 `Authorization` / `api_key` 也能识别），日志文件本身不再含明文凭据；诊断包与 UI 出口仍保留二次脱敏。
- **断线不再挂起审批**：Runtime 断开时清空各任务的待审批状态与模型预加载，审批回传失败会提示「审批已失效」，不再出现点了没反应的弹窗；电脑操作浮层的「停止」只取消发起它的那个会话。
- **知识库网页抓取流式限流**：响应体按块读取，超过上限立即中止（含无 Content-Length 的无限流），不再把整页读进内存。
- **MEMORY.md 并发写保护**：读-改-写加进程内闸门与跨进程文件锁，多个会话同时记忆不再互相覆盖。
- **撤销账本条数上限**：最多保留 64 个回合账本（淘汰最旧），恢复文件走原子写，长时间运行内存不再单调增长。
- **交互式 CLI 退出不再丢回合**：`haoyue chat` 在回合进行中退出会先取消并等待收尾，退出码取最后一轮结果；ANSI 剥离覆盖 CSI / OSC / 字符集序列，截断不再吞掉后续文字。
- **公式与金额不再误判**：行内代码与 `~~~` 围栏里的 `$` 不参与公式渲染，`$5 到 $10` 这类金额保持原文；prompt 里的 `datetime` 固定为 invariant 格式，不再随宿主语言变化。
- **会话图片与草稿有上限**：历史图片缓存最多 48 张并按最久未用淘汰；草稿只把文字与文件写入 localStorage（base64 图片留在内存），删除任务时同步清理草稿；流式渲染的定稿块缓存上限 256 条。
- **状态根重定向后工作区识别正确**：`HAOYUE_HOME` 指向别处时，`~/.haoyue` 仍按用户级状态处理，用户主目录不会被误认成项目根。
- **慢消费者不再丢流式内容**：订阅队列饱和时，文本 / 思考增量就地合并、其余事件按序补齐，回答不会在半句处被截断；待发表仍有 256 条上界，内存不会无限增长。
- **桌面 IPC 错误可判定**：`daemon:request` 返回结构化信封，`code` / `method` 不再被 Electron 压成字符串，渲染层可按错误码分支。
- **TS SDK 握手按真实终态收包**：握手等待 `result` 而非不存在的 `ready`，并补充真实 daemon 集成测试。
- **webserver 迁移可重放**：改用 EF Core 迁移替代 `EnsureCreated`，并新增 API 集成测试。
- **PDF 导入桥参数不再被引号拆开**：doc_toolkit 提取改用 `ArgumentList` 逐项传参，路径含空格 / 引号时不会拼成另一条命令行；超过 10 分钟的超时改为终止整棵 python 进程并明确报错，不再留下占 CPU 的提取进程。
- **daemon 请求行有硬上限**：握手与常规请求统一经 `BoundedLineReader` 读取，超长行在读取阶段即被截停（上限覆盖 40MB 图像的 base64 体积），不再把整行读进内存。
- **同步阻塞点异步化**：知识库 URL 抓取、Linux 浏览器主页修复、`HaoyueRuntime.Dispose()` 不再 `sync-over-async` 阻塞线程池，避免宿主带同步上下文时死锁。

### 工程护栏

- **测试状态根隔离**：测试进程启动时把 `HAOYUE_HOME` 指向临时目录，跑测试不再往开发者的 `~/.haoyue` 写用量日志、会话与凭据；README 用例数快照同步（runtime 1262 / CLI 27 / desktop 357）。
- **覆盖率门槛真正生效**：改用 `coverlet.msbuild`（行 ≥70% / 分支 ≥55%），未达标时 `dotnet test` 直接失败；删除不会执行阈值的 `coverage.runsettings`，避免双源。
- **供应链扫描阻断**：NuGet 漏洞报告经包装脚本转为非零退出；`pnpm audit` 对生产依赖 high 级别阻断。
- **CI 跨平台**：新增 Linux 作业，覆盖 Unix socket、符号链接解析、Python 连接器与 TS SDK 集成测试。
- **契约修正**：`config.save.fields`、`connectors.install.values` 建模为任意 JSON 对象，`mcp env` 改为字符串映射；新增 `workspace.trust` / `workspace.untrust` 与工作区信任字段（129 个 RPC 方法）。
- **零告警构建**：runtime 开启 `TreatWarningsAsErrors` 与 AOT / 裁剪分析器，JSON 序列化统一走源生成上下文。
- **巨型类拆分**：`DaemonAdminApi` 拆出 Files / Knowledge / Models，`DaemonServer` 拆出事件转发与用量累计；行数预算护栏继续生效。
- **测试并行污染修复**：修改进程环境变量的测试统一进入非并行集合，知识库同义词相关测试串行化。
- **依赖升级**：Electron 43 → 45；Markdig 统一为 1.3.2（CLI 与 webserver 共用同一版本）；桌面端按审计结论收紧 `markdown-it`（14.3.3）与 `dompurify` / `undici` 下限，`pnpm audit --prod` 高危归零。
- **平台无关的失败路径测试**：不可写日志位置改用「父路径是普通文件」，不再依赖 Windows 保留设备名或非管理员账户语义。
- **文档事实对齐**：README / 文档索引 / SDK 说明中的用例数、RPC 方法数由源码现场推导，护栏测试强制。
- **测试工程同样零告警**：`haoyue_tests` 开启 `TreatWarningsAsErrors`，xUnit 分析器与可空性告警全部清零；异步测试改用 `ReadAsync` / `WaitAsync`，不再同步阻塞。
- **前端 lint 与组件预算**：桌面端接入 ESLint 9（TS + Vue）与 Prettier，`pnpm lint` 进入 CI；新增 `guard:components` 行数预算脚本，`App.vue` 与设置对话框拆分后纳入护栏。
- **webserver 安全头与静态资源清单**：响应统一附带 CSP、`X-Content-Type-Options`、`X-Frame-Options: DENY`、Referrer-Policy 与 Permissions-Policy，API 与 HTML 页面均有集成测试；`wwwroot/lib` 的前端库新增 `manifest.json`，VendoredLibTests 校验哈希、版本下限与引用覆盖。
- **覆盖率按模块可见**：在 runtime 70/55 总门槛之外，新增 CLI（15/15）与 webserver（45/15）独立门槛，低位模块不再靠总阈值掩盖。
- **CI 动作升级**：工作流统一升级到 actions/checkout@v7、setup-dotnet@v6、upload-artifact@v7 等当前主版本，Ubuntu 运行器固定为 `ubuntu-24.04`，避免隐式漂移。
- **回合主循环拆分**：`RunTurnAsync` 的回合状态与工具结果处理抽到 `Agent.Turn.cs`，主循环只保留编排；行为不变，巨型方法不再继续膨胀。

### 桌面

- **设置控件统一为下拉与拨杆**：常规页的外观、回复语言、发送快捷键，规则与记忆页的记忆管理方式，进化页的反思间隔，MCP 添加/编辑页的连接方式与身份验证方式改为下拉选择；工具执行策略、内置高危命令守卫、风险分级闸门、Bash 沙箱改为开关拨杆，控件风格与其余设置项一致。
- **输入框工具条精简**：模型触发器只显示去掉 provider 前缀与量化后缀的短名，思考深度触发器只保留图标与档位（低 / 中 / 高 / 最大 / 极高 / 超级）；完整模型 id、档位全称与说明移到菜单和悬浮提示，窄窗口下不再挤成省略号。
- **界面重构为 IDE 工作台风格**：标题栏、侧栏与主区域改为扁平细边与紧凑行高；对话改成 Agent 转录样式——消息顶部标注角色与模型、用户输入左对齐为指令块、思考与工具日志使用等宽字体；新增底部状态栏，常驻显示 Runtime 连接与地址、当前模型、运行阶段与运行中任务数，离线时可点击重连；右栏改为编辑器式页签，设置页采用 IDE 导航与紧凑表单。
- 未受信工作区显示信任提示与放行入口；项目属性中的工作区配置写入同样以受信为前提。
- macOS 桌面端不再声明为发布目标（CLI 仍提供 macOS 自包含二进制），避免产出缺少自管 runtime 的残缺包。
- **新版本提示**：打包版启动时静默检查 GitHub Releases 最新正式版，有新版本才弹原生对话框并提供「前往下载」；「关于」窗口新增「检查更新」按钮，可显示「已是最新 / 发现新版本 / 暂时无法检查」（离线、限流、超时均静默降级，不阻塞启动）。检查只读取版本信息，不下载、不执行远端代码。
