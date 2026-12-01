using System.Text.Json.Nodes;
using Haoyue.Runtime.Coordination;

namespace Haoyue.Runtime.Daemon;

/// <summary>
/// 写锁诊断：<c>lock.list</c> 退役后，锁视图挂在 <c>doctor.run</c> 的 runtime 检查里。
/// 单独成类而不是继续塞进 DaemonAdminApi——那个 partial 类有 4400 行的显式预算
/// （ADR-20261015-giant-class-budget.md），诊断这类只读装配不该占用它的额度。
/// </summary>
internal static class WriteLockReport
{
    public static JsonObject Build(IFileLockCoordinator fileLocks)
    {
        var held = fileLocks.Snapshot();
        return new JsonObject
        {
            ["name"] = "文件写锁",
            ["ok"] = true,
            ["detail"] = held.Count == 0
                ? "当前没有持有中的写锁"
                : $"{held.Count} 个写锁持有中："
                  + string.Join("；", held.Take(5).Select(entry =>
                      $"{Path.GetFileName(entry.FilePath)} ← {entry.Owner}")),
            ["kind"] = "runtime",
        };
    }
}
