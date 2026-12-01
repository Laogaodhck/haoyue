using System.Text.Json.Nodes;
using Haoyue.Runtime.Daemon;
using Haoyue.Runtime.Workspaces;
using Xunit;

namespace Haoyue.Tests;

/// <summary>
/// 接线层回归：<see cref="TeamApi"/> 与 <see cref="RulesMemoryApi"/> 是桌面「智能体团体」
/// 与「规则 / 记忆」面板唯一的落点，此前只被 UI 手工点过，单测覆盖为 0% / 6%。
/// 这里按「每个方法一条 happy path + 一条参数非法」补齐，重点在参数校验、
/// 找不到 id 的错误语义，以及删除/恢复后列表视图是否真的收敛。
/// </summary>
public sealed class WiringApiTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "haoyue-wiring-" + Guid.NewGuid().ToString("N")[..8]);

    public WiringApiTests() => Directory.CreateDirectory(_root);

    public void Dispose()
    {
        try { Directory.Delete(_root, recursive: true); } catch (IOException) { }
    }

    private WorkspaceInfo Workspace() => new() { Root = _root, ProjectKinds = [] };

    // ---------------------------------------------------------------- 团体

    private static JsonObject TeamPayload(string name, bool enabled = true) => new()
    {
        ["name"] = name,
        ["description"] = "回归用例",
        ["mode"] = "sequential",
        ["enabled"] = enabled,
        ["maxRounds"] = 2,
        ["members"] = new JsonArray
        {
            new JsonObject { ["name"] = "调研", ["role"] = "researcher", ["tools"] = new JsonArray("read_file", "web_search") },
            new JsonObject { ["name"] = "实现", ["role"] = "builder", ["tools"] = new JsonArray("write_file") },
        },
    };

    [Fact]
    public void Teams_ListEmpty_ThenSaveAndList()
    {
        var workspace = Workspace();
        Assert.Empty(JsonNode.Parse(TeamApi.List(workspace))!["teams"]!.AsArray());

        var saved = JsonNode.Parse(TeamApi.Save(workspace, TeamPayload("发布小组")))!;
        var teams = saved["teams"]!.AsArray();
        var team = Assert.Single(teams)!;
        Assert.Equal("发布小组", team["name"]!.GetValue<string>());
        Assert.Equal(2, team["members"]!.AsArray().Count);
        Assert.Equal("researcher", team["members"]![0]!["role"]!.GetValue<string>());
        Assert.Equal(2, team["maxRounds"]!.GetValue<int>());
        Assert.NotEmpty(team["id"]!.GetValue<string>());
    }

    [Fact]
    public void Teams_SaveWithoutName_IsInvalidParams()
    {
        var error = Assert.Throws<DaemonRequestException>(() =>
            TeamApi.Save(Workspace(), new JsonObject { ["description"] = "缺名字" }));
        Assert.Contains("name", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Teams_CopyRenameAndDelete()
    {
        var workspace = Workspace();
        var team = JsonNode.Parse(TeamApi.Save(workspace, TeamPayload("原型组")))!["teams"]![0]!;
        var id = team["id"]!.GetValue<string>();

        var copied = JsonNode.Parse(TeamApi.Copy(workspace, new JsonObject { ["id"] = id, ["name"] = "原型组-副本" }))!;
        Assert.Equal("原型组-副本", copied["team"]!["name"]!.GetValue<string>());
        Assert.Equal(2, copied["teams"]!.AsArray().Count);

        // 复制体是独立实体：id 不同、成员重新分配 id。
        var copyId = copied["team"]!["id"]!.GetValue<string>();
        Assert.NotEqual(id, copyId);

        var afterDelete = JsonNode.Parse(TeamApi.Delete(workspace, new JsonObject { ["id"] = copyId }))!;
        Assert.Single(afterDelete["teams"]!.AsArray());

        var error = Assert.Throws<DaemonRequestException>(() =>
            TeamApi.Delete(workspace, new JsonObject { ["id"] = copyId }));
        Assert.Contains("No team", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Teams_RunUnknownTeam_IsRejected()
    {
        var error = Assert.Throws<DaemonRequestException>(() =>
            TeamApi.Run(Workspace(), new JsonObject { ["id"] = "team-nope", ["task"] = "跑一下" }, runtime: null!));
        Assert.Contains("No team", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Teams_RunDisabledTeam_IsRejectedWithReason()
    {
        var workspace = Workspace();
        var team = JsonNode.Parse(TeamApi.Save(workspace, TeamPayload("停用组", enabled: false)))!["teams"]![0]!;
        var error = Assert.Throws<DaemonRequestException>(() =>
            TeamApi.Run(workspace, new JsonObject { ["id"] = team["id"]!.GetValue<string>(), ["task"] = "跑" }, runtime: null!));
        Assert.Contains("停用", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Teams_RunListEmpty_AndCancelUnknown()
    {
        var workspace = Workspace();
        Assert.Empty(JsonNode.Parse(TeamApi.RunList(workspace, new JsonObject()))!["runs"]!.AsArray());

        var cancelled = JsonNode.Parse(TeamApi.Cancel("run-nope"))!;
        Assert.False(cancelled["cancelled"]!.GetValue<bool>());
        Assert.Equal("run-nope", cancelled["runId"]!.GetValue<string>());
    }

    // ---------------------------------------------------------------- 事实 / 规则

    [Fact]
    public void Facts_AddListUpdateConfirmDelete()
    {
        var workspace = Workspace();
        var added = JsonNode.Parse(RulesMemoryApi.AddFact(workspace, new JsonObject
        {
            ["content"] = "发布前必须跑全量测试",
            ["topic"] = "process",
        }))!;
        var id = added["entry"]!["id"]!.GetValue<string>();

        var listed = JsonNode.Parse(RulesMemoryApi.ListFacts(workspace, new JsonObject()))!;
        Assert.Equal(1, listed["activeCount"]!.GetValue<int>());
        Assert.Single(listed["facts"]!.AsArray());

        var updated = JsonNode.Parse(RulesMemoryApi.UpdateFact(workspace, new JsonObject
        {
            ["id"] = id,
            ["content"] = "发布前必须跑全量测试与 smoke",
        }))!;
        Assert.Contains("smoke", updated["entry"]!["content"]!.GetValue<string>());

        var confirmed = JsonNode.Parse(RulesMemoryApi.ConfirmFact(workspace, new JsonObject { ["id"] = id }))!;
        Assert.True(confirmed["entry"]!["confirmed"]!.GetValue<bool>());

        var pinned = JsonNode.Parse(RulesMemoryApi.PinFact(workspace, new JsonObject { ["id"] = id }))!;
        Assert.True(pinned["entry"]!["pinned"]!.GetValue<bool>());

        RulesMemoryApi.DeleteFact(workspace, new JsonObject { ["id"] = id });
        Assert.Empty(JsonNode.Parse(RulesMemoryApi.ListFacts(workspace, new JsonObject()))!["facts"]!.AsArray());
    }

    [Fact]
    public void Facts_EmptyContent_IsInvalidParams()
    {
        var error = Assert.Throws<DaemonRequestException>(() =>
            RulesMemoryApi.AddFact(Workspace(), new JsonObject { ["content"] = "   " }));
        Assert.Contains("content", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Facts_MissingId_ReportsNotFound()
    {
        var workspace = Workspace();
        var update = Assert.Throws<DaemonRequestException>(() =>
            RulesMemoryApi.UpdateFact(workspace, new JsonObject { ["id"] = "fact-nope", ["content"] = "x" }));
        Assert.Contains("No fact", update.Message, StringComparison.Ordinal);

        var delete = Assert.Throws<DaemonRequestException>(() =>
            RulesMemoryApi.DeleteFact(workspace, new JsonObject { ["id"] = "fact-nope" }));
        Assert.Contains("No fact", delete.Message, StringComparison.Ordinal);

        var pin = Assert.Throws<DaemonRequestException>(() =>
            RulesMemoryApi.PinFact(workspace, new JsonObject { ["id"] = "fact-nope" }));
        Assert.Contains("No fact", pin.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Facts_SupersedeHidesRetiredUnlessRequested()
    {
        var workspace = Workspace();
        var first = JsonNode.Parse(RulesMemoryApi.AddFact(workspace, new JsonObject
        {
            ["content"] = "端口是 8080",
            ["topic"] = "http",
        }))!;
        var firstId = first["entry"]!["id"]!.GetValue<string>();

        RulesMemoryApi.AddFact(workspace, new JsonObject
        {
            ["content"] = "端口改为 9090",
            ["topic"] = "http",
            ["supersedes"] = firstId,
        });

        var activeOnly = JsonNode.Parse(RulesMemoryApi.ListFacts(workspace, new JsonObject { ["includeRetired"] = false }))!;
        var activeFacts = activeOnly["facts"]!.AsArray();
        Assert.DoesNotContain(activeFacts, fact => fact!["id"]!.GetValue<string>() == firstId);

        var withRetired = JsonNode.Parse(RulesMemoryApi.ListFacts(workspace, new JsonObject { ["includeRetired"] = true }))!;
        Assert.Contains(withRetired["facts"]!.AsArray(), fact => fact!["id"]!.GetValue<string>() == firstId);
    }

    [Fact]
    public void Facts_RestoreOnlyWorksOnSupersededEntry()
    {
        var workspace = Workspace();
        var entry = JsonNode.Parse(RulesMemoryApi.AddFact(workspace, new JsonObject
        {
            ["content"] = "临时结论",
            ["topic"] = "tmp",
        }))!;
        var id = entry["entry"]!["id"]!.GetValue<string>();

        var error = Assert.Throws<DaemonRequestException>(() =>
            RulesMemoryApi.RestoreFact(workspace, new JsonObject { ["id"] = id }));
        Assert.Contains("not superseded", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Rules_ResolveConflictWithoutRules_IsRejected()
    {
        var error = Assert.Throws<DaemonRequestException>(() =>
            RulesMemoryApi.ResolveConflict(Workspace(), new JsonObject
            {
                ["title"] = "发布流程",
                ["mode"] = "workspace",
            }));
        Assert.NotEmpty(error.Message);
    }
}
