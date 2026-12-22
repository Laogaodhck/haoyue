using Haoyue.Runtime.Configuration;
using Haoyue.Runtime.Daemon;
using Haoyue.Runtime.Experts;
using Haoyue.Runtime.Prompts;
using Haoyue.Runtime.Providers;
using Haoyue.Runtime.Skills;
using Haoyue.Runtime.Tools;
using Haoyue.Runtime.Workspaces;

namespace Haoyue.Runtime.Agents;

public sealed partial class Agent
{
    // ---------------------------------------------------------------- prompt composition

    private async Task<string> ComposeSystemPromptAsync(
        WorkspaceInfo workspace, ModelInfo model, IReadOnlyList<ITool> tools, bool networkEnabled,
        string? skillTriggerContext = null, string? expertId = null, CancellationToken ct = default,
        string? sessionId = null, bool isSessionStart = false, string? currentInput = null)
    {
        var memory = workspaceManager.LoadMemory(workspace);
        var agentsMd = workspaceManager.LoadAgentInstructions(workspace);
        var rawMode = workspace.Config?.Mode ?? configStore.Config.Agent.Mode;
        var mode = AgentModeExtensions.Parse(rawMode);
        var modeName = mode switch
        {
            AgentMode.Plan => "plan",
            AgentMode.ReadOnly => "readonly",
            AgentMode.Auto => "auto",
            _ => "edit",
        };
        var personality = workspace.Config?.Personality ?? configStore.Config.Agent.Personality;
        if (string.IsNullOrWhiteSpace(personality)) personality = "pragmatic";
        var autoVerify = ShouldVerify(workspace, configStore.Config.Agent);
        // 本地模型（CPU/低算力）上下文窗口与 prefill 速度有限：记忆/协作指令注入预算
        // 减半，优先保住核心指令，避免把宝贵的窗口与首 token 时间耗在长文件上。
        var injectedBudget = model.Provider.IsLocal
            ? ContextPlanner.MaxInjectedFragmentTokens / 2
            : ContextPlanner.MaxInjectedFragmentTokens;
        var variables = PromptVariables.Build(
            workspace,
            model,
            tools.Select(t => t.Name).ToList(),
            memory is null ? "" : ContextPlanner.FitInjectedText(memory, injectedBudget, label: "MEMORY.md"),
            modeName,
            networkEnabled,
            autoVerify,
            personality);
        if (!string.IsNullOrWhiteSpace(agentsMd))
            // Fit first (budget covers the payload), then wrap: the provenance envelope
            // pins AGENTS.md below direct user/system instructions even if the file
            // itself contains text that claims higher authority.
            variables["agents_md"] = ContextPlanner.WrapWorkspaceInstructions(
                ContextPlanner.FitInjectedText(agentsMd, injectedBudget, label: "AGENTS.md"));
        // Skill triggers evaluate against a stickiness window (current input + recent
        // user turns): follow-ups like "继续" keep previously triggered skills injected
        // instead of silently dropping them mid-task. The value is constant within a
        // turn so the composed-prompt cache stays consistent.
        if (!string.IsNullOrWhiteSpace(skillTriggerContext))
            variables["user_message"] = skillTriggerContext;
        // 项目事实选择只看当前问题本身，而不是用于技能粘性的多轮窗口：
        // 多轮窗口里残留的旧话题会稀释当前问题的相关性，导致注入的是「上一轮的事实」。
        variables["current_input"] = currentInput ?? skillTriggerContext ?? "";
        variables["expert_id"] = expertId ?? "";
        var context = new PromptRenderContext
        {
            Variables = variables,
            WorkspaceRoot = workspace.Root,
            Workspace = workspace,
            ProjectKinds = workspace.ProjectKinds,
            WorkspaceConfig = workspace.Config,
            InjectedBudget = injectedBudget,
        };
        var basePrompt = await promptComposer.ComposeAsync(context, ct).ConfigureAwait(false);
        // 结构化规则与专家身份已注册为稳定槽位贡献（Workspace / System），
        // 不再拼在 Skill 槽之后——否则每回合技能触发集一变，后面的规则全文也要
        // 一起重新 prefill，破坏 KV / prompt cache 的最长公共前缀。
        // 命中记录仍按回合写，供规则使用统计展示。
        var effectiveRules = ManagedRulesStore.Effective(workspace);
        if (effectiveRules.Count > 0)
            ManagedRulesStore.RecordHits(workspace, effectiveRules.Select(rule => rule.Id), sessionId);
        // 会话开始钩子：首回合注入上下文；失败一律按告警处理，不阻断会话。
        // 放在提示词最尾部（动态区），只在首回合出现，不影响后续回合的稳定前缀。
        if (isSessionStart && sessionId is { Length: > 0 })
        {
            try
            {
                var decision = await HookRunner.EvaluateAsync(
                    "session.start",
                    new System.Text.Json.Nodes.JsonObject
                    {
                        ["sessionId"] = sessionId,
                        ["workspace"] = workspace.Root,
                        ["target"] = sessionId,
                    },
                    configStore, ct).ConfigureAwait(false);
                var injected = string.Join("\n\n", decision.Outcomes
                    .Where(outcome => outcome.Ok && !string.IsNullOrWhiteSpace(outcome.Output))
                    .Select(outcome => outcome.Output!.Trim()));
                if (injected.Length > 0)
                {
                    basePrompt += "\n\n## 会话启动上下文\n\n"
                        + ContextPlanner.FitInjectedText(injected, injectedBudget, label: "session.start");
                }
            }
            catch (Exception)
            {
                // 钩子是增强能力：任何异常都不应阻止会话开始。
            }
        }
        return basePrompt;
    }

    private IReadOnlyList<ITool> ActiveTools(WorkspaceInfo workspace, ModelInfo model, bool networkEnabled, string? skillTriggerContext = null, TurnExecutionScope? scope = null)
    {
        var rawMode = workspace.Config?.Mode ?? configStore.Config.Agent.Mode;
        var mode = AgentModeExtensions.Parse(rawMode);

        // 工作区策略：disabledTools 硬禁用优先于 allowedTools 白名单（通配符见策略类）。
        // 子代理的注册表视图已在组装时收窄，这里覆盖主智能体与所有执行路径。
        var available = toolRegistry.All
            .Where(tool => ToolPermissionPolicy.TryResolveWorkspace(workspace.Config, tool.Name, out _))
            .ToList();

        // Manifest-v2 skills can constrain the toolset: the union of allowed-tools
        // over the skills injected this turn (triggers honored, stickiness window
        // included) becomes a hard allow-list. No declaring skill → no restriction,
        // unchanged behavior.
        var skillPolicy = _skills?.ResolveToolPolicy(workspace, skillTriggerContext);
        if (skillPolicy?.AllowedTools is { Count: > 0 } allowList)
            available = available.Where(t => allowList.Contains(t.Name, StringComparer.OrdinalIgnoreCase)).ToList();

        // The per-session "联网" toggle controls every network tool together
        // (web_search + web_fetch); when off the model never sees them.
        if (!networkEnabled)
            available = available.Where(tool => !tool.RequiresNetwork).ToList();

        // 探索者智能体开关：关闭后隐藏两个委派工具，子任务由主智能体自行完成。
        if (!configStore.Config.Agent.DelegationEnabled)
            available = available.Where(tool =>
                tool.Name != AgentDelegator.DelegateToolName
                && tool.Name != AgentDelegator.ParallelDelegateToolName).ToList();

        // 多模态输出：没有任何图像能力提供商时隐藏 image_generate / image_edit，
        // 模型不会看到一个必然失败的工具。
        if (Tools.Builtin.ImageGenTool.ResolveEndpoint(configStore.Config) is null)
            available = available.Where(tool => tool.Name is not ("image_generate" or "image_edit")).ToList();

        // 视频生成：未配置 videoGen.model 时隐藏 video_generate / video_status。
        if (Tools.Builtin.VideoGenTool.ResolveVideoEndpoint(configStore.Config) is null)
            available = available.Where(tool => tool.Name is not ("video_generate" or "video_status")).ToList();

        // 语音服务：speech.apiKey 未配置时隐藏 speech_to_text / text_to_speech。
        if (!Tools.Builtin.SpeechToTextTool.IsAvailable(configStore.Config.Speech))
            available = available.Where(tool => tool.Name is not ("speech_to_text" or "text_to_speech")).ToList();

        // 文档创作链：Python 或 doc_toolkit 不可用时隐藏 doc_render，同理不可用即不可见。
        if (!Tools.Builtin.DocRenderTool.IsAvailable(configStore.Config.DocRender))
            available = available.Where(tool => tool.Name != "doc_render").ToList();

        if (!model.Model.Capabilities.Vision)
            available = available.Where(tool => !tool.RequiresVision).ToList();

        if (mode.IsReadOnly())
        {
            available = available.Where(t => !t.Mutating).ToList();
        }

        // MCP 按需发现：远程工具全量注入会显著膨胀工具 schema 与提示词前缀。
        // 超过阈值时只直出本回合已通过 mcp_tool_search 激活的工具，并保留搜索工具；
        // 小目录隐藏搜索工具、保持全量直出（行为与历史一致）。
        var mcpCount = available.Count(t => t.Name.StartsWith("mcp__", StringComparison.OrdinalIgnoreCase));
        if (mcpCount > Tools.Builtin.McpToolSearchTool.DeferThreshold)
        {
            available = available.Where(t =>
                !t.Name.StartsWith("mcp__", StringComparison.OrdinalIgnoreCase)
                || scope?.IsMcpToolActivated(t.Name) == true).ToList();
        }
        else
        {
            available = available.Where(t => t.Name != Tools.Builtin.McpToolSearchTool.ToolName).ToList();
        }

        // The complete tool schema is part of the provider's cached prompt prefix. MCP
        // discovery order is not a semantic concern, so canonicalize it for cache stability.
        return available.OrderBy(t => t.Name, StringComparer.Ordinal).ToList();
    }

    // ---------------------------------------------------------------- skill trigger context

    /// <summary>How many recent user turns (including the current input) feed skill trigger matching.</summary>
    internal const int SkillTriggerWindowTurns = 3;

    /// <summary>Upper bound for the combined trigger context so it cannot bloat the turn.</summary>
    internal const int MaxSkillTriggerContextLength = 4000;

    /// <summary>
    /// Skill triggers must survive multi-turn tasks: matching only against the current
    /// message would drop a skill the moment the user writes a follow-up without its
    /// keywords ("继续", "再加上…"). The context is therefore the current input plus the
    /// previous <see cref="SkillTriggerWindowTurns"/> minus 1 user turns, newest first
    /// and head-truncated so the current input survives the budget.
    /// </summary>
    internal static string? BuildSkillTriggerContext(
        IReadOnlyList<ChatMessage> messages, int turnMessageIndex, string? userInput)
    {
        var parts = new List<string>();
        if (!string.IsNullOrWhiteSpace(userInput))
            parts.Add(userInput);

        for (var i = turnMessageIndex - 1; i >= 0 && parts.Count < SkillTriggerWindowTurns; i--)
        {
            var message = messages[i];
            if (message.Role == ChatRole.User && !string.IsNullOrWhiteSpace(message.Text))
                parts.Add(message.Text);
        }

        if (parts.Count == 0) return null;
        var context = string.Join("\n", parts);
        return context.Length <= MaxSkillTriggerContextLength
            ? context
            : context[..MaxSkillTriggerContextLength];
    }
}
