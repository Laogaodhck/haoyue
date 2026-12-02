namespace Haoyue.Tests;

/// <summary>
/// 团体运行索引是进程级单文件（<c>team-runs-index.json</c>）：<c>TeamRunner</c> 写入条目，
/// <c>TeamRunReconciler.ReconcileOnStartup</c> 会遍历整份索引并清空它。两个测试类都在并行集合里跑时，
/// 另一边的 TeamRunner 只要恰好写入一条 running 条目，对账计数就会多出 1（CI 上曾出现 expected 1 / actual 2），
/// 清空索引也会把对方的数据一起抹掉。触碰索引的测试因此放进这个不并行的集合串行执行。
/// </summary>
[CollectionDefinition(Name, DisableParallelization = true)]
public sealed class TeamRunCollection
{
    public const string Name = "team-run-index";
}
