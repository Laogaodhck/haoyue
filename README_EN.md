<p align="center">
  <img src="haoyue_website/public/logo.png" alt="Haoyue Logo" width="64">
</p>

<h1 align="center">Haoyue</h1>

<div align="center">

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![.NET](https://img.shields.io/badge/.NET-10.0-purple.svg)](https://dotnet.microsoft.com/)
[![npm version](https://img.shields.io/npm/v/haoyue-cli.svg)](https://www.npmjs.com/package/haoyue-cli)
[![CI](https://github.com/Laogaodhck/haoyue/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Laogaodhck/haoyue/actions/workflows/ci.yml)
[![Release](https://github.com/Laogaodhck/haoyue/actions/workflows/release.yml/badge.svg)](https://github.com/Laogaodhck/haoyue/actions/workflows/release.yml)
[![CodeQL](https://github.com/Laogaodhck/haoyue/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/Laogaodhck/haoyue/actions/workflows/codeql.yml)
[![GitHub Stars](https://img.shields.io/github/stars/Laogaodhck/haoyue.svg)](https://github.com/Laogaodhck/haoyue/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/Laogaodhck/haoyue.svg)](https://github.com/Laogaodhck/haoyue/network/members)
[![GitHub Issues](https://img.shields.io/github/issues/Laogaodhck/haoyue.svg)](https://github.com/Laogaodhck/haoyue/issues)

**A self-reflecting, local-first AI Agent platform**

Haoyue is a high-performance AI agent built on .NET 10, centered on an event-sourced runtime with terminal CLI and desktop app frontends. Beyond full agent capabilities (multi-provider LLMs, tool execution, skills, MCP, knowledge base), Haoyue ships an uncommon **meta-cognitive layer**: it aggregates failure signals automatically, drives reflection turns that produce skill drafts, and activates them through human approval — the agent keeps getting better as you use it.

[Quick Start](#-quick-start) •
[Features](#-features) •
[Architecture](#️-architecture) •
[Evolution Engine](#-evolution-engine) •
[Changelog](CHANGELOG.md) •
[中文](README.md)

</div>

---

## ✨ Features

### 🏗️ Runtime First Architecture

- **Clean Architecture**: `haoyue_runtime` is the core; CLI and desktop are two of its frontends, with strict separation of concerns
- **Resident Daemon**: the daemon exposes JSON-RPC over Named Pipe / Unix Socket; the desktop app and CLI share the same runtime, HTTP connection pool, circuit breaker, and file-lock coordinator
- **Broadcasts & Observability**: 14 streaming events (including `warning` and `approval_request`), 6 terminal events, and 9 broadcast events (`task.updated`, `mcp.updated`, `schedule.updated` / `schedule.upcoming`, `evolution.reflected`, `memory.consolidated`, `turn.interrupted`, `model.load.progress`, `team.run.updated`). A broadcast writes its own copy of `details` to every connection, so a client that cannot be written to costs one log line instead of ending the event pump. The desktop app persists everything the managed Runtime prints, plus its exit code, to `<userData>/logs/daemon.log` — read that file first when a turn seems to produce no reply; the full diagnosis is in [the no-output diagnosis report](haoyue_doc/本地模型回合无输出诊断与修复-2026-10-14.md) (in Chinese). A slow consumer no longer loses streamed content: when a subscription queue saturates, text/thinking deltas are coalesced in place and other events are delivered in order, with memory still bounded
- **Honest, Classifiable Turn Results**: a mid-stream interruption (no more candidates after the first token), a refusal, or consecutive empty returns never report "task complete" again — messages carry `finishReason`, so a half-finished answer is distinguishable from a complete one in history. Policy rejections and internal warnings (e.g. context-compaction failures) enter the contract as warning events and reach the desktop, so "why was this blocked" is visible to the user
- **Per-Turn Budget Gates**: every interactive turn carries a wall-clock and token budget (the wall clock maps from the ReasoningLevel); exceeding either folds the turn closed, and usage records carry a real cost estimate
- **Smarter Thinking Process**: adaptive reasoning depth — multi-step tasks starting at Low are raised to at least Medium, and consecutive identical tool failures, a strategy pivot, a no-progress self-check or a build-repair turn automatically raise the level (at most two steps, capped at `max`; extended `xhigh/ultra` stays opt-in and `none` is never overridden). Failure, pivot and plan-drift notices now ask for structured reflection (symptom & root cause → evidence & hypothesis → alternatives → smallest verification). Short imperative multi-step requests also trigger the planning hint with verifiable completion criteria. The desktop thinking row live-reports elapsed time, character count and a preview of the latest thought, and auto-follows the stream while expanded
- **Zero-Traffic Tool-Calling Probe**: when a provider does not declare `toolCalling`, when the local client ignores tools, or when a real request is rejected with a tools-related error, the turn stops injecting the full tool schema (saving tokens and avoiding empty local-model chatter); the rejection is cached so later turns skip the injection outright
- **Proactive Context Compaction**: compaction fires as soon as projected tokens approach the window watermark (85%), instead of throwing when the limit is already exceeded
- **Secure Access**: a random handshake token is generated at startup (`~/.haoyue/daemon.token`, readable only by the current user); clients must present the token as their first message or the connection is rejected immediately
- **Optional LAN Access**: the local runtime can expose a LAN listener from "Settings → LAN connection" (off by default, port 47615) so another desktop on the same network can use this machine. The handshake uses a one-time nonce plus an HMAC-SHA256 challenge-response, so the token never travels the wire and cannot be replayed across connections. Concurrency is capped at 16 and failed attempts are delayed before disconnect; `daemon.lan.get` / `daemon.lan.set` apply live, so address or port changes need no restart. Traffic itself is still plaintext TCP (only the token is never sent), so use it on trusted LANs only. In remote mode workspace selection, attachments and project terminals still act on the local machine while sessions and tools run on the remote one
- **Event Sourcing**: key events (turns, tool calls, usage, diagnostics, evolution signals) are persisted to a SQLite event log (last 5,000 entries); `events.recent` replays them — nothing is lost across restarts
- **Four-Layer Extensions**: Tools, Skills, Prompts, and MCP (Model Context Protocol)

### 🤖 Multi-Provider & Models

- **OpenAI-compatible / Anthropic / Chinese cloud vendors**: OpenAI, Anthropic, and one-click presets for Alibaba Cloud Bailian, Volcengine Ark, Tencent Hunyuan, Baidu Qianfan, Zhipu GLM, and DeepSeek
- **cURL / Python import**: paste a call snippet when adding a provider and the desktop extracts the API base URL, bearer key, and model IDs (OpenAI, requests, and Anthropic styles); the result still uses encrypted credentials and the OpenAI-compatible pipeline
- **Local Models**: Ollama, LM Studio, or GGUF models running in-process directly (no server required), with GPU layer offload, MoE-expert weights pinned to CPU, KV cache quantization, Flash Attention, and cross-request KV prefix reuse; load failures retry automatically (falling back to CPU when GPU offload fails), and every successful load runs a small-context inference self-check — corrupted weights or an unallocatable context surface at load time rather than mid-conversation; the CUDA 12 backend delivers a measured **11× decoding speedup** (7.6 → 84.9 tok/s); multi-model LRU residency (default 2 models, so embedding/chat alternation reloads nothing — a measured **6.4~6.9×** speedup), background prewarm at daemon startup, live load-progress broadcasts (phase + ETA), a header/mmproj metadata cache that invalidates when the file changes, automatic idle-weight reclamation (default 20 minutes), and fallback models with early GGUF version / ABI compatibility diagnostics — see the [local model loading optimization report](haoyue_doc/本地模型加载优化报告-2026-10-14.md) (in Chinese); **Windows Electron installers / portable builds ship with the CUDA 12 backend by default** (`build.py` publishes with `-p:LlamaBackend=Cuda12`, auto-falling back to CPU when no GPU is present); the slim Rust/Tauri installer ships the CPU backend only (installer around 36 MiB) and downloads the CUDA 12 acceleration extension on demand from "About" (falling back to mirrors when GitHub is unreachable, switching away from a slow source, resuming interrupted or cancelled downloads from the saved `.part` file, still verified against the official SHA-256), or imports a locally downloaded extension zip offline, and can be removed there to restore CPU; taking effect after restart; with an 8B R1-distilled model measured at ≈39 tok/s on GPU vs ≈5.4 on CPU (a simple Q&A drops from ≈51s to ≈11s); no-think mode force-closes an R1-distilled model's spontaneous chain-of-thought (thinking-char cap + forced `</think>`), so the reply is never starved by invisible thinking
- **Local Multimodal Vision**: companion mmproj weights are auto-discovered so local models can directly "see" images in conversations and tool screenshots — image-bearing requests automatically fall back to a CPU context to dodge an upstream CUDA slow path, while text-only turns stay at full GPU speed
- **Smart Routing**: fast, balanced, quality, budget, and offline strategies; automatic retry with exponential backoff and circuit-breaker failover
- **Model-Switch Context Continuity**: switching models mid-conversation (local ↔ cloud, across providers) keeps the full history — assistant messages carry their source model ref, thinking is stored in its own field so it never pollutes the text handed to the next model, and the new model adapts to its own window; each local model keeps its own KV cache (no cross-talk), and failover reuses the same history (locked down by agent-level regression tests)
- **Usage Analytics**: token counts, cost, and model distribution with desktop charts

### 🛠️ Tool & Skill Ecosystem

- **Built-in Tools**: file read/write/edit (precise diff application), grep/glob, bash, web search & fetch, task planning, screen capture
- **Document Authoring Chain**: the `doc_render` tool turns Markdown into docx / xlsx / pptx artifacts (full heading/list/quote style mapping, pipe tables becoming real spreadsheet rows and columns, an H1 starting a new slide), reusing the bundled doc_toolkit (pure Python, offline); artifacts land in `.haoyue/outputs/documents/` and the tool hides itself when no Python runtime is available. Matching official skills: Word report writing, Excel data-table generation, PPT deck generation
- **MCP**: stdio and SSE transports with automatic discovery of tools/prompts/resources; prompt injection is capped at 24 per server and 48 total, with the truncation reason visible in MCP status. **On-demand MCP tool discovery**: once more than eight remote tools are registered, only `mcp_tool_search` plus tools activated during the current turn are injected; the model searches by keyword, receives summaries and full parameter schemas, and calls the tools directly in later steps, keeping the tool-schema prompt prefix compact (small catalogs of eight or fewer stay fully exposed)
- **Connector Ecosystem**: a connector package spec (`connectors/schema/connector.schema.json`) plus the first 12 official connectors — browser (Playwright), Git, GitHub, GitHub CLI (gh), email (IMAP/SMTP), calendar ICS, RSS, clipboard, Notion, SQLite, a generic HTTP-API tool, and system notifications; the dependency-free ones are served by single-file local MCP servers shipped alongside (pure Python standard library, zero external dependencies) and their secret fields are encrypted at rest. `haoyue connectors list / install / uninstall` takes you from "discovered" to "usable" in two steps — spec in [connectors/README.md](connectors/README.md). Installed connectors keep working after the package moves: when a bundled local server path goes stale, the connection re-resolves and persists it before connecting (self-healing), with no manual reinstall needed. The GitHub CLI connector reuses the locally logged-in `gh` and exposes 11 whitelisted tools — 8 read-only (`gh_auth_status` / `gh_repo_view` / `gh_repo_list` / `gh_issue_list` / `gh_issue_view` / `gh_pr_list` / `gh_pr_view` / `gh_pr_checks`) and 3 explicit writes (`gh_issue_create` / `gh_issue_comment` / `gh_pr_create`); parameters are validated by regex / enum / length limits, `-`-prefixed option injection is rejected, everything is passed to a subprocess as an argument list without a shell, there is no arbitrary `gh api` passthrough, and gh's own credentials are reused without reading, storing, or emitting tokens (all output is redacted and truncated). Tools still follow the existing permission ladder: global hard deny > workspace `disabledTools` > workspace `allowedTools` > role presets > team-member lists > per-invocation lists, narrowing at each layer with deny taking priority; a tool outside the fence returns "this tool is unavailable" and is recorded in the hook ledger. The github-cli card under Settings → Extensions shows the local gh version, signed-in account, and availability, and offers an install link, a `gh auth login` copy action, and official login docs when installation or sign-in is missing.
- **Skill System**: directory-based skills (`skill.yaml` + `prompt.txt`); manifest v2 supports trigger keywords, tool whitelists, and parameter collection; skills hot-reload on change, no restart needed; **30 official skills** ship with the catalog (deep research, weekly report, data cleaning, screenshot-OCR-to-knowledge-base, dependency audit, competitor scan, the document trio, etc.) and install in one click from the desktop skill marketplace; global skills can be uninstalled in two steps from Settings → Extensions → Installed (`skill.delete` only accepts direct children of the global skill directory — workspace skills are project files and expose no delete entry), and removal also clears the disabled record and version ledger so reinstalls never resurrect a ghost version
- **Multimodal Output**: `image_generate` image generation (OpenAI-compatible images/generations endpoint, b64/url channels); artifacts land in `.haoyue/outputs/images/` and can be fed back into the visual verification chain; the tool hides itself automatically when no image model is configured (local diffusion models are outside in-process inference scope — plug in a ComfyUI/SD-compatible gateway instead, see the [Deployment & Isolation Runbook](haoyue_doc/runbooks/deployment-isolation.md))
- **Allowed websites (external-access allowlist)**: once `web.allowedSites` is configured, `web_fetch` can only reach listed origins plus localhost (127.x / ::1 always allowed); `https://*.example.com` allows subdomains while the apex example.com must be added separately; enforced at runtime and re-read per call, managed visually in the desktop "设置 → 允许的网站" card (RPC `web.allowedGet` / `web.allowedSet`) — changes take effect immediately, no restart needed. **When left blank, `web_fetch` treats the allowlist as not configured (external sites unrestricted), while the desktop embedded browser only allows localhost** — a webview running arbitrary site scripts never falls open to the internet, so external sites must be added explicitly

### 🧠 Knowledge Base & Memory

- **Automatic Capture**: knowledge is saved / searched / forgotten automatically during conversations
- **Fault-Tolerant Retrieval**: synonym expansion, full/half-width normalization, CJK bigram tokenization, and edit-distance fallback — typos and mixed Chinese/English queries still hit; custom synonym lists hot-reload
- **Semantic Retrieval Layer**: once an embedding-capable model is configured, knowledge retrieval upgrades to hybrid "lexical + cosine similarity" ranking (0.6/0.4 fusion), with vectors cached per (workspace, term, model) in SQLite; any failure falls back to pure lexical retrieval as a whole — semantics is an enhancement, not a dependency. Two on-ramps: HTTP via OpenAI-compatible /embeddings (Ollama / LM Studio / cloud), or local GGUF embedding models (`capabilities.embedding = true`) running in-process with zero network dependency
- **Rules & Memory**: AGENTS.md file rules and structured rules coexist — "Settings → Rules & Memory" manages global / project-scoped rules with add / edit / delete / enable / reorder and priority; when the same-titled rule exists in both scopes, the UI flags the conflict and offers explicit resolution (project wins / global wins / merge into project), with the resolution and actor recorded in the hit log. Rules are re-read every turn, so saves apply on the next turn, and the session system prompt lists the rules active for the current turn
- **Memory You Can Inspect and Correct**: the fact store supports list / add / edit / delete / pin / undo-arbitration / confirm-auto-consolidation (`facts.list/add/update/delete/pin/restore/confirm`), with pinned facts injected first; arbitration outcomes (which fact was kept and which were superseded) are visible, and a misjudgment can be undone with one click, producing a reverse arbitration. Rule hits, facts, and configuration are isolated per workspace and cannot be read across projects
- **Project Facts Layer**: `fact_save` captures structured one-line facts with source, confidence, and optional TTL (`.haoyue/facts.json`), auto-injected into later turns tagged "to be confirmed", expiring automatically — an intermediate memory layer between MEMORY.md and the knowledge base; `fact_search` retrieves by topic and `fact_forget` retracts a wrong fact. A new fact on the same topic either declares `supersedes` explicitly or is arbitrated automatically (term Jaccard ≥ 0.45 and confidence no lower than the old one); superseded facts leave the injection set but stay for audit, and conflicting facts are injected with a "confirm with the user before trusting" note
- **Memory Consolidation (ConsolidationRunner)**: every 6 hours the daemon distills recent session experience into project facts through an isolated turn (idempotent de-duplication with conflict arbitration as the backstop) — the model only decides "what is worth remembering", so turning experience into memory no longer depends on the model volunteering mid-turn; a light hint follows any turn that executed real steps successfully; disable with `agent.memoryConsolidationEnabled`

### 🤝 Multi-Agent Collaboration

- **Single-Task Delegation**: `delegate_task` runs a sub-agent in an isolated context and session; nesting depth is controlled by `agent.delegationMaxDepth` (default 1, cap 4)
- **Parallel Fan-Out**: `delegate_tasks` dispatches 2-6 independent subtasks to parallel sub-agents and returns one aggregated report organized by task; parallel sub-agents coordinate file writes through the shared file-lock coordinator and may not delegate further
- **Role-Based Sub-Agents**: passing `role=researcher / implementer / reviewer` injects that role's discipline prompt and narrows the tool whitelist (researcher and reviewer are read-only, enforced by a tool-view whitelist); every role returns the same four-section report template (conclusion / key findings / files touched / risks), so multi-agent aggregation stays reliably parsable — see the [delegation roles Runbook](haoyue_doc/runbooks/delegation-roles.md)
- **Custom Sub-Agents (Markdown)**: define your own sub-agents in `~/.haoyue/agents/*.md` (user scope) and `<project>/.haoyue/agents/*.md` (project scope) — frontmatter declares name, description, model, and tool whitelist while the body is the working instruction; project overrides user, same-name overrides built-ins, and saves take effect on the next delegation; a pinned model applies only to that sub-agent. Manage them in the desktop under Settings → Agent
- **Agent Teams**: "Settings → Agent Teams" manages teams per workspace (create / edit / copy / delete / enable). Members carry a role, responsibility, model, tool whitelist, and expert; teams run in one of four modes — sequential, parallel, supervisor-dispatched, or review-based — with round limits, a team timeout, member retries, and a failure policy (stop / skip-and-continue / degrade-and-summarize). `team.run` returns a runId immediately and streams progress via `team.run.updated`; `team.cancel` works at any stage and settles to cancelled. Run traces (member assignments, tool calls, durations, failure reasons) are reviewable and the final result is summarized as one ordinary assistant message; at daemon startup, leftover running traces are reconciled to interrupted and temporary artifacts are cleaned up

### 🔒 Reliability & Safety (under the meta layer)

- **Mandatory Tool Execution Policy Gate**: every tool call is evaluated by `ToolExecutionPolicy` after argument parsing and before execution (the model cannot bypass it) — user allow/deny regex rules plus built-in bash high-risk guards (recursive root deletion, disk wipe, fork bombs, curl|sh remote execution, shadow-copy deletion, etc.); a hit is rejected and journaled as an audit event; configured via `agent.toolPolicy`
- **Fine-Grained Tool Permissions**: workspace config gains `allowedTools` and `allowToolFallbackToGlobal`; precedence is global hard deny > workspace deny (`disabledTools`) > workspace allowlist > role preset > team-member list > per-invocation list, narrowing at each layer with deny taking priority. Patterns accept `server/tool`, `server/*`, `*/tool` (mapped onto the local MCP name `mcp__server__tool`). A tool outside the fence degrades to "this tool is unavailable" and is recorded in the hook ledger, while the turn continues instead of failing wholesale; a role / member list that narrows tools to empty stays empty by default (fail-closed), and only the explicitly enabled fallback switch restores the workspace list. Desktop "Settings → Tool Permissions" edits both the allowlist and the hard-deny list with the same pattern validation (invalid entries are rejected before saving), toggles the fallback switch, and reports the actual `config.save` `applied` / `appliedReason` result — "takes effect next turn" when the engine applied it in memory, "written to another workspace; switch to it" when the write targeted a different workspace, and "written, but the current workspace is untrusted; trust or reopen it" when there was no in-memory config to update; illegal entries left in the file by earlier manual edits are listed separately with a one-click cleanup that never blocks saving other fields, while newly typed patterns are still validated and rejected; when no workspace is open the panel states why and stays read-only
- **Approval Decisions Are Auditable**: every approval (built-in high-risk guard, tool consent, risk gating) records an `ApprovalDecisionEvent` in the event journal — tool name, argument summary, reason, workspace, turn id, actor, and outcome (approved / denied / timeout / cancelled), replayable via `events.recent`. Approval records are pruned separately, keeping the latest 2,000 so ordinary events cannot crowd them out
- **Scheduled Tasks Join the Approval Channel**: scheduled runs share the same interactive approval registry as manual turns, so high-risk tools are no longer silently allowed; `approval_request` is broadcast to connected clients, and no response within 120 seconds is a rejection (fail-closed). Each scheduled run is journaled as `schedule:<taskId>:<runId>`, so approval decisions can be traced back to a specific schedule
- **Credentials Never Travel in Plaintext**: decrypted provider API keys are no longer returned over RPC (only an "configured" flag; saves follow a "unchanged means untouched" semantic). Encrypted credential storage covers Windows DPAPI, the Linux keyring/file fallback, and the **macOS login Keychain** (native Security framework interop); when the Keychain is unreachable the runtime warns explicitly instead of silently storing plaintext. CLI `provider add/edit` accepts `--api-key-stdin` and `connectors install --set KEY=-` reads values from stdin, so keys can stay out of shell history and process listings
- **Log and IPC Egress Hardening**: daemon stdout/stderr is redacted per assembled line before hitting disk (so `Authorization` / `api_key` split across chunks are still caught), with a second pass at the diagnostics bundle and UI egress; every desktop IPC channel accepts only the main window's top-level frame, and path arguments must be absolute
- **Read Tools Share the Write-Side Boundary**: read_file / grep / list / search resolve inside the same workspace fence as writes — crossing it requires explicit opt-in via `agent.extraReadableRoots`; a credential denylist (SSH private keys, `.aws` / `.gnupg` / `.kube`-style credential directories, `secrets.json`, `.netrc`, `.env*`, `.pem` / `.key` and friends) plus the audit directory are always refused — credential contents never silently flow into context through tool results. The fence compares real paths: symlinks / junctions are resolved segment by segment, and an unresolvable link chain is treated as out of bounds
- **Workspace Trust Gate**: a workspace's `.haoyue/config.json` and `mcp/servers.json` can carry auto-executed commands (MCP stdio, verify), so both are ignored while loading an untrusted workspace — a cloned repository cannot gain execution rights by simply being opened once; trust lives in `~/.haoyue/trusted-workspaces.json` and is granted or revoked explicitly via `workspace.trust` / `workspace.untrust`; a corrupted trust file is treated as "no trusted workspaces" (fail closed)
- **computer_exec Under Guard and Audit**: the built-in high-risk guard judges by "command content + execution-class tool" (no longer matching only the tool name `bash`), and `computer_exec` writes bash-shaped audit records
- **Audit Anti-Tampering and Redaction**: commands are passed through a unified Redactor before landing in the audit log (Authorization headers and similar secrets never hit disk); audit files rotate at an 8 MiB watermark instead of growing without bound, and the audit directory is read-only to file tools (bash redirection can still bypass this — noted honestly in the docs)
- **Bash Command Audit**: every executed command is pre-classified by content risk (low/medium/high, with rationale) and fully recorded (command, directory, risk, result, duration) appended to `.haoyue/audit/bash.jsonl` in the workspace — never rotated or truncated, always traceable
- **Process-Level Sandbox (Windows Job Object)**: with `agent.bashSandbox.enabled`, the entire bash child process tree enters a kernel-enforced fence — memory cap (default 2GB/process), active process cap (default 256), UI restrictions (clipboard/system parameters/display settings/shutdown/desktop switch), and kill-on-close so timed-out commands leave no orphans; network isolation is beyond Job Object's reach, and audit records carry a sandbox flag — the network plane is closed at the deployment layer; see the [Deployment & Isolation Runbook](haoyue_doc/runbooks/deployment-isolation.md) (egress allowlist proxy / per-program firewall blocking / containerization); self-supplied GGUF (including embedding model registration) is covered in section 3 of the same runbook

- **Atomic Writes**: config and state writes go through a same-directory temp file + atomic swap — a crash never leaves a half-written file; field-level reload-merge before each save keeps concurrent multi-client edits to their own changes
- **Single-Writer Convergence**: CLI config writes are delegated to the online daemon (`config.save`) and only fall back to local writes when offline — multi-writer races are eliminated
- **Prompt Budget**: when injected context exceeds a 24k token total budget, contributions are dropped in inverse degrade-rank order (knowledge → skill bodies → MCP → catalogs/memory) while System/Developer messages are never dropped; every drop is announced in the session
- **Turn Rollback (TurnScope)**: each turn keeps a step ledger and a compensation stack, so `write`/`edit` file changes can be reverted in one click (`agent.undo`); the desktop shows an undo banner after each turn; on daemon crash, startup reconciliation surfaces the restorable files of unfinished turns
- **Turn-Level Failed-Tool Isolation**: once the same (tool, argument signature) fails enough times to trip the change-strategy threshold, that tool refuses to run for the rest of the turn — the worst-case cost of "retrying the same command out of spite" drops from burning every step to a hard brake at the threshold (the model cannot bypass it)
- **Bash Process-Tree Governance**: the default path hosts process execution itself — a Windows kill-on-close Job Object / a Unix setsid process group takes the whole tree with SIGKILL, so a timed-out command leaves no orphans; output already produced before the timeout is returned to the model instead of being discarded
- **Tail-First Output Truncation**: non-zero exits and timeouts collapse to head+tail, because build and test logs put the failure summary, exit code, and totals at the end; successful output keeps simple head truncation
- **Measured Token-Estimate Calibration**: a per-model EWMA calibration factor (clamped 0.5~2.5) is written back on every request, so the context budget converges on that model's real accounting instead of systematically over- or under-estimating
- **Cross-Turn Vision History Governance**: only the 6 most recent image-bearing messages are kept, with SHA256 content de-duplication and a second image-token budget — images stop being re-uploaded turn after turn
- **Session Retention**: expired sessions archive automatically, unreferenced orphan images are cleaned, and VACUUM runs at most once a day (`agent.sessionRetentionDays`, default 90, `0` disables)

### 📋 Background Task Queue

- **Long tasks in the background**: the daemon RPC `task.start` submits a full agent turn for background execution (concurrency cap 4, hard timeout protection); `task.list` / `task.cancel` manage tasks; terminal states broadcast via `task.updated`, sessions persist, and progress replays through `events.recent` — frontend disconnects never lose progress; queued and running tasks can both be cancelled, and cancellation always settles to the cancelled terminal state without wrongly freeing a concurrency slot; the desktop's right-pane "Background Tasks" tab is the full UI for this chain (dispatch / progress / cancel / jump back to the session)
- **Per-Task Project Directories**: background and scheduled tasks started inside a project get a dedicated directory `.haoyue/tasks/<taskId>/` under the project root, with artifacts written to its `outputs/`; names are enumerable and cleanable, and PathGuard validates real paths (including symlinks / junctions) both before and after creation — when containment cannot be proven, the task is refused instead of quietly writing back to the global directory; global tasks without a project keep their existing location
- **Sidebar Project Tasks**: the project section nests tasks under their project node — expandable with persisted collapse state, per-row status badges (queued / running / completed / failed / cancelled) and last-updated time, one-click cancel while running (`task.cancel` for background tasks, `agent.cancel` for ordinary turns), and an inline `+` on the project row to start a new task; the last selected session is restored after restart, falling back to the most recently updated one if the stored value is stale
- **Official Embedding SDK**: `@haoyue/daemon-client` (TypeScript) is generated from the `contracts/daemon-contract.json` single source (`python tools/generate_ts_sdk.py`) — all 151 RPC methods covered, typed method stubs per category, token handshake and pipe/socket endpoint auto-discovery; from install to first turn in ≤10 lines of code, and a `--check` mode that verifies the built artifact against the contract (wired into the CI dotnet job) — see [SDK README](sdks/typescript/README.md)

### 🖱️ Computer Use

- **Full observe → act → verify loop**: the `computer` tool supports 18 actions (mouse move/click/drag, keyboard input, window management, scrolling, etc.), with an automatic screenshot sent back to the model after each step to verify the result
- **Cloud and local models can both "see the screen"**: cloud vision models parse screenshots directly; local GGUF models read them through the mmproj multimodal integration — no more navigating blind via accessibility text only
- **Coordinate self-calibration**: CoordinateMapper screen calibration + `cursor_position` self-check, DriverFaultSandbox driver fault tolerance, and a 30-step-per-turn cap as a safety net
- **System Control subsystem**: `computer_exec` (cross-platform shell resolution — `auto` picks PowerShell/bash by OS, `cmd` is Windows-only, `bash` POSIX-only, powershell on POSIX requires pwsh; Python detection shares one source with sysinfo: configured path → PATH → py launcher/common install dirs, with a cached version probe) + `computer_scan` (hardware device and folder-structure scanning to locate follow-up actions) + `computer_sysinfo` (system configuration, settings, and running processes, including a platform line, shell environment, and the Python version report) + `computer_browser_repair` (browser homepage hijack detection & repair — covers policy registry, IE start page, Preferences JSON, Firefox prefs.js, and hijacked shortcuts; repairs always back up findings first and can be rolled back)
- **OS auto-detection & precise command dialects**: the runtime classifies Windows / Linux / macOS itself so the model never guesses — `computer_exec` rejects unsupported kinds with a precise message naming the OS and the correct kind, timeout tree-kill picks taskkill /T vs entireProcessTree kill per platform; `computer_sysinfo` reports platform and Python version up front so follow-up commands are written in the right dialect immediately
- **Cross-platform adaptation**: system control picks the Windows / Linux adapter automatically (CIM queries & registry repair vs. /proc, lscpu, /etc policy files); permission-denied operations are reported per-item with elevation hints instead of failing the whole call
- **Dormant by default**: `computerUse.enabled` defaults to off; enabling it requires an explicit toggle in desktop settings, accompanied by a full-screen halo indicator; `systemControlEnabled` turns off system control alone without affecting mouse/keyboard operation

### 🖥️ Desktop App

- **Three-Column Information Architecture**: a persistent left rail (sessions / projects / timeline, with the primary entry labeled by scope — "current project" vs "global"), a center conversation stream, and a right-hand workspace (changes, background tasks, built-in browser, scheduled tasks); settings, knowledge base, extensions, scheduled tasks, and archive are sibling views inside the right pane rather than full-page takeovers, and back / forward run on a browser-style history stack
- **Doubao-Style Visual Layer**: Electron + Vue 3 + TypeScript with a 252px light-gray rail and a pure-white canvas, the blue-violet accent `#4D6BFE`, and no left border or card shadow on the main area; the conversation stream narrows to a centered 760px column, user messages become right-aligned light-gray bubbles while assistant replies stay borderless full-width text (each message still labels its role and model). The title bar and bottom status bar remain — the status bar shows Runtime connectivity and target, the active model, the current phase with elapsed time, and the running task count, with click-to-reconnect when offline. The visual layer lives in its own file (`theme-doubao.css`) stacked after the base styles and the older IDE skin, so deleting one import line in `main.ts` rolls the whole look back; dark and "follow system" share the same token set. Streaming Markdown, image preview, and reasoning depth control included
- **Welcome Page**: avatar + "Hi, I'm Haoyue" + a time-of-day greeting + the project path; the workspace overview shows the project tree (collapsed by default, with path, refresh, and read state still on the header); the bottom row offers quick chips — Extensions & Plugins / Knowledge Base / Scheduled Tasks / Archive — each opening its existing panel
- **Composer**: a centered 760px rounded card (22px radius, hairline border, soft shadow) that shows a blue focus ring; the send button is a 32px circular accent button and the attachment button sits at the far left of the toolbar; the network toggle is a labeled "联网" chip (accent fill when on, suppressed state when a global gate blocks it). The composer always occupies the third row of the main workspace grid and stays pinned to the bottom; the message list is the only scroll container with `overscroll-behavior: contain`; in short windows (height ≤ 520px) the composer caps at 62vh and scrolls internally with the caption hidden, and `#app` uses `100dvh`. Every action (attachment / voice / optimize / agent mode / model / reasoning depth / network / stop / send) stays in place
- **Work dock**: the right pane keeps its tabbed workspace (changes / history / tool activity / browser / background tasks / task monitor), with refresh / terminal / close / drag-resize (300–720px, auto-close at 300px) and the running-tool badge intact
- **Conversation summaries**: each sidebar session row now shows a summary line under its title — derived from the first user message, whitespace-collapsed and truncated to a single 46-character line (full text on hover), hidden when no user message exists; applied consistently to the by-project, by-time, and project-group views
- **Expert System**: built-in domain expert catalog with one-click role presets
- **Visual Configuration**: providers, models, profiles, and MCP servers — all GUI-managed; the "Models & Providers" page shows the active model's parameters (context window / max output), capability badges (streaming / tools / thinking / vision / reasoning), and the full model catalog; providers accept Organization, Threads, KV prefix reuse, custom headers, and reasoning-effort maps (secret header values are never echoed back — leave blank to keep), models accept a fallback model and input / output pricing; local models gain a "Load Settings" page — six sections (context & performance, generation, thinking, memory, speculative decoding, advanced) with view/edit/save wired into the load pipeline
- **Local Inference Dashboard**: the "Inference Acceleration" page shows, per local model, the **effective parameters + provenance layer (model-level / provider-level / adaptive tier) + measured throughput**, with an explicit warning when model-level settings shadow provider-level ones, and a single write path ("Load Settings"); warm-up, unload, benchmark (TTFT / decode / prefill / cache hits), and VRAM governance (max resident models, concurrency, idle unload) are all visible; per-turn token / cost / time budgets and the compaction tail ratio are tuned here as well
- **Routing & Failover Visualization**: failover toggle, local→cloud fallback (with a red-boxed cost warning), fallback-chain ordering / append / removal, load-balancing mode, retries and circuit breaking (including the chain budget)
- **Background Task Panel**: a right-pane "Background Tasks" tab surfaces `task.start/list/get/cancel` — dispatch a background turn, watch live `task.updated` progress, cancel, and jump back to the owning session
- **Task Monitor**: a right-pane "Task Monitor" tab (docked mode) or a standalone floating window (floating mode) surfaces the active task's progress recap, activity, outcomes, and sources in real time; "Settings → Task Monitor" controls the display mode, the default docked tab, and toggles for the four content blocks (progress & context / activity / outcomes & sources / quick links), persisted via the `taskMonitor` node of `advanced.get/set`
- **Scheduled Tasks**: cron-driven scheduling turns that show the last run's status / time / error and an output excerpt inline, with one-click opening of that run's session; instant desktop notifications on failure and Webhook callbacks
- **Event Hooks**: "Settings → Hooks" lists configured hooks with per-item config-problem diagnostics and recent run status, and supports add / edit / enable / test-now / delete. Hooks fire on five triggers — `session.start` (output injected into the system prompt), `tool.before` (can block a high-risk call), `tool.after` (audit and artifact archiving), `task.completed`, and `schedule.completed`; each hook can set a wildcard match, a 1–120s timeout, and a failure policy (warn-and-continue / block, with blocking only available for `tool.before`). Execution is either a Webhook (POST JSON, optional Bearer secret) or a local command (parameterized launch without shell interpolation), fire-and-forget by default; "wait for completion" is opt-in, and a timeout still never blocks the main flow. Results go to a JSONL ledger (per workspace at `.haoyue/hooks-ledger.jsonl`, latest 2,000 retained, overflow archived by date under `.haoyue/hooks/archive/`), and the panel shows recent records, failure reasons, and durations; secrets are reported only as a "configured" flag and never echoed back
- **Rules & Memory Panels**: the Rules page under "Settings → Rules & Memory" provides structured rule cards (scope / priority / enable / edit / delete), conflict notices, and three explicit resolutions (project wins / global wins / merge into project), with hit records showing the action and actor. The Memory page complements the MEMORY.md editor with fact cards — add / edit / delete / pin / undo-arbitration / confirm-auto-consolidation — showing source, confidence, source session, and arbitration outcome
- **Tool Permissions**: "Settings → Tool Permissions" edits the project-level tool allowlist (supporting `server/tool`, `server/*`, and similar wildcards), validates pattern syntax before saving, and rejects invalid patterns instead of writing them; it also toggles "fall back to the workspace list when narrowed to empty" (off by default, with an explicit warning about the risk of widening access). The config lands in the workspace `.haoyue/config.json`, syncs into runtime memory, and applies on the next turn
- **Agent Teams**: "Settings → Agent Teams" provides a team list and editor — name, description, collaboration mode, coordinator, rounds / timeout / retries / failure policy, with members carrying role, responsibility, model, tool whitelist, and expert; the run panel accepts a task, starts and cancels runs, and shows a timeline of member assignments, tool calls, durations, failure reasons, and the final result
- **Coding**: the "Settings → Coding" section centralizes Git and security workflows. The branch prefix (prefilled when creating a branch; empty means no prefix) and always force-push (`--force-with-lease`; refuses to overwrite when the remote has moved) persist through the `coding` node of `advanced.get/set` and are wired into the Git workspace panel, which gains "New Branch" (inline input prefilled with the prefix) and "Push" entries. With "三层渐进式扫描与自动修复" (three-layer progressive scan and auto-fix) enabled, a fast secret scan (layer one: keys / passwords / private keys / API tokens, with scan caps) runs before each push; any high / medium findings are listed and require confirmation before pushing. The Worktrees subsection shows the Git worktree index of the current workspace (`git worktree list`, refreshable). New capabilities `project:git-create-branch`, `project:git-push`, `project:git-worktrees`, `project:security-scan`
- **Workspace-Level Configuration**: project properties gain an "Agent" tab — model, provider, temperature, agent mode, language, personality, verify commands (multi-line, fail-fast), and system prompt can be set as project defaults, written to `<workspace>/.haoyue/config.json` with changed leaves only
- **Turn Undo & Feedback**: one-click revert of file changes; thumbs-down any assistant answer with a reason — the feedback feeds straight into the evolution signals
- **"Allow Once" Approval Chain**: a built-in guard hit is no longer a dead end — a dialog shows the tool name, an argument summary, and the block reason, and the user can reject or "allow once" for a single pass (`approval_request` stream event + `agent.respondApproval` RPC, with the wait timing out as a rejection); blocks and grants stay visible throughout, and every decision is also written to the approval journal so approved / denied / timed-out / cancelled cases remain auditable
- **Cross-Session Full-Text Search**: typing in the sidebar searches local tasks immediately and, at ≥2 characters, automatically fans out across every workspace (FTS5 trigram with a LIKE fallback, including projects that are not loaded and archived sessions); hits open directly and duplicates of already-loaded sessions are hidden
- **Readable Process**: tool rows expand an argument summary and show duration; the streaming region is announced via aria-live; Esc stops the active turn; the conversation header shows context-window occupancy
- **Drafts Survive**: unsent input (text + attachments) persists locally, so switching tasks or restarting loses nothing
- **Doubao-Style Selection Actions**: selecting text in any message raises a floating "Explain / Translate / Summarize / Polish / Quote" toolbar; picking an action puts a prompt with a Markdown quote block (`> ...`) into the composer (not sent automatically, still editable) — multi-line selections stay quoted and each selection is capped at 4,000 characters
- **Global Selection Q&A**: `Ctrl+Alt+Q` copies the selected text from any foreground app, opens the main window and pre-fills a quoted prompt ending with a "问题：" placeholder (Windows, both shells); a system notification explains when nothing was selected
- **Desktop Floating Ball & Follow-up Chips**: a transparent always-on-top 64×64 ball sits at the bottom-right of the primary display (drag to move, click to open the main window; hidden in E2E mode); each completed assistant answer shows 2–3 clickable follow-up chips tailored to code blocks, numbered steps, long answers or short answers, filling the editable composer on click
- **Findable Settings**: the settings page supports search by section name and keyword; when the daemon is offline the page turns read-only with an explicit "an empty list ≠ nothing configured" notice; global and per-task switches are scope-labeled (global / this task), and a switch suppressed by a global toggle explains why with a jump link instead of silently doing nothing
- **Consistent Controls**: single-choice settings use dropdowns (appearance, reply language, send shortcut, memory management mode, reflection interval, MCP connection and authentication), while on/off settings use toggle switches (tool execution policy, built-in dangerous-command guard, risk gating, Bash sandbox) — no more side-by-side button groups
- **Experts Stay Separate**: a dedicated "Experts" settings section now owns the expert parameters — max steps, thinking and tool-output budgets, Bash and scheduled-turn timeouts, auto-repair and continuation limits, delegation quotas, fact injection, session retention and memory consolidation, personality, system prompt, extra readable roots, the schedule webhook, and a raw JSON editor for the config document — while "Agent" keeps only model selection and behavior boundaries
- **Diagnostics Entry Points**: the settings page links straight to daemon.log and diagnostic-bundle export, and shows per-tool execution metrics (calls, success rate, average / P95 / max latency and timeouts, aggregated by the runtime `tool.metrics` RPC from `~/.haoyue/tool-metrics.jsonl`); packaged Windows builds use `electron-updater` for silent background download and in-app restart-to-install, while packaged Linux builds (deb / rpm / tar.gz) automatically check GitHub Releases at startup and offer "go to download" / "skip this version" in the About dialog
- **Diagnostics Bundle & Crash Dumps**: Help menu and "Settings → Diagnostics & Usage" export a redacted bundle (app/daemon state, doctor checks, usage summary, daemon log tail, local crash-dump list); "Report Issue" prefills environment details for GitHub Issues; `crashReporter` keeps local minidumps without uploading
- **Asset Hub**: the sidebar "Assets" entry collects images / videos / Office documents / text outputs under each workspace and the user `.haoyue/outputs` directory, with type and workspace filters, search, thumbnail gallery, in-app preview, one-click reference back into the composer, reveal in file manager, and batch move to trash
- **Global Shortcuts & System Integration**: `Ctrl+Alt+Space` toggles the window, `Ctrl+Alt+N` creates a task, `Ctrl+Alt+Shift+S` starts screenshot Q&A, `Ctrl+Alt+A` opens the Asset Hub, and `Ctrl+Alt+Q` starts global selection Q&A; the tray menu lists recent sessions and can pause/resume scheduled tasks; Settings → General provides launch-at-login; pending approvals raise actionable notifications when the window is not focused

### 💻 Modern Terminal Experience

- **Game-Style Rendering**: 30-60 FPS double buffering, streaming output, reasoning display, tool status, and live Markdown rendering with flicker-free incremental updates

### 📁 Workspace Management

- **Project Detection**: automatic recognition of Git, .NET, Node.js, Python, Rust, Go, Unity, and Vue projects
- **Isolated Configuration**: per-workspace config, cache, sessions, and memory
- **Task Artifact Archiving**: tasks started in a project get a dedicated directory under `.haoyue/tasks/<taskId>/`, keeping artifacts and `outputs/` inside the project for per-task enumeration and cleanup; global tasks create no task directory and keep their existing location
- **Output Retention**: `.haoyue/outputs` is pruned on two watermarks — retention days and total size (`agent.outputsRetentionDays`, default 30 days; `agent.outputsMaxMegabytes`, default 1024 MB — whichever is stricter wins); a locked file is skipped without aborting the sweep, and empty directories are removed; cleanup runs with the daily session maintenance, and Settings → Advanced → Output Cleanup triggers `workspace.cleanOutputs` on demand, reporting removed count, bytes freed, and what remains
- **Templated Init**: `haoyue init` generates AGENTS.md and config structure; templates are globally customizable and existing files are never overwritten

## 🚀 Quick Start

### Install CLI via npm (Recommended)

Self-contained .NET binaries — no separate .NET SDK required. Windows x64 is currently provided.

Prerequisites: Node.js 18+, Git.

```powershell
npm install -g haoyue-cli

haoyue --version
haoyue              # interactive chat
haoyue "Explain this project's architecture"
haoyue doctor       # health check
```

### Build from Source

Requires .NET 10 SDK and Git:

```bash
git clone https://github.com/Laogaodhck/haoyue.git
cd haoyue
dotnet build Haoyue.slnx -c Release   # same as CI: solution-level Release build

dotnet run --project haoyue_cli              # interactive chat
dotnet run --project haoyue_cli -- --continue  # continue the last session
dotnet run --project haoyue_cli -- --model "openai/gpt-5.5"
```

Desktop app: enter `haoyue_desktop` and run `pnpm install && pnpm dev`. Desktop builds currently ship for **Windows x64** (installer/portable) and **Linux x64** (deb/rpm/portable); the macOS desktop app is not supported (macOS users should use the CLI + Runtime osx self-contained binaries). The Electron and Rust / Tauri 2 shells share one renderer and `DesktopApi` bridge (differences live only in preload / Tauri bridge and native modules; Tauri disables `withGlobalTauri` and uses an explicit CSP).

- **Language range (i18n boundary)**: the desktop UI is Simplified Chinese only — no i18n dictionary or language switcher yet (`README_EN.md` and English docs are translations, not UI localization). New UI strings use Simplified Chinese; protocol error codes stay language-neutral. Any future i18n must live in the shared renderer and cover native menus / tray / notifications in both shells (see `RELEASING.md`, section "双壳收敛与 i18n 边界").

## ⚡ Evolution Engine

Haoyue's meta-cognitive layer keeps improving the agent through usage — with **zero code changes and human final approval** throughout:

```mermaid
flowchart LR
    A[Runtime failure signals<br/>tool failure clusters / verify streaks<br/>capability gaps / user thumbs-down] --> B[DefectAggregator<br/>signal aggregation + fingerprints]
    B --> C[Reflection Turn<br/>isolated runtime drafts a skill]
    C --> D[labs Sandbox<br/>draft validation + verify chain]
    D --> E[Candidate Directory<br/>inert by default · never active]
    E --> F{Human Approval on Desktop}
    F -->|Adopt| G[Official Skills Directory<br/>hot-reload activated]
    F -->|Discard| H[Fingerprint Closed<br/>archived]
```

- **Eight signal types**: the same (tool, error) failing ≥3 times within 30 minutes; a verify chain failing ≥3 times in a row (including a barely-passing recovery); a `declare_skill` capability gap (reported on a single occurrence); user thumbs-down feedback (each one becomes its own report); the same model retried ≥3 times within a short window; ≥3 consecutive steers in one session; ≥2 cancelled turns in one session; ≥2 zero-hit retrievals of the same query
- **Reflection turn**: triggered by cron or manually, it analyzes defect reports in an isolated runtime and produces `new-skill` / `revise-skill` conclusions; its workspace root is pinned to `labs`, so an out-of-bounds write is rejected by the file-tool layer rather than by model self-restraint
- **labs sandbox**: drafts must be written under `~/.haoyue/labs/`; after validation they are promoted to `~/.haoyue/skills-candidates/` — a directory outside the skill scan roots, **inert by nature**, never effective until approved
- **Anti-self-feeding**: a defect fingerprint is processed only once (decision-ledger idempotency); the reflection turn's own events are excluded by the aggregator (negative feedback is matched by session id directly, not through the turn-bracketing heuristic) — reflection never reflects on its own reflections
- **Safety red line**: the LLM may only produce skill-layer data assets (`skill.yaml` / `prompt.txt`); modifying runtime code or core prompts is forbidden — code evolution follows the human process

Related RPCs: `evolution.inspect` (view defect reports), `evolution.reflect` (trigger reflection), `evolution.pending-list` / `evolution.decide` (approval), `feedback.turn` (negative feedback).

## 🏗️ Architecture

```mermaid
flowchart TD
    subgraph Frontends[Frontends]
        CLI[haoyue_cli<br/>System.CommandLine + render engine]
        DESKTOP[haoyue_desktop<br/>Electron + Vue 3]
    end

    subgraph Runtime[haoyue_runtime]
        Facade[HaoyueRuntime<br/>composition root / facade]
        Agent[Agent loop<br/>+ TurnScope step ledger]
        Bus[(JournaledEventBus<br/>SQLite event sourcing)]
        subgraph Provider[Provider Layer]
            PM[ProviderManager<br/>routing · retry · circuit breaker]
            MR[ModelRegistry]
            OAI[OpenAiCompatibleClient]
            ANT[AnthropicClient]
            UT[UsageTracker]
        end
        subgraph Plugins[Plugin System]
            TR[ToolRegistry]
            PR[PromptRegistry<br/>24k budget · degrade ranks]
            SK[SkillManager]
            MCP[McpManager<br/>stdio / SSE · quotas]
        end
        subgraph Evolution[Evolution Engine]
            DA[DefectAggregator<br/>eight signal types]
            ES[EvolutionStore<br/>decision ledger]
            RR[ReflectionRunner<br/>reflection · labs · approval]
        end
        PP[PromptProvider<br/>file-based · hot reload]
        WS[WorkspaceManager]
        SS[SessionStore]
        VF[BuildVerifier<br/>build-verify loop]
        CO[Coordination<br/>file locks]
        CFG[ConfigStore<br/>atomic writes · reload-merge]
        DMN[DaemonServer<br/>JSON-RPC + token auth]
    end

    CLI --> Facade
    DESKTOP -. daemon protocol .-> DMN
    DMN --> Agent
    DMN --> RR
    Facade --> Agent
    Agent --> PM
    Agent --> TR
    Agent --> VF
    Agent --> SS
    Agent --> Bus
    Agent --> CO
    PM --> MR
    PM --> OAI
    PM --> ANT
    PM --> UT
    SK --> PR
    MCP --> TR
    MCP --> PR
    Agent --> PP
    PP --> PR
    Bus --> DA
    DA --> RR
    ES --> RR
    WS --> CFG
    Bus --> CLI
```

## 📁 Project Structure

```
Haoyue/
├── haoyue_cli/           # CLI frontend
│   ├── Commands/           # CLI commands (provider, model, knowledge, schedule, etc.)
│   ├── Ui/                 # Terminal render engine
│   └── Program.cs          # Entry point
├── haoyue_runtime/       # Core runtime
│   ├── Agents/             # Agent loop, context planning, TurnScope rollback
│   ├── ComputerUse/        # Computer-use agent (screen observation, mouse/keyboard driver, coordinate calibration, fault sandbox, SystemControl subsystem)
│   ├── Configuration/      # Config management (atomic writes, reload-merge, single-writer bridge)
│   ├── Coordination/       # File-lock coordinator
│   ├── Daemon/             # Daemon (JSON-RPC, RPC routing, crash reconciliation)
│   ├── Data/               # Data layer (knowledge storage & semantic retrieval, facts store, SQLite)
│   ├── Events/             # Event bus & journal (SQLite persistence)
│   ├── Evolution/          # Evolution engine (signal aggregation, decision ledger, reflection turns)
│   ├── Experts/            # Expert system
│   ├── Mcp/                # MCP client (stdio/SSE, injection quotas)
│   ├── Prompts/            # Prompt loading, composition, and budget enforcement
│   ├── Providers/          # LLM provider integrations & circuit breaker
│   ├── Scheduling/         # Scheduled tasks & background task queue
│   ├── Sessions/           # Session persistence (SQLite)
│   ├── Skills/             # Skill management (manifest v2, hot reload)
│   ├── Tools/              # Tool registry and implementations (incl. execution policy gate, bash audit & sandbox)
│   ├── Verification/       # Build verification chain
│   └── Workspaces/         # Workspace detection and management
├── haoyue_desktop/       # Desktop app (Electron + Vue 3 + TypeScript)
├── haoyue_webserver/     # Skill marketplace (Blazor Server + SQLite)
├── haoyue_website/       # Docs site source (VitePress)
├── doc_toolkit/          # Modular document toolkit (TXT/MD/PDF/DOCX extraction & conversion + OCR, see doc_toolkit/README.md)
├── haoyue_tests/         # Runtime unit tests (1453 cases, coverage gates: line ≥70% / branch ≥55%)
├── haoyue_cli_tests/     # CLI tests
├── haoyue_doc/           # Design & review documents (see haoyue_doc/README.md index; includes adr/ and runbooks/)
├── docs/                 # Review & audit reports (full-chain closure 2026-11-03; desktop UI functions & buttons 2026-12-19)
├── contracts/            # daemon contract snapshot (exported from the DaemonContract single source, JSON Schema 2020-12)
├── connectors/           # Connector package catalog (schema + 12 official connectors + bundled local MCP servers, see connectors/README.md)
├── sdks/                 # Official embedding SDK (TypeScript client generated from the contract single source)
├── tools/                # Repository tooling (generate_ts_sdk.py: contract → TypeScript SDK generator)
├── benchmarks/           # Eval harnesses: local model eval (fluency / speed / self-correction / vision) + model-opt load & quantization baseline + agent-eval end-to-end agent benchmark
├── marketplace/          # Static skill & connector marketplace site (data/*.json snapshots kept in step with the code single source by guard tests)
├── models/               # Local GGUF models (dev environment, not committed)
├── packaging/            # Packaging scripts and configuration
├── haoyue logo/          # App icon and logo source files
├── haoyue_screenshot/    # Documentation screenshot assets
├── .github/workflows/    # CI (build + test + coverage gates + supply-chain scans), scheduled agent-eval (weekly), Release (release artifacts), website (docs deploy)
├── Haoyue.slnx           # .NET solution (build and test entry point; CI runs `dotnet build/test Haoyue.slnx -c Release`)
├── build.py / build.cmd  # One-shot desktop packaging: bump patch version → run full tests → electron-builder, restoring the version sources on any failure
├── version.py            # Unified version management (CLI banner / desktop package.json / Runtime product version / npm snapshots, plus `check` validation)
├── publish_npm.py        # CLI → npm packaging and publishing (--rids for multi-platform, --release-assets for distribution archives)
└── RELEASING.md          # Release handbook (tag-driven pipeline, artifact inventory, troubleshooting)
```

## ⚙️ Configuration

### Global Configuration

Lives at `~/.haoyue/config.json` (all writes are atomic; concurrent multi-client edits merge only changed fields):

```json
{
  "providers": {
    "openai": { "apiKey": "sk-...", "baseUrl": "https://api.openai.com/v1" }
  },
  "profiles": {
    "default": { "provider": "openai", "model": "gpt-5.5" }
  },
  "agent": {
    "maxSteps": 10,
    "maxRepairAttempts": 3,
    "autoVerify": true
  }
}
```

### Workspace Configuration

Each project can override providers and models, temperature and context, tool permissions, skill and MCP server settings in `.haoyue/config.json`.

### Local Model Tuning

```json
{
  "providers": {
    "local": {
      "kind": "local",
      "modelsDirectory": "~/.haoyue/models",
      "gpuLayers": 0,
      "threads": 8,
      "localPrefixReuse": true,
      "flashAttention": false,
      "kvCacheQuantization": "none",
      "mmprojPath": ""
    }
  }
}
```

- `gpuLayers`: number of GPU-offloaded layers, default `0` (pure CPU); after building the CUDA 12 backend (`dotnet build -p:LlamaBackend=Cuda12`), set `999` to offload everything — measured 7.6 → 84.9 tok/s (an 8B R1-distilled model runs at ≈39 tok/s on GPU, ≈7× CPU). **Windows Electron installers / portable builds default to the CUDA 12 backend**, auto-falling back to CPU when no GPU is present; the slim Rust/Tauri installer defaults to CPU and fetches the GPU acceleration extension on demand from "About → Local model GPU acceleration (CUDA 12)" (with automatic mirror fallback, slow-source switching, and resume of interrupted downloads, still verified by the official SHA-256, or offline import of a downloaded zip)
- `mmprojPath`: path to the multimodal projector weights (mmproj GGUF); when left empty, the single `*mmproj*.gguf` in the model directory is auto-discovered — it must sit next to the main model and be the companion version built for that model (e.g. gemma-4-E4B pairs with the unsloth mmproj-F16)
- `localPrefixReuse`: reuse KV prefixes across requests — multi-step turns only decode new tokens, throughput improves significantly (measured TTFT 20.5s → 0.61s)
- `flashAttention` / `kvCacheQuantization`: attention-kernel acceleration and KV cache quantization (`q8_0` / `q4_0`); quantization only takes effect with Flash Attention enabled
- `moeExpertsOnCpu` (per-model load setting, also editable on the desktop "Model Load Settings" page): MoE-aware offload — every tensor except the expert FFN (`ffn_*_exps`) stays in VRAM while expert weights are pinned to system RAM (llama.cpp `-n-cpu-moe`). The core technique for running 12GB+ MoE models (e.g. gpt-oss-20b) on 8GB-class cards: the attention chain stays 100% on the GPU and only the 4 activated experts' inputs/outputs cross PCIe per token
- VRAM note: 8GB VRAM with long contexts may OOM — lower `gpuLayers` or enable KV quantization; image-bearing requests automatically switch to a CPU context (dodging the upstream CUDA multimodal slow path) while text-only turns stay at full GPU speed

All of these can also be configured visually in the desktop app under "Settings → Advanced → Local Inference Acceleration".

### Per-Model Load Settings (`load`)

Each local model can additionally override provider-level settings via the `load` field on the model entry, enabling per-model tuning (editable visually on the desktop "Model Load Settings" page; RPC `model.update` to change, `model.config.get` to query):

```json
{
  "providers": {
    "local": {
      "kind": "local",
      "models": [
        {
          "id": "gemma-4-E4B-it-Q4_K_M",
          "contextWindow": 32768,
          "load": {
            "autoOptimize": false,
            "contextLength": 32768,
            "gpuOffload": 999,
            "evaluationBatchSize": 512,
            "physicalBatchSize": 256,
            "tryMmap": true,
            "keepModelInMemory": false,
            "offloadKvCacheToGpu": true,
            "kCacheQuantType": "q8_0",
            "temperature": 0.6,
            "topP": 0.95,
            "stopStrings": ["<end_of_turn>"]
          }
        }
      ]
    }
  }
}
```

- **Semantics**: omitting `load` keeps provider-level and built-in defaults; a null field inside the object likewise means "auto", and cloud providers are never affected. Out-of-range values are clamped at parse time instead of surfacing as cryptic llama.cpp errors
- **Context & performance**: `contextLength` (explicit contexts clamp only to the trained value — may exceed the default 32k practical cap for longer windows), `gpuOffload` / `threads`, `evaluationBatchSize` / `physicalBatchSize` (llama.cpp n_batch / ubatch for prefill tuning), `flashAttention`
- **Memory**: `tryMmap` (memory-mapped weights — lower load peak and faster startup), `keepModelInMemory` (mlock pinning; off by default so larger models fit), `offloadKvCacheToGpu`, `unifiedKvCache`, `kCacheQuantType` / `vCacheQuantType` (independent K/V quantization)
- **Generation & thinking**: `temperature` / `topP` / `minP` / `topK` / `repeatPenalty` / `seed`, `stopStrings`, `enableThinking` (per-model thinking default), `limitResponseLength`
- **Effect mechanism**: saving immediately invalidates resident weights; the next request reloads with the new settings (only load-affecting fields trigger a reload — sampling fields apply instantly); load failures retry and fall back to CPU, and each successful load runs a small-context inference self-check
- **Experimental fields**: `speculativeDecoding`, `contextCheckpoints`, `chatTemplate`, `llamaCppOverride` and similar are saved/display-only for now and do not participate in loading until runtime support lands

## 🎯 Usage Examples

```bash
# Sessions & providers
haoyue session list && haoyue session resume <session-id>
printf '%s' 'sk-...' | haoyue provider add openai --api-key-stdin   # keeps the key out of shell history
haoyue model use openai/gpt-5.5

# Knowledge base & memory
haoyue knowledge search "deployment process"
haoyue knowledge add "Release steps" --tags ops,release
haoyue memory set "Run the full test suite before releasing this repo"

# Scheduled tasks (cron drives full agent turns)
haoyue schedule add "Daily report" "0 9 * * *" "Summarize yesterday's commits into a report"

# Evaluation regression
dotnet run --project benchmarks/agent-eval   # end-to-end agent task eval
```

Session data is stored in `~/.haoyue/haoyue.db`; legacy session formats are imported automatically on upgrade.

## 🔌 Extending Haoyue

### Adding a Tool

Implement the `ITool` interface and register it with the ToolRegistry:

```csharp
public class MyTool : ITool
{
    public string Name => "my_tool";
    public string Description => "Does something useful";
    public JsonElement ParameterSchema => /* JSON schema */;
    public bool Mutating => false;
    public string StatusLabel => "Running my tool";

    public async Task<ToolResult> ExecuteAsync(
        JsonObject args, ToolContext ctx, CancellationToken ct)
    {
        // implementation
    }
}
```

### Creating a Skill

```
skills/
  my-skill/
    skill.yaml          # metadata and configuration
    prompt.txt          # prompt template
```

`skill.yaml` supports optional v2 fields controlling injection behavior:

```yaml
name: my-skill
description: One sentence on when to use this skill
triggers:            # once declared, injected only when a user message hits a keyword; otherwise always on
  - deploy
allowed-tools:       # tool whitelist during injection; unrestricted if omitted
  - bash
parameters:          # appends a parameter-collection note to the prompt
  - name: env
    description: Target deployment environment
    required: true
```

### MCP Servers

Configure stdio or SSE servers in `mcp/servers.json`; their prompts and resources are registered automatically as context contributions, injected under the 24k total budget with up to 24 prompts per server and 48 globally — truncation reasons are visible in MCP status.

## 🧪 Testing

```bash
dotnet test Haoyue.slnx -c Release       # runtime + CLI tests (haoyue_tests 1453 cases / haoyue_cli_tests 27 cases)

# Desktop (requires pnpm install first)
cd haoyue_desktop && pnpm lint && pnpm test && pnpm typecheck   # vitest: 662 cases across 82 files
```

Gates: `haoyue_runtime` line ≥70% / branch ≥55%; CLI (`haoyue_cli`) line ≥15% / branch ≥15%; webserver line ≥45% / branch ≥15% — each runs on its own and `dotnet test` fails when a gate is missed. Contract-snapshot drift, Runbook section completeness, docs statistics (docs-facts: README numbers are derived from source at test time), giant-class line budgets, and the `wwwroot/lib` vendored-lib manifest (hashes / version floor / reference coverage) are all enforced by guard tests. The desktop app runs `pnpm lint`, a component line budget, `pnpm test`, and `pnpm typecheck && pnpm build` in CI's desktop job; the three `benchmarks/*` eval projects are part of `Haoyue.slnx` (compiled in CI), and agent-eval additionally has a weekly scheduled workflow (provider config seeded from repo secrets; skipped automatically when absent). CI also runs NuGet vulnerable-dependency scanning (failures now break the build), `pnpm audit` (prod deps, high severity gate), the TS SDK contract self-check, and locked-mode restore (`packages.lock.json` pins the dependency graph). A Linux job covers Unix sockets, symlink resolution, Python connectors, and the TS SDK integration test. Both the runtime and the test project build with `TreatWarningsAsErrors`; the runtime also enables the AOT / trim analyzers, and all JSON serialization goes through source-generated contexts.

## 📊 Local Model Benchmarks

[`benchmarks/local-model-eval/`](benchmarks/local-model-eval/) ships a reproducible eval harness that runs through the real runtime `LocalLlmClient` path, with four modes:

```bash
dotnet run --project benchmarks/local-model-eval -- fluency     # conversational fluency
dotnet run --project benchmarks/local-model-eval -- speed       # TTFT / tok-s
dotnet run --project benchmarks/local-model-eval -- selfcorrect # self-correction loop
dotnet run --project benchmarks/local-model-eval -- gputest     # GPU offload check (HAOYUE_GPU_LAYERS controls layers)
dotnet run --project benchmarks/local-model-eval -- visiontest  # multimodal vision
```

The measured gemma-4-E4B report is available at [`本地模型评测报告-gemma-4-E4B-2026-10-07.md`](benchmarks/local-model-eval/本地模型评测报告-gemma-4-E4B-2026-10-07.md) (in Chinese).

## ⚖️ Model Load & Quantization Baseline

[`benchmarks/model-opt/`](benchmarks/model-opt/) is a comparison harness for local GGUF load and quantization tuning: it runs through the same real runtime `LocalLlmClient` path (tier selection, load params, KV estimation — identical to production) and quantifies before/after across cold load, RAM, VRAM, throughput, and output quality, in three modes:

```bash
dotnet run --project benchmarks/model-opt -- bench                      # performance baseline (all entries, or --filter a model)
dotnet run --project benchmarks/model-opt -- quality --filter gemma     # output-quality comparison (same prompts, greedy + similarity)
dotnet run --project benchmarks/model-opt -- compare <a.json> <b.json>  # per-question diff of two quality results
```

The first full run (RTX 3070 Ti 8GB) and conclusions are documented in [`本地GGUF模型加载与量化优化报告-2026-10-23.md`](haoyue_doc/本地GGUF模型加载与量化优化报告-2026-10-23.md) (in Chinese): after fixing per-layer KV-head parsing for hybrid architectures, tier estimation counts real attention layers (nemotron decode +22%); FlashAttention on everywhere (long-context decode +45%, prefill +106%); and the finding that requantizing from Q4_K_M up to Q5_K_M buys no quality.

## 📈 Agent-Level Evaluation

[`benchmarks/agent-eval/`](benchmarks/agent-eval/) is an end-to-end regression harness for agent task success rates: 9 fixed tasks (file write, code repair, multi-step orchestration, restraint negative-scoring, policy-gate regression, read-and-summarize, document-authoring chain, cross-session memory recall, knowledge-base retrieval) run through the real isolated runtime path with deterministic file-assertion scoring, producing Markdown + JSON reports and a non-zero exit code for CI — regress tuning of nudge thresholds or prompts no longer relies on gut feeling.

```bash
dotnet run --project benchmarks/agent-eval          # run all tasks
dotnet run --project benchmarks/agent-eval -- --filter policy-guard   # policy-gate regression only
```

## 📄 Document Toolkit

The repo ships a standalone toolkit [`doc_toolkit/`](doc_toolkit/README.md): content extraction, format conversion and OCR for common document formats. Pure Python, fully offline.

```python
from doc_toolkit import default_toolkit as kit

kit.extract_text("report.docx")                     # one-step plain-text extraction
kit.convert("notes.md", "docx")                     # conversion between formats, structure preserved
kit.recognize("screenshot.png", structured=True)    # OCR: per-line text + confidence + boxes
kit.parse("scanned.pdf", ocr_fallback=True)         # scanned PDF via per-page OCR
```

- **Unified intermediate model (IR)**: parsers and renderers only talk to six block types (heading/paragraph/list/quote/code/divider). Adding a format is zero-intrusive — subclass `BaseParser`/`BaseRenderer` and register.
- **OCR**: RapidOCR (ONNX Runtime CPU, bundled models, fully offline), strong Chinese accuracy; blurry images get a confidence-based warning instead of a hard failure.
- **Explicit error taxonomy**: unsupported format / corrupted file / empty content all raise dedicated exceptions with readable messages.
- Verification scripts: `verify_e2e.py` (23 checks) and `verify_ocr.py` (9 checks). See [doc_toolkit/README.md](doc_toolkit/README.md).

## 📚 Design Documents

Architecture reviews, adjudications, and implementation plans are collected in [`haoyue_doc/`](haoyue_doc/README.md) (in Chinese), including:

- Comprehensive review & fix report (2026-10-31: workspace trust gate, real-path symlink fence, enforced coverage gate, SDK handshake and contract types, Linux CI and vulnerability blocking, giant-class split, IPC error envelope, event-queue backpressure, and more — 18 items with verification and known boundaries) (in Chinese)
- State concurrency, context boundaries, and atomicity risk review (with fix reconciliation)
- Workflow orchestration adjudication & TurnScope design
- Evolution engine blueprint review & landing design (E1-E4)
- Agent capability assessment report (G1-G7 gaps closed same-day: policy gate, parallel sub-agents, background tasks, semantic retrieval, facts layer, agent eval, bash audit & sandbox, multimodal output)
- Agent benchmarking report vs Doubao and WorkBuddy (four-dimension comparison plus the S1-S11 gap list and delivery batches)
- Cross-language contract governance (Contract First), test pyramid & coverage gate
- NLP & HCI optimization assessment, knowledge base optimization notes
- Model loading enhancement implementation plan (per-model load settings, auto-retry with CPU fallback, post-load inference self-check)
- Agent architecture four-component hardening plan (22 incremental items H-A~H-E, M-C/M-D, L-D, each implemented item reconciled)
- Local model loading deep-optimization report (multi-model residency, startup prewarm, load progress, metadata cache, idle reclamation)
- Local GGUF load & quantization optimization report (per-layer KV-head parsing fix for hybrid architectures + Flash Attention everywhere + measured Q4/Q5/Q8 comparison: nemotron decode +22%, long-context +45%, requantization buys no quality; reproducible via benchmarks/model-opt) (in Chinese)
- Module callability verification report (registration → loading → invocation end-to-end evidence; 873+13+153 tests at that baseline, current baseline 1453+27+662, 123 verification checks, CLI / daemon live calls, incl. the http-api connector self-healing fix)
- Desktop UI review — three-column layout & key bindings (22 findings across layout responsibility / dead keys / duplicate entries / capability gaps, ranked P1-P3, plus 14 batched recommendations and an item-by-item fix reconciliation: background task panel, local inference dashboard, routing & failover, workspace config, agent expert settings, settings search and offline read-only)
- Full-chain closure review report (2026-11-03: 32 built-in tools + ComputerUse 8 / NetworkOps extensions + 60+ MCP tools, image generation, doc_render, and all 54 desktop components verified end-to-end across "config → registration → gating → call → artifact → delivery"; of 4 external breakpoints, the local model path and disabled MCP git were fixed as authorized, leaving ark account arrears, speech key, and video enablement pending external resources — see [`docs/审查报告-全链路闭环-20261103.md`](docs/审查报告-全链路闭环-20261103.md))
- Desktop UI functions & buttons audit (2026-12-19: full static wiring check across 74 components / 467 buttons / 643 event bindings, plus emit consumption for 57 components, IPC channels and the 150-method daemon contract; typecheck, 601 desktop tests (2026-12-19 baseline) and the component line-budget guard all pass, and one date-dependent unit test was fixed — see [`docs/核查报告-UI功能与按键-20261219.md`](docs/核查报告-UI功能与按键-20261219.md), in Chinese)
- Call-chain closure fixes (2026-11-13: contract `handshake` and dispatch alias, connector workspace overrides and `minRuntimeVersion` gate, extension partial-registration rollback, outbound-tool declarations for offline connectors, headless-browser endpoint fallback for newer Edge; verified with 1429 runtime / 27 CLI / 409 desktop cases — see [CHANGELOG.md](CHANGELOG.md))
- Desktop Doubao-style visual layer (2026-12-01: accent, rail, canvas, conversation column, and composer rebuilt as one layer; welcome page plus extensions and settings share the same tokens; the layer is separately revertible and dark / follow-system derive from one token set — see the "Interface" section of CHANGELOG and [`haoyue_doc/桌面端豆包视觉层-2026-12-01.md`](haoyue_doc/桌面端豆包视觉层-2026-12-01.md))
- Local-model no-output diagnosis & fix (three root causes behind "the desktop sends a message and gets no reply": memory consolidation stealing VRAM, a 152s cold load with no progress feedback, and multi-client broadcasts sharing one JSON node; adds the daemon.log observability channel and two-client packaged verification)
- ProviderManager concurrency and parameter review

Major technical decisions are documented as [ADRs (Architecture Decision Records)](haoyue_doc/adr/README.md) (11 backfilled so far), and every built-in tool and official skill has a [Runbook](haoyue_doc/runbooks/README.md) (enforced by guard tests).

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 👤 Author

**Laogao (老高)** · QQ: 846193

---

**Haoyue** - A self-reflecting, local-first AI Agent platform.
