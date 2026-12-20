using System.Text.Json.Nodes;
using Haoyue.Runtime.Prompts;

namespace Haoyue.Runtime.Tools.Builtin;

/// <summary>
/// MCP 工具按需发现：当注册的 MCP 工具超过阈值时，ActiveTools 只暴露本工具与已激活的 MCP 工具；
/// 模型先按关键词检索，命中工具的完整 schema 会返回，并在本回合内激活，下一步即可直接调用。
/// </summary>
public sealed class McpToolSearchTool(IPromptProvider prompts, IToolRegistry registry) : BuiltinTool(prompts)
{
    public const string ToolName = "mcp_tool_search";
    /// <summary>注册的 MCP 工具超过该数量才启用按需发现，小目录保持全量直出。</summary>
    public const int DeferThreshold = 8;
    private const int MaxLimit = 8;

    public override string Name => ToolName;
    public override bool RequiresWorkspace => false;
    public override string StatusLabel => "正在检索 MCP 工具";

    public override JsonObject ParameterSchema => ToolSchema.Object(
        ("query", ToolSchema.String("关键词（工具名、服务名或功能描述，如 'github issue'、'calendar'）；留空可查看全部 MCP 工具目录"), true),
        ("limit", ToolSchema.Integer($"最多激活返回的工具数量（1-{MaxLimit}，默认 5）"), false));

    public override Task<ToolResult> ExecuteAsync(JsonObject arguments, ToolContext context, CancellationToken ct)
    {
        var query = arguments["query"]?.GetValue<string>()?.Trim() ?? "";
        var limit = 5;
        if (arguments["limit"] is JsonValue limitValue && limitValue.TryGetValue<int>(out var parsed))
            limit = Math.Clamp(parsed, 1, MaxLimit);

        var all = registry.All
            .Where(tool => tool.Name.StartsWith("mcp__", StringComparison.OrdinalIgnoreCase))
            .ToList();
        if (all.Count == 0)
            return Task.FromResult(ToolResult.Ok("当前没有已连接的 MCP 工具。请在「设置 → 扩展 → MCP」中配置并连接 MCP 服务器。"));

        if (query.Length == 0)
        {
            var catalog = all
                .GroupBy(tool => ServerOf(tool.Name), StringComparer.OrdinalIgnoreCase)
                .OrderBy(group => group.Key, StringComparer.OrdinalIgnoreCase)
                .Select(group => $"- {group.Key}（{group.Count()} 个）：{string.Join(", ", group.Select(tool => ShortName(tool.Name)))}");
            var text = $"可用 MCP 工具共 {all.Count} 个（调用时使用完整名称 mcp__server__tool）：\n"
                + string.Join("\n", catalog)
                + "\n请带上关键词调用 mcp_tool_search 以激活并查看具体工具的参数 schema。";
            return Task.FromResult(ToolResult.Ok(text, $"MCP 目录：{all.Count} 个工具"));
        }

        var tokens = query.Split([' ', ',', '，', '/', '_'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var scored = all
            .Select(tool => (Tool: tool, Score: Score(tool, tokens)))
            .Where(item => item.Score > 0)
            .OrderByDescending(item => item.Score)
            .ThenBy(item => item.Tool.Name, StringComparer.OrdinalIgnoreCase)
            .Take(limit)
            .ToList();

        if (scored.Count == 0)
        {
            var names = all.Take(12).Select(tool => tool.Name).ToList();
            var hint = all.Count > names.Count ? $"（共 {all.Count} 个，仅列前 {names.Count} 个）" : $"（共 {all.Count} 个）";
            return Task.FromResult(ToolResult.Ok(
                $"没有匹配「{query}」的 MCP 工具。可用工具{hint}：{string.Join(", ", names)}。\n可更换关键词重试，或不带关键词调用 mcp_tool_search 查看目录。",
                $"未匹配 MCP 工具：{query}"));
        }

        var sections = new List<string>();
        foreach (var (tool, _) in scored)
        {
            context.TurnScope?.ActivateMcpTool(tool.Name);
            var schema = tool.ParameterSchema.ToJsonString();
            if (schema.Length > 1800) schema = schema[..1800] + "…";
            sections.Add($"### {tool.Name}\n{Truncate(tool.Description, 400)}\n参数 schema：\n{schema}");
        }
        var output = $"已激活 {scored.Count} 个 MCP 工具（本回合后续步骤可直接调用，无需再次检索）：\n\n"
            + string.Join("\n\n", sections);
        return Task.FromResult(ToolResult.Ok(context.TruncateTailPrioritized(output, "MCP 工具检索"), $"已激活 {scored.Count} 个 MCP 工具"));
    }

    private static int Score(ITool tool, IReadOnlyList<string> tokens)
    {
        var name = tool.Name.ToLowerInvariant();
        var description = (tool.Description ?? "").ToLowerInvariant();
        var score = 0;
        foreach (var token in tokens)
        {
            var lower = token.ToLowerInvariant();
            if (lower.Length == 0) continue;
            if (name.Contains(lower, StringComparison.Ordinal)) score += 4;
            if (description.Contains(lower, StringComparison.Ordinal)) score += 2;
        }
        return score;
    }

    private static string ServerOf(string name)
    {
        var parts = name.Split("__", 3, StringSplitOptions.None);
        return parts.Length >= 2 ? parts[1] : name;
    }

    private static string ShortName(string name)
    {
        var parts = name.Split("__", 3, StringSplitOptions.None);
        return parts.Length >= 3 ? parts[2] : name;
    }

    private static string Truncate(string text, int max) =>
        text.Length <= max ? text : text[..max] + "…";
}