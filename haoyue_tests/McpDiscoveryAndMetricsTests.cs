using System.Text.Json.Nodes;
using Haoyue.Runtime.Agents;
using Haoyue.Runtime.Configuration;
using Haoyue.Runtime.Events;
using Haoyue.Runtime.Prompts;
using Haoyue.Runtime.Tools;
using Haoyue.Runtime.Tools.Builtin;
using Haoyue.Runtime.Workspaces;
using Xunit;

namespace Haoyue.Tests;

/// <summary>MCP 按需发现（mcp_tool_search + 回合内激活）与工具指标聚合的单元测试。</summary>
public sealed class McpDiscoveryAndMetricsTests : IDisposable
{
    private readonly string _metricsFile = Path.Combine(
        Path.GetTempPath(), "haoyue-tool-metrics-tests", Guid.NewGuid().ToString("N") + ".jsonl");

    public void Dispose()
    {
        try { File.Delete(_metricsFile); } catch (IOException) { }
    }

    private sealed class FakePrompts : IPromptProvider
    {
        public string? TryGet(string key) => key switch
        {
            "tool/mcp_tool_search" => "检索并激活 MCP 工具",
            _ when key.EndsWith("tool_3", StringComparison.Ordinal) => "Query GitHub issues and pull requests",
            _ when key.StartsWith("tool/mcp__", StringComparison.Ordinal) => "generic helper",
            _ => null,
        };
        public string Get(string key) => TryGet(key) ?? key;
        public string Render(string template, IReadOnlyDictionary<string, string> variables) => template;
        public string? GetRendered(string key, IReadOnlyDictionary<string, string> variables) => TryGet(key);
        public void SetWorkspaceRoot(string? promptsDir) { }
    }

    private sealed class FakeMcpTool(IPromptProvider prompts, string name) : BuiltinTool(prompts)
    {
        public override string Name => name;
        public override bool RequiresWorkspace => false;
        public override JsonObject ParameterSchema => new()
        {
            ["type"] = "object",
            ["properties"] = new JsonObject { ["id"] = new JsonObject { ["type"] = "string" } },
        };
        public override Task<ToolResult> ExecuteAsync(JsonObject arguments, ToolContext context, CancellationToken ct)
            => Task.FromResult(ToolResult.Ok("ok"));
    }

    private static ToolContext MakeContext(TurnExecutionScope? scope) => new()
    {
        Workspace = new WorkspaceInfo { Root = Path.GetTempPath(), ProjectKinds = [] },
        Events = new EventBus(),
        Agent = new AgentConfig(),
        TurnScope = scope,
    };
    [Fact]
    public async Task Search_MatchesByNameAndDescription_AndActivatesInTurnScope()
    {
        var prompts = new FakePrompts();
        var registry = new ToolRegistry();
        for (var i = 0; i < 10; i++)
            registry.Register(new FakeMcpTool(prompts, $"mcp__srv__tool_{i}"));
        var search = new McpToolSearchTool(prompts, registry);
        var scope = new TurnExecutionScope("s1", Path.GetTempPath());
        var context = MakeContext(scope);

        var args = new JsonObject { ["query"] = "github issue", ["limit"] = 3 };
        var result = await search.ExecuteAsync(args, context, CancellationToken.None);

        Assert.True(result.Success);
        Assert.Contains("mcp__srv__tool_3", result.Output);
        Assert.Contains("\"id\"", result.Output);
        Assert.True(scope.IsMcpToolActivated("mcp__srv__tool_3"));
        Assert.Single(scope.ActivatedMcpTools());
    }

    [Fact]
    public async Task Search_EmptyQuery_ListsCatalogWithoutActivating()
    {
        var prompts = new FakePrompts();
        var registry = new ToolRegistry();
        registry.Register(new FakeMcpTool(prompts, "mcp__alpha__list"));
        registry.Register(new FakeMcpTool(prompts, "mcp__beta__send"));
        var search = new McpToolSearchTool(prompts, registry);
        var scope = new TurnExecutionScope("s1", Path.GetTempPath());
        var context = MakeContext(scope);

        var result = await search.ExecuteAsync(new JsonObject { ["query"] = "" }, context, CancellationToken.None);

        Assert.True(result.Success);
        Assert.Contains("alpha", result.Output);
        Assert.Contains("beta", result.Output);
        Assert.Empty(scope.ActivatedMcpTools());
    }

    [Fact]
    public async Task Search_NoMatch_ReturnsAvailableHints()
    {
        var prompts = new FakePrompts();
        var registry = new ToolRegistry();
        registry.Register(new FakeMcpTool(prompts, "mcp__alpha__list"));
        var search = new McpToolSearchTool(prompts, registry);
        var context = MakeContext(null);

        var result = await search.ExecuteAsync(new JsonObject { ["query"] = "calendar" }, context, CancellationToken.None);

        Assert.True(result.Success);
        Assert.Contains("没有匹配", result.Output);
        Assert.Contains("mcp__alpha__list", result.Output);
    }

    [Fact]
    public void Metrics_AggregateComputesRatesLatencyPercentilesAndWindow()
    {
        var previous = Environment.GetEnvironmentVariable("HAOYUE_TOOL_METRICS_FILE");
        Environment.SetEnvironmentVariable("HAOYUE_TOOL_METRICS_FILE", _metricsFile);
        try
        {
            var now = DateTimeOffset.UtcNow;
            // 写入 10 次成功的旧记录（已超出 7 天窗口）与 3 次近期记录（其中 1 次超时失败）。
            var oldLines = Enumerable.Range(0, 10).Select(_ => new JsonObject
            {
                ["ts"] = now.AddDays(-20).ToUnixTimeMilliseconds(),
                ["tool"] = "grep",
                ["ok"] = true,
                ["ms"] = 5,
                ["code"] = (string?)null,
            }.ToJsonString());
            Directory.CreateDirectory(Path.GetDirectoryName(_metricsFile)!);
            File.WriteAllLines(_metricsFile, oldLines);
            ToolMetricsStore.Record("grep", true, 100, null);
            ToolMetricsStore.Record("grep", true, 200, null);
            ToolMetricsStore.Record("grep", false, 300, "timeout");
            ToolMetricsStore.Record("read_file", true, 20, null);

            var rows = ToolMetricsStore.Aggregate(7, now);
            var grep = Assert.Single(rows, row => row.Tool == "grep");
            Assert.Equal(3, grep.Calls);
            Assert.Equal(1, grep.Failures);
            Assert.Equal(1, grep.Timeouts);
            Assert.Equal(200, grep.AvgMs);
            Assert.Equal(300, grep.P95Ms);
            Assert.Equal(300, grep.MaxMs);
            Assert.Equal(66.7, grep.SuccessRate);

            var all = ToolMetricsStore.Aggregate(null, now);
            Assert.Equal(13, Assert.Single(all, row => row.Tool == "grep").Calls);
            Assert.Equal("read_file", rows[1].Tool);
            Assert.Contains("\"tool\":\"grep\"", ToolMetricsStore.ToJson(7));
        }
        finally
        {
            Environment.SetEnvironmentVariable("HAOYUE_TOOL_METRICS_FILE", previous);
        }
    }
}


