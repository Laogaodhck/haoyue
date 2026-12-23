using Haoyue.Runtime.Providers;

namespace Haoyue.Runtime.Agents;

/// <summary>
/// Signals that indicate a turn is struggling or is intrinsically multi-step; used by
/// <see cref="AgentReasoningPolicy"/> to decide whether the configured reasoning depth
/// should be raised for upcoming model steps.
/// </summary>
internal readonly record struct ReasoningSignals(
    int ConsecutiveFailures,
    bool StrategyPivotNudged,
    bool NoProgressNudged,
    bool RepairAttempted,
    bool MultiStepTask);

/// <summary>
/// Adaptive reasoning depth: keeps the user's configured level for normal steps, but
/// automatically raises it when a multi-step task starts at Low, when a tool keeps
/// failing / a strategy pivot or no-progress notice fired, or when the build verifier
/// sent the turn into repair. Never lowers an explicit level, never exceeds Max (XHigh
/// and Ultra stay opt-in), and never turns thinking back on when the user chose None.
/// </summary>
internal static class AgentReasoningPolicy
{
    public static ReasoningLevel Resolve(ReasoningLevel requested, ReasoningSignals signals)
    {
        // 关闭思考是用户的明确选择（省 token / 本地算力不足），自动策略不得覆盖。
        if (requested == ReasoningLevel.None) return ReasoningLevel.None;

        var level = requested;
        // 多步任务以低档起手时至少给到中档：拆解与验证需要的基本推理预算。
        if (signals.MultiStepTask && level == ReasoningLevel.Low) level = ReasoningLevel.Medium;

        var boosts = 0;
        if (signals.ConsecutiveFailures >= 2) boosts++;
        if (signals.StrategyPivotNudged || signals.ConsecutiveFailures >= 4) boosts++;
        if (signals.NoProgressNudged) boosts++;
        if (signals.RepairAttempted) boosts++;
        // 一次最多抬两档：失败再严重也不会从 Low 一步跳到扩展档位。
        boosts = Math.Min(boosts, 2);
        for (var i = 0; i < boosts; i++) level = Escalate(level);
        return level;
    }

    private static ReasoningLevel Escalate(ReasoningLevel level) => level switch
    {
        ReasoningLevel.Low => ReasoningLevel.Medium,
        ReasoningLevel.Medium => ReasoningLevel.High,
        ReasoningLevel.High => ReasoningLevel.Max,
        _ => level,
    };
}