using Haoyue.Runtime.Data;
using Haoyue.Runtime.Workspaces;
using Xunit;

namespace Haoyue.Tests;

/// <summary>
/// 生成物保留策略：两条水位（天数 / 总量）取更严格的一侧，0 表示该维度关闭；
/// 单文件删除失败只跳过该文件（视频被播放器占用是常态），不能中断整轮；
/// 清理范围必须严格限制在 &lt;workspace&gt;/.haoyue/outputs，不能碰到工作区源码。
/// </summary>
public sealed class OutputsMaintenanceTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "haoyue-outputs-" + Guid.NewGuid().ToString("N"));

    public OutputsMaintenanceTests() => Directory.CreateDirectory(_root);

    public void Dispose()
    {
        try { Directory.Delete(_root, recursive: true); } catch (IOException) { }
    }

    private WorkspaceInfo Workspace()
    {
        var workspace = new WorkspaceInfo { Root = _root, ProjectKinds = [] };
        Directory.CreateDirectory(workspace.OutputsDir);
        return workspace;
    }

    private string WriteOutput(WorkspaceInfo workspace, string name, int bytes, DateTime? writtenAt = null)
    {
        var path = Path.Combine(workspace.OutputsDir, name);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllBytes(path, new byte[bytes]);
        if (writtenAt is DateTime stamp) File.SetLastWriteTimeUtc(path, stamp);
        return path;
    }

    [Fact]
    public void Clean_DeletesFilesOlderThanRetention()
    {
        var workspace = Workspace();
        var old = WriteOutput(workspace, "old.png", 10, DateTime.UtcNow.AddDays(-40));
        var fresh = WriteOutput(workspace, "fresh.png", 10, DateTime.UtcNow.AddHours(-2));

        var result = OutputsMaintenance.Clean(workspace, retentionDays: 30, maxBytes: 0);

        Assert.Equal(1, result.DeletedFiles);
        Assert.False(File.Exists(old));
        Assert.True(File.Exists(fresh));
        Assert.Equal(1, result.KeptFiles);
    }

    [Fact]
    public void Clean_TrimsOldestUntilUnderWatermark()
    {
        var workspace = Workspace();
        // 三份 100 字节，水位 250 → 必须删掉最旧的一份。
        var oldest = WriteOutput(workspace, "v1.mp4", 100, DateTime.UtcNow.AddHours(-3));
        var middle = WriteOutput(workspace, "v2.mp4", 100, DateTime.UtcNow.AddHours(-2));
        var newest = WriteOutput(workspace, "v3.mp4", 100, DateTime.UtcNow.AddHours(-1));

        var result = OutputsMaintenance.Clean(workspace, retentionDays: 0, maxBytes: 250);

        Assert.Equal(1, result.DeletedFiles);
        Assert.Equal(100, result.FreedBytes);
        Assert.False(File.Exists(oldest));
        Assert.True(File.Exists(middle));
        Assert.True(File.Exists(newest));
        Assert.Equal(200, result.RemainingBytes);
    }

    [Fact]
    public void Clean_BothDimensionsOff_IsNoOp()
    {
        var workspace = Workspace();
        var ancient = WriteOutput(workspace, "ancient.bin", 10, DateTime.UtcNow.AddYears(-2));

        var result = OutputsMaintenance.Clean(workspace, retentionDays: 0, maxBytes: 0);

        Assert.Equal(0, result.DeletedFiles);
        Assert.True(File.Exists(ancient));
        Assert.Equal(10, result.RemainingBytes);
    }

    [Fact]
    public void Clean_OnlyTouchesOutputsDirectory()
    {
        var workspace = Workspace();
        var source = Path.Combine(_root, "src", "app.ts");
        Directory.CreateDirectory(Path.GetDirectoryName(source)!);
        File.WriteAllText(source, "export const x = 1");
        File.SetLastWriteTimeUtc(source, DateTime.UtcNow.AddYears(-3));

        OutputsMaintenance.Clean(workspace, retentionDays: 1, maxBytes: 0);

        Assert.True(File.Exists(source), "工作区源码不在清理范围内");
    }

    [Fact]
    public void Clean_RemovesEmptyDirectoriesButKeepsFiles()
    {
        var workspace = Workspace();
        var nested = Path.Combine(workspace.OutputsDir, "tasks", "t-1", "images");
        Directory.CreateDirectory(nested);
        var kept = Path.Combine(workspace.OutputsDir, "images");
        Directory.CreateDirectory(kept);
        File.WriteAllBytes(Path.Combine(kept, "keep.png"), [1, 2, 3]);

        OutputsMaintenance.Clean(workspace, retentionDays: 1, maxBytes: 0);

        Assert.False(Directory.Exists(Path.Combine(workspace.OutputsDir, "tasks")), "空目录应被清掉");
        Assert.True(File.Exists(Path.Combine(kept, "keep.png")));
    }

    [Fact]
    public void Clean_MissingOutputsDirectory_ReturnsZero()
    {
        var workspace = new WorkspaceInfo { Root = Path.Combine(_root, "empty-ws"), ProjectKinds = [] };

        var result = OutputsMaintenance.Clean(workspace, retentionDays: 30, maxBytes: 1024);

        Assert.Equal(new OutputsCleanupResult(0, 0, 0, 0), result);
    }

    [Fact]
    public void Clean_LockedFileIsSkippedNotFatal()
    {
        var workspace = Workspace();
        // 锁定的文件单独放一个子目录：Unix 上让「目录不可写」来制造删除失败，
        // 若与其它文件同目录，同一原因会把它们一起挡住，测不出「只跳过失败项」。
        var locked = WriteOutput(workspace, Path.Combine("videos", "locked.mp4"), 100, DateTime.UtcNow.AddDays(-10));
        var expired = WriteOutput(workspace, "expired.png", 100, DateTime.UtcNow.AddDays(-10));

        if (OperatingSystem.IsWindows())
        {
            // Windows：独占打开让删除必然失败；清理必须继续处理其它文件而不是抛异常。
            using var handle = new FileStream(locked, FileMode.Open, FileAccess.Read, FileShare.None);
            var result = OutputsMaintenance.Clean(workspace, retentionDays: 5, maxBytes: 0);
            Assert.True(result.DeletedFiles >= 1);
            Assert.True(File.Exists(locked));
            Assert.False(File.Exists(expired));
            return;
        }

        // Unix 允许 unlink 已打开的文件，锁不住；改为把所在目录降为只读（不可 unlink 子项）。
        var lockedDir = Path.GetDirectoryName(locked)!;
        var original = File.GetUnixFileMode(lockedDir);
        File.SetUnixFileMode(lockedDir, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        try
        {
            var result = OutputsMaintenance.Clean(workspace, retentionDays: 5, maxBytes: 0);
            Assert.True(result.DeletedFiles >= 1);
            Assert.True(File.Exists(locked));
            Assert.False(File.Exists(expired));
        }
        finally
        {
            File.SetUnixFileMode(lockedDir, original);
        }
    }
}
