using System.Text;

namespace Haoyue.Runtime.Data;

/// <summary>
/// One query token after normalization, synonym expansion and CJK bigram slicing.
/// ExactVariants are matched with plain substring Contains; FuzzyVariants (whole
/// words only, no bigrams) are used by the edit-distance fallback when no exact
/// candidate matched at all.
/// </summary>
public sealed record KnowledgeQueryToken(IReadOnlyList<string> ExactVariants, IReadOnlyList<string> FuzzyVariants);

/// <summary>
/// Query-side ranking for KnowledgeStore.Search, tuned for mixed Chinese/English
/// knowledge bases. Substring matching stays the workhorse (SQLite tokenizers do
/// not segment CJK, see KnowledgeStore), but the raw user query is preprocessed
/// before it is scored:
///   1. Normalization (FormKC folds full-width punctuation/letters to ASCII, then
///      lowercases) applied identically to the query and to entry text.
///   2. CJK bigram slicing: an unspaced Chinese question like "数据库连接怎么配置"
///      is no longer one long term that must appear verbatim; its 2-char slices
///      can match entry substrings independently.
///   3. Synonym expansion for common technical terms ("编译" also finds entries
///      that only say "构建/打包", "登陆" also finds "登录").
///   4. Coverage-first ranking: entries matching more of the user's tokens rank
///      above entries that hit one token many times.
///   5. Edit-distance fallback on title/tags when nothing matched exactly, so a
///      single typo ("pnpm" typed as "puipm") still surfaces the right entry.
/// Entry scoring weights are unchanged from the legacy algorithm (title +3,
/// content +2, tags +2, counted once per token per field), so single-keyword
/// queries keep their old relative order.
/// </summary>
public static class KnowledgeSearchRanker
{
    // Synonyms live in KnowledgeTuning (built-in defaults + user-editable
    // ~/.haoyue/knowledge/synonyms.txt, hot-reloaded). Weights and fuzzy
    // thresholds are named constants there too.

    public static string Normalize(string? text)
    {
        if (string.IsNullOrEmpty(text)) return string.Empty;
        // FormKC folds full-width forms (ＰＹＴＨＯＮ，：？) into ASCII equivalents;
        // CJK ideographs are untouched. Lowercasing replaces the old
        // OrdinalIgnoreCase Contains because both sides go through the same path.
        return text.Normalize(NormalizationForm.FormKC).ToLowerInvariant();
    }

    public static bool ContainsCjk(string text)
    {
        foreach (var ch in text)
        {
            if (ch is >= '\u3400' and <= '\u9FFF' or >= '\uF900' and <= '\uFAFF')
                return true;
        }
        return false;
    }

    private static readonly char[] QuerySeparators =
        [' ', '\t', '\n', '\r', ',', '，', '。', '?', '？', '!', '！', '、', ';', '；', '：',
         '(', ')', '（', '）', '[', ']', '【', '】', '{', '}', '“', '”', '"', '\'', '‘', '’', '《', '》'];

    /// <summary>
    /// Chinese question/filler phrases stripped before tokenization. Without this,
    /// a polite question like 「连接字符串应该怎么配置」 spends half its bigrams on
    /// 「怎么」「应该」 and any entry mentioning those fillers ties with the real answer.
    /// Longest phrases are matched first so 「怎么办」 is not split into 「怎么」+「办」.
    /// </summary>
    private static readonly string[] CjkStopPhrases =
    [
        "什么时候", "为什么", "怎么样", "怎么办", "是不是", "有没有", "有哪些", "是什么", "在哪里", "的时候",
        "怎么", "如何", "怎样", "什么", "哪里", "哪个", "哪些", "请问", "是否", "能否", "可以",
        "应该", "需要", "一下", "这个", "那个", "这些", "那些", "我们", "你们", "他们", "帮我",
        "告诉", "说明", "介绍", "解释", "关于", "对于", "以及", "或者", "但是", "因为", "所以",
        "怎么做", "怎么做", "该如何",
    ];

    /// <summary>Standalone CJK/English filler tokens ignored when they are a whole word.</summary>
    private static readonly HashSet<string> StopWords = new(StringComparer.Ordinal)
    {
        "的", "了", "呢", "吧", "啊", "呀", "吗", "么", "着", "过", "和", "与", "及", "或", "在", "是",
        "有", "把", "被", "给", "让", "对", "就", "也", "都", "还", "很", "太", "更", "最", "不", "没",
        "a", "an", "the", "is", "are", "was", "were", "be", "to", "of", "in", "on", "for", "and", "or",
        "how", "what", "why", "where", "which", "can", "could", "should", "would", "do", "does", "did",
        "i", "we", "you", "it", "this", "that", "with", "from", "about", "me", "please", "there",
    };

    /// <summary>Bigrams made purely of question scaffolding — never emitted as tokens.</summary>
    private static readonly HashSet<string> StopBigrams = new(StringComparer.Ordinal)
    {
        "怎么", "么办", "么样", "如何", "怎样", "什么", "哪里", "哪个", "哪些", "是否", "能否", "可以",
        "应该", "需要", "一下", "这个", "那个", "这些", "那些", "我们", "你们", "他们", "请问", "告诉",
        "说明", "介绍", "解释", "关于", "对于", "以及", "或者", "但是", "因为", "所以", "时候", "多少",
        "是不是", "有没有", "有哪些", "是什么", "在哪里", "为什么", "怎么样", "怎么办",
    };

    private static readonly HashSet<char> TrailingParticles = ['的', '了', '呢', '吧', '啊', '呀', '吗', '么'];

    /// <summary>Splits normalized text on whitespace and sentence punctuation, keeping URL/path/code characters intact.</summary>
    internal static IReadOnlyList<string> SplitQueryWords(string normalized) =>
        normalized.Split(QuerySeparators, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    /// <summary>Strips leading/trailing modal particles from a segment ("配置的" → "配置").</summary>
    private static string TrimParticles(string segment)
    {
        var start = 0;
        var end = segment.Length;
        while (start < end && TrailingParticles.Contains(segment[start])) start++;
        while (end > start && TrailingParticles.Contains(segment[end - 1])) end--;
        return segment[start..end];
    }

    /// <summary>Splits a CJK word around question/filler phrases, yielding the content-bearing segments.</summary>
    private static IReadOnlyList<string> SplitCjkSegments(string word)
    {
        var segments = new List<string>();
        var current = new StringBuilder();
        var i = 0;
        while (i < word.Length)
        {
            string? matched = null;
            foreach (var phrase in CjkStopPhrases)
            {
                if (i + phrase.Length <= word.Length && word.AsSpan(i, phrase.Length).SequenceEqual(phrase))
                {
                    matched = phrase;
                    break;
                }
            }
            if (matched is not null)
            {
                if (current.Length > 0)
                {
                    segments.Add(current.ToString());
                    current.Clear();
                }
                i += matched.Length;
            }
            else
            {
                current.Append(word[i]);
                i++;
            }
        }
        if (current.Length > 0) segments.Add(current.ToString());
        return segments;
    }

    /// <summary>Meaningful CJK bigrams of one segment; stop bigrams and non-CJK slices are skipped.</summary>
    private static IEnumerable<string> CjkBigrams(string segment)
    {
        for (var i = 0; i + 2 <= segment.Length; i++)
        {
            var gram = segment.Substring(i, 2);
            if (!ContainsCjk(gram) || StopBigrams.Contains(gram)) continue;
            yield return gram;
        }
    }

    /// <summary>
    /// Normalizes the query, splits on sentence punctuation, removes question/filler
    /// phrases and merges synonyms. Every meaningful segment and CJK bigram becomes its
    /// OWN token, so coverage is real: a long question now needs most of its content
    /// terms to match instead of one common bigram counting as a full hit.
    /// </summary>
    public static IReadOnlyList<KnowledgeQueryToken> BuildTokens(string? query)
    {
        var normalized = Normalize(query);
        if (normalized.Length == 0) return [];

        var synonyms = KnowledgeTuning.Synonyms;
        var tokens = new List<KnowledgeQueryToken>();
        var seen = new HashSet<string>(StringComparer.Ordinal);

        void Emit(string term, bool allowFuzzy)
        {
            if (term.Length == 0 || StopWords.Contains(term) || StopBigrams.Contains(term)) return;
            if (!seen.Add(term)) return;

            var exact = new List<string> { term };
            var fuzzy = new List<string>();
            if (allowFuzzy && term.Length >= 2 && term.Length <= 8) fuzzy.Add(term);

            if (synonyms.TryGetValue(term, out var termSynonyms))
            {
                foreach (var synonym in termSynonyms)
                {
                    if (synonym.Length == 0) continue;
                    if (!exact.Contains(synonym, StringComparer.Ordinal)) exact.Add(synonym);
                    if (allowFuzzy && synonym.Length >= 2 && synonym.Length <= 8
                        && !fuzzy.Contains(synonym, StringComparer.Ordinal))
                        fuzzy.Add(synonym);
                }
            }
            tokens.Add(new KnowledgeQueryToken(exact, fuzzy));
        }

        foreach (var raw in SplitQueryWords(normalized))
        {
            if (raw.Length == 0 || StopWords.Contains(raw)) continue;

            if (ContainsCjk(raw) && raw.Length > 2)
            {
                var segments = SplitCjkSegments(raw)
                    .Select(TrimParticles)
                    .Where(segment => segment.Length > 0)
                    .ToList();
                if (segments.Count == 0) continue;
                foreach (var segment in segments)
                {
                    if (StopWords.Contains(segment)) continue;
                    Emit(segment, allowFuzzy: true);
                    if (!ContainsCjk(segment) || segment.Length <= 2) continue;
                    foreach (var bigram in CjkBigrams(segment))
                        Emit(bigram, allowFuzzy: false);
                }
            }
            else
            {
                Emit(raw, allowFuzzy: true);
            }
        }
        return tokens;
    }

    /// <summary>
    /// Shared symmetric term extraction for relevance scoring outside knowledge search
    /// (project facts, conflict detection): normalized words + stopword-free CJK
    /// bigrams, so an unspaced Chinese question overlaps a Chinese fact sentence.
    /// </summary>
    public static IReadOnlyList<string> ExtractTerms(string? text)
    {
        var normalized = Normalize(text);
        if (normalized.Length == 0) return [];

        var terms = new HashSet<string>(StringComparer.Ordinal);
        foreach (var raw in SplitQueryWords(normalized))
        {
            if (raw.Length == 0 || StopWords.Contains(raw)) continue;
            terms.Add(raw);
            if (!ContainsCjk(raw) || raw.Length <= 2) continue;

            foreach (var segment in SplitCjkSegments(raw).Select(TrimParticles))
            {
                if (segment.Length == 0 || StopWords.Contains(segment)) continue;
                terms.Add(segment);
                if (!ContainsCjk(segment) || segment.Length <= 2) continue;
                foreach (var bigram in CjkBigrams(segment))
                    if (!StopWords.Contains(bigram)) terms.Add(bigram);
            }
        }
        return terms.ToList();
    }

    /// <summary>
    /// Scores one entry against the tokens: title +3, content +2, tags +2, counted
    /// once per token per field no matter how many of its variants matched (keeps
    /// bigrams and synonyms from inflating the score). Returns the score and how
    /// many tokens were covered at all.
    /// </summary>
    public static (int Score, int Covered) ScoreEntry(
        string title, string content, string tags, IReadOnlyList<KnowledgeQueryToken> tokens)
    {
        var score = 0;
        var covered = 0;
        foreach (var token in tokens)
        {
            var inTitle = false;
            var inContent = false;
            var inTags = false;
            foreach (var variant in token.ExactVariants)
            {
                if (!inTitle && title.Contains(variant, StringComparison.Ordinal)) inTitle = true;
                if (!inContent && content.Contains(variant, StringComparison.Ordinal)) inContent = true;
                if (!inTags && tags.Length > 0 && tags.Contains(variant, StringComparison.Ordinal)) inTags = true;
            }
            var tokenScore = (inTitle ? KnowledgeTuning.TitleWeight : 0)
                             + (inContent ? KnowledgeTuning.ContentWeight : 0)
                             + (inTags ? KnowledgeTuning.TagsWeight : 0);
            if (tokenScore > 0)
            {
                score += tokenScore;
                covered++;
            }
        }
        return (score, covered);
    }

    /// <summary>
    /// Corpus-wide lexical pass: verbatim scoring first, and only when *nothing* matched
    /// verbatim does the edit-distance fallback on short fields run, so one typo does not
    /// blank the result set. Shared by <see cref="Rank"/> and the hybrid channel — the
    /// semantic path used to re-implement only the verbatim half, which silently made
    /// typo-tolerance disappear as soon as an embedding model was configured.
    /// <paramref name="Fuzzy"/> marks entries whose evidence came from that fallback:
    /// their per-token score is 1 rather than 3+2+2, so an absolute normalization keeps
    /// them a tier below verbatim matches instead of pretending they are equal.
    /// </summary>
    public static IReadOnlyList<(KnowledgeEntry Entry, int Score, int Covered, bool Fuzzy)> ScoreCorpus(
        IEnumerable<KnowledgeEntry> entries, IReadOnlyList<KnowledgeQueryToken> tokens)
    {
        if (tokens.Count == 0) return [];
        var materialized = entries as IReadOnlyList<KnowledgeEntry> ?? entries.ToList();
        var scored = new List<(KnowledgeEntry, int, int, bool)>();
        foreach (var entry in materialized)
        {
            var (score, covered) = ScoreEntry(
                Normalize(entry.Title), Normalize(entry.Content), Normalize(entry.Tags), tokens);
            if (score > 0) scored.Add((entry, score, covered, false));
        }

        if (scored.Count == 0)
        {
            // Nothing matched verbatim — fall back to edit-distance matching on
            // short fields. Bigrams are excluded from fuzzy matching (too small to be meaningful).
            foreach (var entry in materialized)
            {
                var title = Normalize(entry.Title);
                var tags = Normalize(entry.Tags);
                var score = 0;
                var covered = 0;
                foreach (var token in tokens)
                {
                    var hit = token.FuzzyVariants.Any(variant =>
                        FuzzyContains(title, variant) ||
                        (tags.Length > 0 && FuzzyContains(tags, variant)));
                    if (hit)
                    {
                        score += 1;
                        covered++;
                    }
                }
                if (score > 0) scored.Add((entry, score, covered, true));
            }
        }
        return scored;
    }

    /// <summary>
    /// Ranks entries for a query. Exact matches (if any) win; otherwise a fuzzy
    /// pass over title/tags gives typo tolerance. Ordering: token coverage first,
    /// then score, then recency — identical to the legacy order for single-token
    /// queries.
    /// </summary>
    public static IReadOnlyList<KnowledgeEntry> Rank(IEnumerable<KnowledgeEntry> entries, string? query, int limit)
    {
        var tokens = BuildTokens(query);
        if (tokens.Count == 0) return [];

        var scored = ScoreCorpus(entries, tokens);
        return scored
            .OrderByDescending(c => (double)c.Covered / tokens.Count)
            .ThenByDescending(c => c.Score)
            .ThenByDescending(c => c.Entry.UpdatedAt, StringComparer.Ordinal)
            .Take(limit)
            .Select(c => c.Entry)
            .ToList();
    }

    /// <summary>
    /// True when any substring of text is within maxDistance edits of pattern
    /// (classic rolled-row substring edit distance). Used only on title/tags,
    /// which are short enough for the O(len*len) scan.
    /// </summary>
    public static bool FuzzyContains(string text, string pattern, int maxDistance = -1)
    {
        if (pattern.Length == 0 || text.Length == 0) return false;
        if (maxDistance < 0)
            maxDistance = pattern.Length <= KnowledgeTuning.FuzzyShortWordLength
                ? KnowledgeTuning.FuzzyShortWordDistance
                : KnowledgeTuning.FuzzyLongWordDistance;
        if (maxDistance == 0 || text.Contains(pattern, StringComparison.Ordinal)) return true;

        var m = pattern.Length;
        var n = text.Length;
        var previous = new int[n + 1];
        var current = new int[n + 1];
        // previous[j] = distance(pattern prefix, text prefix j); row 0 is all
        // zeros because the pattern may start anywhere in the text.
        for (var i = 1; i <= m; i++)
        {
            current[0] = i;
            for (var j = 1; j <= n; j++)
            {
                var substitution = previous[j - 1] + (pattern[i - 1] == text[j - 1] ? 0 : 1);
                var deletion = previous[j] + 1;
                var insertion = current[j - 1] + 1;
                var best = substitution <= deletion ? substitution : deletion;
                if (insertion < best) best = insertion;
                current[j] = best;
            }
            (previous, current) = (current, previous);
        }
        for (var j = 0; j <= n; j++)
        {
            if (previous[j] <= maxDistance) return true;
        }
        return false;
    }
}
