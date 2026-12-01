using Haoyue.Runtime.Configuration;
using Haoyue.Runtime.Prompts;
using Haoyue.Runtime.Skills;
using Haoyue.Runtime.Workspaces;
using Xunit;

namespace Haoyue.Tests;

/// <summary>
/// 技能卸载（skill.delete）：只有全局技能目录下的直接子目录可删；工作区技能属于
/// 项目文件，运行时拒绝代删；删除后目录、停用记录与版本账本三处状态必须一起收敛，
/// 否则重新安装会出现「幽灵版本」或技能列表里残留已删条目。
/// </summary>
public sealed class SkillDeletionTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "haoyue-skill-del-" + Guid.NewGuid().ToString("N"));

    public SkillDeletionTests() => Directory.CreateDirectory(_dir);

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }

    private (SkillManager Manager, ConfigStore Config, string GlobalDir) CreateManager()
    {
        var globalDir = Path.Combine(_dir, "global-skills");
        Directory.CreateDirectory(globalDir);
        var config = new ConfigStore(
            Path.Combine(_dir, "config.json"),
            Path.Combine(_dir, "state.json"));
        return (new SkillManager(config, new PromptRegistry(), globalDir), config, globalDir);
    }

    private WorkspaceInfo Workspace()
    {
        var root = Path.Combine(_dir, "ws");
        Directory.CreateDirectory(root);
        return new WorkspaceInfo { Root = root, ProjectKinds = [] };
    }

    private static OfficialSkillCatalog.OfficialSkill Entry(string slug, string name) =>
        new(slug, name, "删除用例", "1.0.0", ["测试"], "提示词正文");

    [Fact]
    public void Delete_GlobalSkill_RemovesDirectoryAndState()
    {
        var (manager, config, globalDir) = CreateManager();
        var workspace = Workspace();
        manager.InstallOfficial(workspace, Entry("del-me", "待删技能"));
        manager.SetEnabled("待删技能", false);

        Assert.True(Directory.Exists(Path.Combine(globalDir, "del-me")));
        Assert.True(config.State.DisabledSkills.ContainsKey("待删技能"));
        Assert.Equal("1.0.0", config.State.InstalledSkillVersions["del-me"]);

        var remaining = manager.Delete("待删技能", workspace);

        Assert.False(Directory.Exists(Path.Combine(globalDir, "del-me")));
        Assert.DoesNotContain(remaining, skill => skill.Name == "待删技能");
        Assert.False(config.State.DisabledSkills.ContainsKey("待删技能"));
        Assert.False(config.State.InstalledSkillVersions.ContainsKey("del-me"));
    }

    [Fact]
    public void Delete_WorkspaceSkill_IsRefused()
    {
        var (manager, _, globalDir) = CreateManager();
        var workspace = Workspace();
        var skillDir = Path.Combine(workspace.Root, "skills", "project-skill");
        Directory.CreateDirectory(skillDir);
        File.WriteAllText(Path.Combine(skillDir, "skill.yaml"), "name: \"项目技能\"\ndescription: \"仓库内技能\"\n");
        File.WriteAllText(Path.Combine(skillDir, "prompt.txt"), "项目提示词");

        var error = Assert.Throws<InvalidOperationException>(() => manager.Delete("项目技能", workspace));

        Assert.Contains("工作区", error.Message, StringComparison.Ordinal);
        Assert.True(Directory.Exists(skillDir), "工作区技能目录不能被运行时删除");
        Assert.False(Directory.Exists(Path.Combine(globalDir, "project-skill")));
    }

    [Fact]
    public void Delete_UnknownSkill_ReportsNotFound()
    {
        var (manager, _, _) = CreateManager();

        var error = Assert.Throws<InvalidDataException>(() => manager.Delete("不存在的技能", Workspace()));

        Assert.Contains("not found", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Delete_NestedDirectory_IsRefused()
    {
        // 全局目录的孙目录（global/foo/bar）不能借技能名删掉整层：必须是直接子目录。
        var (manager, _, globalDir) = CreateManager();
        var parent = Path.Combine(globalDir, "parent-skill");
        var nested = Path.Combine(parent, "nested-skill");
        Directory.CreateDirectory(nested);
        File.WriteAllText(Path.Combine(parent, "skill.yaml"), "name: \"父技能\"\n");
        File.WriteAllText(Path.Combine(parent, "prompt.txt"), "父");
        File.WriteAllText(Path.Combine(nested, "skill.yaml"), "name: \"子技能\"\n");
        File.WriteAllText(Path.Combine(nested, "prompt.txt"), "子");

        var workspace = Workspace();
        // Discover 只扫直接子目录，父技能可见、子技能不可见。
        Assert.Contains(manager.Discover(workspace), skill => skill.Name == "父技能");
        Assert.Throws<InvalidDataException>(() => manager.Delete("子技能", workspace));
        Assert.True(Directory.Exists(nested));
    }
}
