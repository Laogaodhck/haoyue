using Microsoft.Extensions.DependencyInjection;
using Haoyue.Runtime.Agents;
using Haoyue.Runtime.Configuration;
using Haoyue.Runtime.Coordination;
using Haoyue.Runtime.Data;
using Haoyue.Runtime.Events;
using Haoyue.Runtime.Experts;
using Haoyue.Runtime.Extensions;
using Haoyue.Runtime.Mcp;
using Haoyue.Runtime.Prompts;
using Haoyue.Runtime.Providers;
using Haoyue.Runtime.Projects;
using Haoyue.Runtime.Scheduling;
using Haoyue.Runtime.Sessions;
using Haoyue.Runtime.Skills;
using Haoyue.Runtime.Tools;
using Haoyue.Runtime.Tools.Builtin;
using Haoyue.Runtime.Verification;
using Haoyue.Runtime.Workspaces;

namespace Haoyue.Runtime;

/// <summary>
/// Composition root and facade of the Haoyue runtime. Every front end
/// (CLI today; GUI / Web / daemon clients tomorrow) drives the runtime through this type.
/// </summary>
public sealed class HaoyueRuntime : IAsyncDisposable, IDisposable
{
    private readonly ServiceProvider _services;

    public WorkspaceInfo Workspace { get; private set; }

    public IConfigStore ConfigStore => _services.GetRequiredService<IConfigStore>();
    public IEventBus Events => _services.GetRequiredService<IEventBus>();
    public IPromptProvider Prompts => _services.GetRequiredService<IPromptProvider>();
    public IPromptRegistry PromptRegistry => _services.GetRequiredService<IPromptRegistry>();
    public IModelRegistry Models => _services.GetRequiredService<IModelRegistry>();
    public IProviderManager Providers => _services.GetRequiredService<IProviderManager>();
    public IUsageTracker Usage => _services.GetRequiredService<IUsageTracker>();
    public IHealthChecker Health => _services.GetRequiredService<IHealthChecker>();
    public IToolRegistry Tools => _services.GetRequiredService<IToolRegistry>();
    public IWorkspaceManager Workspaces => _services.GetRequiredService<IWorkspaceManager>();
    public IWorkspaceTrustStore WorkspaceTrust => _services.GetRequiredService<IWorkspaceTrustStore>();
    public ISessionStore Sessions => _services.GetRequiredService<ISessionStore>();
    public IProjectStore Projects => _services.GetRequiredService<IProjectStore>();
    public IScheduleStore Schedules => _services.GetRequiredService<IScheduleStore>();
    public HaoyueDatabase Database => _services.GetRequiredService<HaoyueDatabase>();
    public LocalModelCache LocalModels => _services.GetRequiredService<LocalModelCache>();
    public KnowledgeStore Knowledge => _services.GetRequiredService<KnowledgeStore>();
    public KnowledgeSemanticIndex SemanticIndex => _services.GetRequiredService<KnowledgeSemanticIndex>();
    public SkillManager Skills => _services.GetRequiredService<SkillManager>();
    public ExtensionManager Extensions { get; } = ExtensionManager.CreateDefault();
    public IMcpManager Mcp => _services.GetRequiredService<IMcpManager>();
    public Agent Agent => _services.GetRequiredService<Agent>();
    /// <summary>子任务委派（单任务 / 批量）；智能体团体复用同一委派链路与共享黑板。</summary>
    public IAgentDelegator Delegator => _services.GetRequiredService<IAgentDelegator>();
    /// <summary>Per-runtime undo ledger registry; the daemon overrides this with a
    /// process-wide instance shared across isolated turn runtimes.</summary>
    public TurnUndoRegistry UndoRegistry => _services.GetRequiredService<TurnUndoRegistry>();
    /// <summary>「本次允许」审批登记簿；daemon 同样以进程级共享实例覆盖，
    /// 让 agent.respondApproval RPC 能响应任意隔离回合运行时里的挂起审批。</summary>
    public ApprovalRegistry Approvals => _services.GetRequiredService<ApprovalRegistry>();

    private HaoyueRuntime(ServiceProvider services, WorkspaceInfo workspace)
    {
        _services = services;
        Workspace = workspace;
    }

    public static HaoyueRuntime Create(string? startDirectory = null)
        => CreateCore(startDirectory, null);

    /// <summary>
    /// Creates an isolated runtime for one concurrent agent turn. The daemon uses one
    /// instance per task so workspace prompts, skills, MCP registrations and event
    /// subscriptions cannot leak between tasks. Public since benchmark harnesses and
    /// external embedders run turns through the same pathway.
    /// </summary>
    public static HaoyueRuntime CreateIsolated(
        WorkspaceInfo workspace,
        IFileLockCoordinator? coordinator = null,
        string? turnOwner = null,
        Action<IServiceCollection>? configureServices = null)
    {
        HaoyuePaths.EnsureCreated();

        var serviceCollection = new ServiceCollection()
            .AddHaoyueRuntime(coordinator, turnOwner);
        // Lets the daemon inject process-wide shared infrastructure (HttpClient
        // pool, circuit breaker) before per-turn state is added.
        configureServices?.Invoke(serviceCollection);
        var services = serviceCollection.BuildServiceProvider();
        var runtime = new HaoyueRuntime(services, workspace);
        runtime.Prompts.SetWorkspaceRoot(workspace.IsGlobal ? null : workspace.PromptsDir);
        runtime.Skills.Attach(workspace);
        runtime.RegisterBasePromptContributions();
        runtime.RegisterBuiltinTools();
        return runtime;
    }

    internal static HaoyueRuntime Create(
        string startDirectory,
        IConfigStore configStore,
        string? databaseFile = null,
        IHealthChecker? healthChecker = null,
        IWorkspaceTrustStore? workspaceTrust = null)
        => CreateCore(startDirectory, services =>
        {
            services.AddSingleton(configStore);
            if (databaseFile is not null)
                services.AddSingleton(new HaoyueDatabase(databaseFile));
            if (healthChecker is not null)
                services.AddSingleton(healthChecker);
            // Tests point trust at a temp file so daemon trust calls never touch the
            // real ~/.haoyue/trusted-workspaces.json.
            if (workspaceTrust is not null)
                services.AddSingleton(workspaceTrust);
        });

    private static HaoyueRuntime CreateCore(
        string? startDirectory,
        Action<IServiceCollection>? configureServices)
    {
        HaoyuePaths.EnsureCreated();

        var serviceCollection = new ServiceCollection().AddHaoyueRuntime();
        configureServices?.Invoke(serviceCollection);
        var services = serviceCollection.BuildServiceProvider();
        var workspace = services.GetRequiredService<IWorkspaceManager>().Detect(startDirectory);

        var runtime = new HaoyueRuntime(services, workspace);
        runtime.Prompts.SetWorkspaceRoot(workspace.PromptsDir);
        runtime.Skills.Attach(workspace);
        runtime.RegisterBasePromptContributions();
        runtime.RegisterBuiltinTools();
        return runtime;
    }

    /// <summary>Re-detects the workspace (used after directory changes or init).</summary>
    public void RefreshWorkspace(string? startDirectory = null)
    {
        Workspace = Workspaces.Detect(startDirectory ?? Directory.GetCurrentDirectory());
        Prompts.SetWorkspaceRoot(Workspace.PromptsDir);
        Skills.Attach(Workspace);
    }

    public Task<IReadOnlyList<McpServerStatus>> ConnectMcpAsync(CancellationToken ct) =>
        Mcp.ConnectAllAsync(Workspace, ct);

    /// <summary>
    /// Records (or revokes) the user's trust for a workspace. When the change targets the
    /// active workspace the runtime reloads it immediately, so a revoked workspace loses
    /// its config/MCP servers on the next turn.
    /// </summary>
    public WorkspaceInfo ApplyWorkspaceTrust(string path, bool trusted)
    {
        if (trusted) WorkspaceTrust.Trust(path);
        else WorkspaceTrust.Untrust(path);
        var same = string.Equals(
            Path.GetFullPath(Workspace.Root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
            Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
            OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);
        if (same) RefreshWorkspace(path);
        return Workspace;
    }

    private void RegisterBasePromptContributions()
    {
        var registry = PromptRegistry;
        var prompts = Prompts;
        var configStore = ConfigStore;

        // Main system prompt — key configurable, overridable per workspace.
        registry.Register(new PromptContribution("system", PromptSlot.System, (ctx, _) =>
        {
            if (ctx.Variables.TryGetValue("scope", out var scope) && scope == "global")
                return ValueTask.FromResult(prompts.TryGet("system/global"));

            var defaultKey = ctx.WorkspaceConfig?.SystemPrompt ?? configStore.Config.Agent.SystemPrompt;
            return ValueTask.FromResult(prompts.TryGet(defaultKey));
        }));

        // Personality is a small, swappable voice layer. It never changes tool authority.
        registry.Register(new PromptContribution("personality", PromptSlot.System, (ctx, _) =>
        {
            var personality = ctx.Variables.TryGetValue("personality", out var value) && !string.IsNullOrWhiteSpace(value)
                ? value
                : "pragmatic";
            return ValueTask.FromResult(prompts.TryGet($"personality/{personality}"));
        }));

        // Reply-language contract: the model detects the source language of each user
        // message and replies in the configured target language (auto follows the OS
        // UI language). Kept next to personality so both user-facing voice layers sit
        // after the workspace-overridable system prompt.
        registry.Register(new PromptContribution("output-language", PromptSlot.System, (ctx, _) =>
        {
            var language = OutputLanguage.Resolve(ctx.WorkspaceConfig, configStore.Config.Agent);
            return ValueTask.FromResult<string?>(OutputLanguage.BuildInstruction(language));
        }));

        // Model capabilities are part of the runtime contract, not an assumption the model
        // must infer from its name. Keep this after the user-configurable system prompt so a
        // workspace override cannot accidentally make a declared vision model deny image input.
        registry.Register(new PromptContribution("model-capabilities", PromptSlot.System, (ctx, _) =>
        {
            var vision = ctx.Variables.TryGetValue("vision", out var visionValue)
                && bool.TryParse(visionValue, out var supportsVision)
                && supportsVision;
            var imageOutput = ctx.Variables.TryGetValue("image", out var imageValue)
                && bool.TryParse(imageValue, out var supportsImageOutput)
                && supportsImageOutput;
            return ValueTask.FromResult<string?>(PromptVariables.BuildCapabilityInstruction(vision, imageOutput));
        }));

        // Collaboration mode supplies the behavioral contract for plan/readonly/auto runs.
        registry.Register(new PromptContribution("collaboration-mode", PromptSlot.System, (ctx, _) =>
        {
            var mode = ctx.Variables.TryGetValue("mode", out var modeValue) ? modeValue : "edit";
            var key = mode switch
            {
                "plan" => "system/planner",
                "readonly" => "system/readonly",
                "auto" => "system/auto",
                _ => null,
            };
            return ValueTask.FromResult(key is null ? null : prompts.TryGet(key));
        }));

        // Permission context is runtime state, not a model assumption. It tells the model
        // what authority it has before it can make a dangerous or disallowed tool call.
        registry.Register(new PromptContribution("permissions", PromptSlot.System, (ctx, _) =>
            ValueTask.FromResult(prompts.TryGet("system/permissions"))));

        // Developer prompts per detected project kind (dotnet, node, python, rust, unity, vue…).
        registry.Register(new PromptContribution("developer", PromptSlot.Developer, (ctx, _) =>
        {
            var parts = ctx.ProjectKinds
                .Select(kind => prompts.TryGet($"developer/{kind}"))
                .Where(text => !string.IsNullOrWhiteSpace(text))
                .Select(text => text!.Trim())
                .ToList();
            return ValueTask.FromResult<string?>(parts.Count == 0 ? null : string.Join("\n\n", parts));
        }));

        // Repository instructions (AGENTS.md) are injected as bounded, user-authored context.
        // The global RulesEnabled switch lets users turn rule-file injection off entirely.
        registry.Register(new PromptContribution("agents-md", PromptSlot.Workspace, DegradeRank: 10, Resolver: (ctx, _) =>
        {
            if (!configStore.Config.Agent.RulesEnabled) return ValueTask.FromResult<string?>(null);
            if (!ctx.Variables.TryGetValue("agents_md", out var agentsMd) || string.IsNullOrWhiteSpace(agentsMd))
                return ValueTask.FromResult<string?>(null);
            return ValueTask.FromResult(prompts.TryGet("builtin/agents_md"));
        }));

        // 结构化规则（设置中启用的优先级规则）：作为 Workspace 稳定槽注入，
        // 不随技能触发集或当前问题变化。每回合重新读取规则文件，保存后下一回合生效。
        registry.Register(new PromptContribution("workspace-rules", PromptSlot.Workspace, DegradeRank: 10, Resolver: (ctx, _) =>
        {
            if (ctx.Workspace is not { } workspace) return ValueTask.FromResult<string?>(null);
            var effective = ManagedRulesStore.Effective(workspace);
            if (effective.Count == 0) return ValueTask.FromResult<string?>(null);
            var rendered = ManagedRulesStore.RenderEffectiveText(workspace);
            var text = "\n\n## 工作区规则（设置中启用，按优先级排序）\n\n"
                + ContextPlanner.FitInjectedText(rendered, ctx.InjectedBudget, label: "rules.json");
            return ValueTask.FromResult<string?>(text);
        }));

        // 专家模式身份设定：会话固定，放在 System 稳定槽（此前拼在提示词最尾部，
        // 技能一变化就会一起失效；现在随稳定前缀一起复用 KV / prompt cache）。
        registry.Register(new PromptContribution("expert-mode", PromptSlot.System, DegradeRank: 10, Resolver: (ctx, _) =>
        {
            var expertId = ctx.Variables.TryGetValue("expert_id", out var id) ? id : null;
            var expert = ExpertCatalog.Find(expertId);
            if (expert is null) return ValueTask.FromResult<string?>(null);
            return ValueTask.FromResult<string?>($"""

## 专家模式

你现在以「{expert.Avatar} {expert.Name}（{expert.Id}）」的专家身份与用户协作，该身份优先于默认人格。
以下是此专家的角色设定与工作准则：

{expert.Prompt.Trim()}
""");
        }));

        // Workspace memory (MEMORY.md), injected through the builtin/memory template.
        // Manual mode appends a read-only contract so the user stays the sole editor.
        registry.Register(new PromptContribution("memory", PromptSlot.Memory, DegradeRank: 10, Resolver: (ctx, _) =>
        {
            if (!ctx.Variables.TryGetValue("memory", out var memory) || string.IsNullOrWhiteSpace(memory))
                return ValueTask.FromResult<string?>(null);
            var template = prompts.TryGet("builtin/memory") ?? memory;
            if (MemoryMode.Normalize(configStore.Config.Agent.MemoryMode) == MemoryMode.Manual)
                template += "\n\n当前记忆处于手动管理模式：请把 MEMORY.md 当作只读上下文，不要主动改写或删除其中内容；仅当用户明确要求记录某条信息时，才以追加方式补充简短条目。";
            return ValueTask.FromResult<string?>(template);
        }));

        // Knowledge base contract — the tools are self-describing, but the model also
        // needs the behavioral rules: when to consult and when to persist.
        registry.Register(new PromptContribution("knowledge", PromptSlot.Memory, (_, _) =>
            ValueTask.FromResult<string?>(prompts.TryGet("builtin/knowledge")), DegradeRank: 40));

        // 记忆分层·项目事实层（FactsStore）：带来源/置信度/过期时间的短句事实。
        // 按当前用户消息本身（current_input，而非含旧话题的多轮技能窗口）取 top-K；
        // 用户明确给出的事实（source=user）保底带上，选中集回写使用信号供衰减用。
        // 放在 Turn 动态槽（Skill 之后）：事实随问题变化只会让尾部重新 prefill，
        // 稳定前缀（系统指令 + 工具 schema + MEMORY.md + 技能目录）保持命中缓存。
        registry.Register(new PromptContribution("project-facts", PromptSlot.Turn, DegradeRank: 11, Resolver: (ctx, _) =>
        {
            if (ctx.WorkspaceRoot is null) return ValueTask.FromResult<string?>(null);
            FactsStore.FactSelection selection;
            try
            {
                var query = ctx.Variables.TryGetValue("current_input", out var current) && !string.IsNullOrWhiteSpace(current)
                    ? current
                    : ctx.Variables.TryGetValue("user_message", out var message) ? message : null;
                selection = new FactsStore().SelectForInjection(
                    ctx.WorkspaceRoot,
                    query,
                    configStore.Config.Agent.FactsInjectTopK);
            }
            catch (Exception)
            {
                return ValueTask.FromResult<string?>(null);
            }
            if (selection.Facts.Count == 0) return ValueTask.FromResult<string?>(null);
            // M-D: 按置信度→新者优先排序；同主题的多条事实（自动仲裁未覆盖的残余冲突）
            // 从第二条起显式标注冲突与采信顺序——模型不再靠猜，也知道可以先问用户。
            var ordered = selection.Facts
                .OrderByDescending(f => f.Confidence)
                .ThenByDescending(f => f.CreatedAt)
                .ToList();
            var seenTopics = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var lines = ordered
                .Select(f =>
                {
                    var topic = f.Topic ?? "general";
                    var conflicting = !seenTopics.Add(topic);
                    return $"- [{topic}] ({f.Source}, 置信度 {f.Confidence:0.0}{(f.Confidence < 0.7 ? "，待确认" : "")}"
                        + (f.DenialCount > 0 ? $", 已被否认 {f.DenialCount} 次" : "") + ")"
                        + (conflicting ? " ⚠ 与同主题更高优先级的事实冲突，采信前请先向用户确认" : "")
                        + $" {f.Content}";
                })
                .ToList();
            // 只带了 top-K 就必须说明还剩多少、怎么取——否则模型会把缺省当成「没有相关事实」。
            var omitted = selection.ActiveTotal - ordered.Count;
            var tail = omitted > 0
                ? $"\n\n本次按相关性只带入了 {ordered.Count}/{selection.ActiveTotal} 条事实，另有 {omitted} 条未注入；"
                  + "需要时用 fact_search 按关键词取，切勿把这里的缺省当成「事实层是空的」。"
                : "\n\n以上为自动沉淀的项目事实：置信度低（待确认）的条目使用前请先核实；与当前任务无关的事实可忽略。";
            var text = "## 项目事实（自动沉淀，带来源与置信度）\n"
                + string.Join("\n", lines)
                + tail
                + "\n需要沉淀新事实时使用 fact_save 工具。";
            return ValueTask.FromResult<string?>(prompts.TryGet("builtin/facts") is { } template
                ? template.Replace("{{facts}}", string.Join("\n", lines) + tail)
                : text);
        }));
    }

    private void RegisterBuiltinTools()
    {
        var prompts = Prompts;
        // PDF 导入桥（4.2）：知识导入的 .pdf 提取经 doc_toolkit 子进程完成。委托延迟
        // 读配置（配置热更新后取最新值）；桥缺失（无 Python/doc_toolkit）时由
        // KnowledgeImport 对 .pdf 报明确错误，而不是「请先转为文本」的含糊路径。
        KnowledgeImport.PdfTextExtractor = path =>
            Haoyue.Runtime.Tools.Builtin.DocToolkitBridge.ExtractText(path, ConfigStore.Config.DocRender);
        foreach (var tool in new ITool[]
                 {
                     new PlanTool(prompts),
                     new MemorySaveTool(prompts),
                     new ReadFileTool(prompts),
                     new WriteFileTool(prompts),
                     new EditFileTool(prompts),
                     new ListDirTool(prompts),
                     new GlobTool(prompts),
                     new GrepTool(prompts),
                     new BashTool(prompts),
                     new TerminalTool(prompts),
                     new WebSearchTool(prompts),
                     new WebFetchTool(prompts, _services.GetRequiredService<IConfigStore>()),
                     new BrowserTool(prompts, _services.GetRequiredService<IConfigStore>()),
                     new CaptureScreenTool(prompts),
                     new KnowledgeSearchTool(
                         Knowledge,
                         _services.GetRequiredService<KnowledgeSemanticIndex>(),
                         _services.GetRequiredService<IConfigStore>(),
                         prompts),
                     new KnowledgeSaveTool(Knowledge, prompts),
                     new KnowledgeForgetTool(Knowledge, prompts),
                     new DelegateTool(prompts, _services.GetRequiredService<IAgentDelegator>()),
                     new DelegateTasksTool(prompts, _services.GetRequiredService<IAgentDelegator>()),
                     new BlackboardWriteTool(prompts),
                     new BlackboardReadTool(prompts),
                     new FactSaveTool(prompts),
                     new FactSearchTool(prompts),
                     new FactForgetTool(prompts),
                     new ImageGenTool(
                         prompts,
                         _services.GetRequiredService<IConfigStore>(),
                         _services.GetRequiredService<ILlmHttpFactory>()),
                     new ImageEditTool(
                         prompts,
                         _services.GetRequiredService<IConfigStore>(),
                         _services.GetRequiredService<ILlmHttpFactory>()),
                     new VideoGenTool(
                         prompts,
                         _services.GetRequiredService<IConfigStore>(),
                         _services.GetRequiredService<ILlmHttpFactory>()),
                     new VideoStatusTool(
                         prompts,
                         _services.GetRequiredService<IConfigStore>(),
                         _services.GetRequiredService<ILlmHttpFactory>()),
                     new SpeechToTextTool(prompts, _services.GetRequiredService<IConfigStore>()),
                     new TextToSpeechTool(prompts, _services.GetRequiredService<IConfigStore>()),
                     new DocRenderTool(prompts, _services.GetRequiredService<IConfigStore>()),
                     new DeclareSkillTool(_services.GetRequiredService<ISkillManager>(), prompts),
                     new McpToolSearchTool(prompts, Tools),
                 })
            Tools.Register(tool);

        Extensions.InitializeAll(this);
    }

    public async ValueTask DisposeAsync()
    {
        await Extensions.DisposeAsync().ConfigureAwait(false);
        await Mcp.DisposeAsync().ConfigureAwait(false);
        await _services.DisposeAsync().ConfigureAwait(false);
    }


    /// <summary>
    /// 同步宿主的兜底入口（仅测试与 using 语句在用；daemon 走 DisposeAsync）。
    /// 释放全程在线程池执行：宿主带 SynchronizationContext 时同步阻塞等待会死锁，
    /// 而这里释放的句柄没有线程亲和性，换线程是安全的。
    /// </summary>
    public void Dispose() => Task.Run(() => DisposeAsync().AsTask()).GetAwaiter().GetResult();
}

public static class RuntimeServiceCollectionExtensions
{
    public static IServiceCollection AddHaoyueRuntime(
        this IServiceCollection services,
        IFileLockCoordinator? coordinator = null,
        string? turnOwner = null)
    {
        // Event journal: key lifecycle/tool/provider events persist to SQLite so
        // clients can query and replay them after a restart. Streaming noise
        // stays memory-only.
        services.AddSingleton<IEventBus>(sp => new JournaledEventBus(
            new EventBus(), sp.GetRequiredService<HaoyueDatabase>()));
        services.AddSingleton<IConfigStore>(_ => new ConfigStore());
        services.AddSingleton<IPromptProvider>(_ => new FilePromptProvider());
        services.AddSingleton<IPromptRegistry, PromptRegistry>();
        services.AddSingleton<PromptComposer>();

        services.AddSingleton<ILlmHttpFactory, LlmHttpFactory>();
        // CLI 等进程内宿主没有 daemon 的进度桥接，这里把加载进度发到自己的事件总线，
        // 否则本地权重冷加载的一两分钟内状态行毫无变化。daemon 会用共享实例覆盖本
        // 注册（每个回合的隔离 runtime 都这样做），所以不会与桥接重复上报。
        services.AddSingleton<LocalModelCache>(sp =>
        {
            var cache = new LocalModelCache();
            var bus = sp.GetRequiredService<IEventBus>();
            cache.LoadProgressObserved += progress => bus.Publish(new ModelLoadProgressEvent(
                System.IO.Path.GetFileName(progress.ModelPath),
                progress.Phase.ToString(),
                progress.Percent,
                progress.ElapsedMs,
                progress.EstimatedRemainingMs,
                progress.Message));
            return cache;
        });
        services.AddSingleton<ILlmClient, OpenAiCompatibleClient>();
        services.AddSingleton<ILlmClient, AnthropicClient>();
        services.AddSingleton<ILlmClient, LocalLlmClient>();
        services.AddSingleton<ILlmClientFactory, LlmClientFactory>();
        services.AddSingleton<IModelRegistry, ModelRegistry>();
        services.AddSingleton<IUsageTracker>(sp => new UsageTracker(sp.GetRequiredService<IEventBus>()));
        services.AddSingleton<IHealthChecker, HealthChecker>();
        // Resolvable breaker so every runtime has one; the daemon overrides this
        // registration with a process-wide instance shared across turn runtimes.
        // Factory form keeps thresholds live across config reloads.
        services.AddSingleton<CircuitBreaker>(sp =>
            new CircuitBreaker(() => sp.GetRequiredService<IConfigStore>().Config.Routing.Retry));
        services.AddSingleton<IProviderManager, ProviderManager>();

        services.AddSingleton<IToolRegistry, ToolRegistry>();
        services.AddSingleton<IWorkspaceTrustStore, WorkspaceTrustStore>();
        // The manager must share the resolved trust store: a second default instance would
        // read the real ~/.haoyue file even when a caller (tests) injected another store.
        services.AddSingleton<IWorkspaceManager>(provider =>
            new WorkspaceManager(provider.GetRequiredService<IWorkspaceTrustStore>()));
        services.AddSingleton<HaoyueDatabase>();
        // H-E: per-model token 估算校准系数的持久化（ProviderManager 写、Agent 读）。
        services.AddSingleton<Data.ModelTokenStats>();
        services.AddSingleton<KnowledgeStore>();
        services.AddSingleton<KnowledgeSemanticIndex>();
        services.AddSingleton<ISessionStore, SessionStore>();
        services.AddSingleton<IProjectStore, ProjectStore>();
        services.AddSingleton<IScheduleStore, ScheduleStore>();
        services.AddSingleton<IVerifier, BuildVerifier>();
        services.AddSingleton(sp => new SkillManager(
            sp.GetRequiredService<IConfigStore>(),
            sp.GetRequiredService<IPromptRegistry>()));
        services.AddSingleton<ISkillManager>(sp => sp.GetRequiredService<SkillManager>());
        services.AddSingleton<IMcpManager, McpManager>();
        // Central file write-lock coordinator shared by all concurrent turns in the
        // daemon; single-turn (CLI) runtimes fall back to the no-op implementation.
        services.AddSingleton<IFileLockCoordinator>(coordinator ?? new NoopFileLockCoordinator());
        services.AddSingleton(new FileLockScope(turnOwner ?? ""));
        services.AddSingleton<Haoyue.Runtime.Tools.IToolExecutionPolicy, Haoyue.Runtime.Tools.ToolExecutionPolicy>();
        services.AddSingleton<IAgentDelegator, AgentDelegator>();
        services.AddSingleton<TurnUndoRegistry>();
        services.AddSingleton<ApprovalRegistry>();
        services.AddSingleton<Agent>();
        return services;
    }
}
