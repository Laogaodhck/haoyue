using Haoyue.Runtime.Workspaces;

namespace Haoyue.Runtime.Data;

/// <summary>Result of one outputs-cleanup pass.</summary>
public sealed record OutputsCleanupResult(int DeletedFiles, long FreedBytes, long RemainingBytes, int KeptFiles);

/// <summary>
/// 生成物保留策略：<c>.haoyue/outputs</c> 是这套系统里唯一会无界增长的目录
/// （视频单文件可达数百 MB），而会话有保留天数、审计有 8 MiB 轮转、事件日志有
/// 条数上限——生成物此前没有任何清理路径。
///
/// 两条规则同时生效，取更严格的一侧：
/// <list type="bullet">
/// <item>超过保留天数的文件删除（按最后写入时间）；</item>
/// <item>总量超过水位时从最旧开始删，直到回到水位以下。</item>
/// </list>
/// 单文件删除失败（被占用/权限）只跳过该文件，不中断整轮——维护任务不允许
/// 因为一个锁住的视频把清理卡死。0 天或 0 MB 表示该维度关闭。
/// </summary>
public static class OutputsMaintenance
{
    public const int DefaultRetentionDays = 30;
    public const long DefaultMaxBytes = 1024L * 1024 * 1024;

    public static OutputsCleanupResult Clean(WorkspaceInfo workspace, int retentionDays, long maxBytes)
    {
        var root = workspace.OutputsDir;
        if (!Directory.Exists(root))
            return new OutputsCleanupResult(0, 0, 0, 0);

        var files = new List<FileInfo>();
        try
        {
            foreach (var path in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
            {
                try
                {
                    var info = new FileInfo(path);
                    if (info.Exists) files.Add(info);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    // 枚举期间被删除/改名：跳过即可。
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return new OutputsCleanupResult(0, 0, 0, 0);
        }

        files.Sort((left, right) => left.LastWriteTimeUtc.CompareTo(right.LastWriteTimeUtc));

        long total = files.Sum(file => file.Length);
        var deleted = 0;
        var freed = 0L;
        var cutoff = retentionDays > 0
            ? DateTime.UtcNow.AddDays(-retentionDays)
            : DateTime.MinValue;

        var kept = new List<FileInfo>(files.Count);
        foreach (var file in files)
        {
            // 先按年龄删；剩下的再按水位从旧到新删。
            var expired = retentionDays > 0 && file.LastWriteTimeUtc < cutoff;
            var overWatermark = maxBytes > 0 && total > maxBytes;
            if (!expired && !overWatermark)
            {
                kept.Add(file);
                continue;
            }

            try
            {
                var size = file.Length;
                file.Delete();
                deleted++;
                freed += size;
                total -= size;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // 被占用：保留到下一轮，水位判断也不会因为这一份而反复空转太多次。
                kept.Add(file);
            }
        }

        PruneEmptyDirectories(root);
        return new OutputsCleanupResult(deleted, freed, Math.Max(0, total), kept.Count);
    }

    /// <summary>删除 outputs 下的空目录（只删空目录，保留根与任何仍含文件的层级）。</summary>
    private static void PruneEmptyDirectories(string root)
    {
        try
        {
            foreach (var directory in Directory.EnumerateDirectories(root, "*", SearchOption.AllDirectories)
                         .OrderByDescending(path => path.Length))
            {
                try
                {
                    if (!Directory.EnumerateFileSystemEntries(directory).Any())
                        Directory.Delete(directory);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
        }
    }
}
