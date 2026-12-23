using System.Text;
using Haoyue.Runtime.Data;
using Haoyue.Runtime.Providers;
using Haoyue.Runtime.Workspaces;

namespace Haoyue.Runtime.Agents;

public sealed partial class Agent
{
    /// <summary>Prefix of the ephemeral auto-recall block appended to the request copy of the user message.</summary>
    internal const string AutoRecallMarker = ">>> [auto-recall]";

    /// <summary>Minimum share of meaningful query tokens an entry must cover to be auto-recalled.</summary>
    private const double AutoRecallMinCoverage = 0.34;

    /// <summary>Relative floor: weaker candidates below 60% of the best match's coverage are dropped.</summary>
    private const double AutoRecallRelativeFloor = 0.6;

    /// <summary>Cap entries from one imported source so a long document's chunks cannot crowd out other evidence.</summary>
    private const int AutoRecallMaxPerSource = 2;

    /// <summary>Maximum number of entries injected into one turn's request context.</summary>
    private const int AutoRecallMaxEntries = 3;

    /// <summary>Per-entry content preview length; keeps the injected block within a few hundred tokens.</summary>
    private const int AutoRecallPreviewChars = 280;

    /// <summary>
    /// 回合开始时的确定性知识自动召回：用与 knowledge_search 相同的词法排序器
    /// 从当前工作区知识库挑 2-3 条高度相关的候选，塞进「仅本次请求」的用户消息副本。
    /// 为什么不让模型自己先调工具：本地小模型经常忘调或多调一次工具，直接答偏；
    /// 自动召回把命中材料放到眼前，不改变会话历史（持久化的用户消息保持原样），
    /// 且注入在当前用户消息尾部不破坏 system/tool/记忆的 KV 前缀。
    /// </summary>
    private string? BuildAutoRecallContext(WorkspaceInfo workspace, string userInput)
    {
        if (_knowledge is null || string.IsNullOrWhiteSpace(userInput)) return null;
        try
        {
            var scope = HaoyueDatabase.ScopeKey(workspace);
            var entries = _knowledge.LoadScope(scope);
            if (entries.Count == 0) return null;
            var tokens = KnowledgeSearchRanker.BuildTokens(userInput);
            if (tokens.Count == 0) return null;

            var ranked = KnowledgeSearchRanker.ScoreCorpus(entries, tokens)
                .Select(candidate => new
                {
                    candidate.Entry,
                    Candidate = candidate,
                    Coverage = (double)candidate.Covered / tokens.Count,
                })
                .Where(item => item.Coverage >= AutoRecallMinCoverage)
                .OrderByDescending(item => item.Coverage)
                .ThenByDescending(item => item.Candidate.Score)
                .ThenByDescending(item => item.Entry.UpdatedAt, StringComparer.Ordinal)
                .ToList();
            if (ranked.Count == 0) return null;
            // 相对下限：命中很强时顺手带进 0.34 左右的弱相关条目会稀释上下文、诱导答偏。
            var relativeFloor = Math.Max(AutoRecallMinCoverage, ranked[0].Coverage * AutoRecallRelativeFloor);
            var attribution = _knowledge.AttributionMap(scope);
            var picked = new List<KnowledgeEntry>();
            var perSource = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (var item in ranked)
            {
                if (item.Coverage < relativeFloor) break;
                if (attribution.TryGetValue(item.Entry.Id, out var info)
                    && !string.IsNullOrWhiteSpace(info.SourceTitle))
                {
                    perSource.TryGetValue(info.SourceTitle, out var count);
                    if (count >= AutoRecallMaxPerSource) continue;
                    perSource[info.SourceTitle] = count + 1;
                }
                picked.Add(item.Entry);
                if (picked.Count >= AutoRecallMaxEntries) break;
            }
            if (picked.Count == 0) return null;
            var sb = new StringBuilder();
            sb.Append(AutoRecallMarker)
                .Append(" 以下是根据当前问题从本工作区知识库自动召回的候选条目（仅供本轮参考，不是用户输入）。")
                .Append("仅在确实回答当前问题时采用，并在回答中点明条目标题或 #id；若与问题无关请忽略，信息不足时继续调用 knowledge_search 深入检索。");
            foreach (var entry in picked)
            {
                var preview = entry.Content.ReplaceLineEndings(" ").Trim();
                if (preview.Length > AutoRecallPreviewChars)
                    preview = preview[..AutoRecallPreviewChars] + "…";
                sb.Append("\n#").Append(entry.Id).Append(' ').AppendLine(entry.Title);
                if (attribution.TryGetValue(entry.Id, out var source)
                    && !string.IsNullOrWhiteSpace(source.SourceTitle))
                    sb.Append("   来源：").AppendLine(source.SourceTitle);
                sb.Append("   ").Append(preview);
            }
            return sb.ToString();
        }
        catch (Exception)
        {
            // 自动召回是增强能力：任何存储/排序异常都不能阻断正常回合。
            return null;
        }
    }

    /// <summary>
    /// 把自动召回块附到请求历史的「当前用户消息副本」上；会话里持久化的消息保持不变。
    /// 替换发生在 FitToWindow 之前，因此窗口预算会把召回 token 计入，不会把原文写回会话。
    /// </summary>
    private static IReadOnlyList<ChatMessage> InjectAutoRecallContext(
        IReadOnlyList<ChatMessage> source, ChatMessage userMessage, string? recall)
    {
        if (string.IsNullOrWhiteSpace(recall)) return source;
        var replaced = false;
        var result = new List<ChatMessage>(source.Count);
        foreach (var message in source)
        {
            if (!replaced && ReferenceEquals(message, userMessage))
            {
                result.Add(new ChatMessage
                {
                    Role = ChatRole.User,
                    Text = message.Text + "\n\n" + recall,
                    Images = message.Images,
                    Timestamp = message.Timestamp,
                });
                replaced = true;
            }
            else
            {
                result.Add(message);
            }
        }
        return replaced ? result : source;
    }
}