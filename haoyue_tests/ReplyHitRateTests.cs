using Haoyue.Runtime.Data;

namespace Haoyue.Tests;

/// <summary>
/// 回复命中率专项护栏：问句填充词不进 token、长句按内容词覆盖率排序、
/// 事实层中文整句可按内容词命中而不是退回按置信度补位。
/// </summary>
public class ReplyHitRateTests
{
    [Fact]
    public void BuildTokens_StripsQuestionFillers_KeepsContentTerms()
    {
        var tokens = KnowledgeSearchRanker.BuildTokens("请问数据库连接字符串应该怎么配置？");
        var exact = tokens.SelectMany(t => t.ExactVariants).ToHashSet(StringComparer.Ordinal);

        Assert.DoesNotContain("怎么", exact);
        Assert.DoesNotContain("请问", exact);
        Assert.DoesNotContain("应该", exact);
        Assert.Contains("配置", exact);
        Assert.Contains(tokens, t => t.ExactVariants.Contains("连接"));
        Assert.Contains(tokens, t => t.ExactVariants.Contains("数据库连接字符串"));
    }

    [Fact]
    public void LongQuestion_PrefersContentMatch_OverFillerOnlyEntry()
    {
        var real = new KnowledgeEntry(1, "数据库连接", "连接字符串在 appsettings.json 的配置节点中设置。", "database", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
        var filler = new KnowledgeEntry(2, "常见问题说明", "怎么处理问题，什么情况需要检查，应该如何处理。", "faq", "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z");

        var ranked = KnowledgeSearchRanker.Rank([real, filler], "请问数据库连接字符串应该怎么配置？", limit: 5);

        Assert.NotEmpty(ranked);
        Assert.Equal("数据库连接", ranked[0].Title);
    }

    [Fact]
    public void ExtractTerms_MatchesUnspacedChineseSentence()
    {
        var query = KnowledgeSearchRanker.ExtractTerms("日志文件一般放在什么位置").ToHashSet(StringComparer.Ordinal);
        var fact = KnowledgeSearchRanker.ExtractTerms("运行日志在运行时目录的 logs 子目录").ToHashSet(StringComparer.Ordinal);

        Assert.Contains("日志", query);
        Assert.Contains("日志", fact);
        Assert.True(query.Overlaps(fact), "中文整句与事实句应有共同内容词");
    }
}