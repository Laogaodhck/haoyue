using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Haoyue.Runtime.Tools;

/// <summary>单个工具在统计窗口内的执行指标。</summary>
public sealed record ToolMetricRow(
    string Tool,
    int Calls,
    int Failures,
    double SuccessRate,
    double AvgMs,
    long P95Ms,
    long MaxMs,
    int Timeouts);

/// <summary>
/// 工具执行指标（按工具维度统计调用次数、成功率、平均/P95 耗时与超时次数）。
/// 追加写入 ~/.haoyue/tool-metrics.jsonl（可用 HAOYUE_TOOL_METRICS_FILE 覆盖），查询时按时间窗口聚合；
/// 写盘失败不影响工具执行。
/// </summary>
public static class ToolMetricsStore
{
    private static readonly object Gate = new();
    private const int MaxReadLines = 50_000;

    public static string FilePath
    {
        get
        {
            var overridden = Environment.GetEnvironmentVariable("HAOYUE_TOOL_METRICS_FILE");
            if (!string.IsNullOrWhiteSpace(overridden)) return overridden;
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".haoyue",
                "tool-metrics.jsonl");
        }
    }

    public static void Record(string tool, bool success, long durationMs, string? errorCode)
    {
        if (string.IsNullOrWhiteSpace(tool)) return;
        var line = new JsonObject
        {
            ["ts"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ["tool"] = tool,
            ["ok"] = success,
            ["ms"] = Math.Max(0, durationMs),
            ["code"] = errorCode,
        }.ToJsonString();
        try
        {
            lock (Gate)
            {
                var path = FilePath;
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                File.AppendAllText(path, line + Environment.NewLine);
            }
        }
        catch
        {
            /* 指标落盘失败不能影响工具调用 */
        }
    }

    /// <summary>聚合最近 N 天（缺省全量）的工具指标，按调用次数降序、工具名升序。</summary>
    public static IReadOnlyList<ToolMetricRow> Aggregate(int? days = null, DateTimeOffset? now = null)
    {
        DateTimeOffset? since = days is > 0 ? (now ?? DateTimeOffset.UtcNow).AddDays(-days.Value) : null;
        string[] lines;
        try
        {
            lock (Gate)
            {
                if (!File.Exists(FilePath)) return [];
                lines = File.ReadAllLines(FilePath);
            }
        }
        catch
        {
            return [];
        }

        var start = Math.Max(0, lines.Length - MaxReadLines);
        var buckets = new Dictionary<string, Bucket>(StringComparer.OrdinalIgnoreCase);
        for (var i = start; i < lines.Length; i++)
        {
            var line = lines[i];
            if (string.IsNullOrWhiteSpace(line)) continue;
            try
            {
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object) continue;
                if (!root.TryGetProperty("tool", out var toolProp) || toolProp.ValueKind != JsonValueKind.String) continue;
                var tool = toolProp.GetString();
                if (string.IsNullOrWhiteSpace(tool)) continue;
                var ts = root.TryGetProperty("ts", out var tsProp) && tsProp.TryGetInt64(out var tsVal) ? tsVal : 0;
                if (since is { } cutoff && ts > 0 && DateTimeOffset.FromUnixTimeMilliseconds(ts) < cutoff) continue;
                var ok = root.TryGetProperty("ok", out var okProp) && okProp.ValueKind == JsonValueKind.True;
                var ms = root.TryGetProperty("ms", out var msProp) && msProp.TryGetInt64(out var msVal) ? Math.Max(0, msVal) : 0;
                var code = root.TryGetProperty("code", out var codeProp) && codeProp.ValueKind == JsonValueKind.String
                    ? codeProp.GetString()
                    : null;
                if (!buckets.TryGetValue(tool, out var bucket))
                {
                    bucket = new Bucket();
                    buckets[tool] = bucket;
                }
                bucket.Add(ok, ms, string.Equals(code, "timeout", StringComparison.OrdinalIgnoreCase));
            }
            catch (JsonException)
            {
                // 跳过损坏行（例如进程异常退出留下的半行）
            }
        }

        return buckets
            .Select(pair => pair.Value.ToRow(pair.Key))
            .OrderByDescending(row => row.Calls)
            .ThenBy(row => row.Tool, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    private sealed class Bucket
    {
        private readonly List<long> _durations = [];
        private long _totalMs;
        private int _failures;
        private int _timeouts;

        public void Add(bool ok, long ms, bool timeout)
        {
            _durations.Add(ms);
            _totalMs += ms;
            if (!ok) _failures++;
            if (timeout) _timeouts++;
        }

        public ToolMetricRow ToRow(string tool)
        {
            var calls = _durations.Count;
            var sorted = _durations.OrderBy(value => value).ToArray();
            var p95Index = calls == 0 ? 0 : Math.Clamp((int)Math.Ceiling(calls * 0.95) - 1, 0, calls - 1);
            return new ToolMetricRow(
                tool,
                calls,
                _failures,
                calls == 0 ? 0 : Math.Round((calls - _failures) * 100.0 / calls, 1),
                calls == 0 ? 0 : Math.Round(_totalMs * 1.0 / calls, 1),
                calls == 0 ? 0 : sorted[p95Index],
                calls == 0 ? 0 : sorted[^1],
                _timeouts);
        }
    }

    /// <summary>按契约输出 JSON 数组字符串（tool.metrics RPC）。</summary>
    public static string ToJson(int? days = null)
    {
        var data = new JsonArray();
        foreach (var row in Aggregate(days))
        {
            data.Add((JsonNode)new JsonObject
            {
                ["tool"] = row.Tool,
                ["calls"] = row.Calls,
                ["failures"] = row.Failures,
                ["successRate"] = row.SuccessRate,
                ["avgMs"] = row.AvgMs,
                ["p95Ms"] = row.P95Ms,
                ["maxMs"] = row.MaxMs,
                ["timeouts"] = row.Timeouts,
            });
        }
        return data.ToJsonString();
    }
}