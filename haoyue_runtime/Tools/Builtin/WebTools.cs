using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Haoyue.Runtime.Configuration;
using Haoyue.Runtime.Prompts;

namespace Haoyue.Runtime.Tools.Builtin;

internal sealed record WebSearchResult(string Title, string Url, string Snippet);

/// <summary>Searches the public web through Google, Bing, or Baidu and returns concise result links.</summary>
public sealed class WebSearchTool(IPromptProvider prompts) : BuiltinTool(prompts)
{
    public override bool RequiresWorkspace => false;
    public override bool RequiresNetwork => true;
    private static readonly HttpClient HttpClient = new(new HttpClientHandler
    {
        AllowAutoRedirect = true,
        AutomaticDecompression = System.Net.DecompressionMethods.All,
    })
    {
        Timeout = TimeSpan.FromSeconds(30)
    };

    private static readonly Lock GoogleProbeGate = new();
    private static DateTimeOffset _googleProbeAt = DateTimeOffset.MinValue;
    private static bool _googleProbeAvailable;

    public override string Name => "web_search";
    public override string StatusLabel => "Searching web";

    public override JsonObject ParameterSchema => ToolSchema.Object(
        ("query", ToolSchema.String("Search query"), true),
        // enum constraint: the model sees the valid values up front instead of
        // burning a round trip on an execution-time validation error.
        ("engine", ToolSchema.String("Search engine: auto, google, bing, or baidu. Default auto.", "auto", "google", "bing", "baidu"), false),
        ("max_results", ToolSchema.Integer("Maximum results to return, default 8"), false));

    public override async Task<ToolResult> ExecuteAsync(JsonObject arguments, ToolContext context, CancellationToken ct)
    {
        var query = GetString(arguments, "query");
        if (string.IsNullOrWhiteSpace(query))
            return ToolResult.Fail("query is required.");

        var requestedEngine = (GetString(arguments, "engine") ?? "auto").Trim().ToLowerInvariant();
        var maxResults = Math.Clamp(GetInt(arguments, "max_results") ?? 8, 1, 20);
        var engines = ResolveEngineOrder(requestedEngine);
        if (engines.Count == 0)
            return ToolResult.Fail("engine must be one of: auto, google, bing, baidu.");

        var notes = new List<string>();
        foreach (var engine in engines)
        {
            ct.ThrowIfCancellationRequested();

            if (engine == "google" && !await IsGoogleAvailableAsync(ct).ConfigureAwait(false))
            {
                notes.Add("google: unavailable or blocked from this network");
                continue;
            }

            try
            {
                var results = await SearchAsync(engine, query, maxResults, ct).ConfigureAwait(false);
                if (results.Count == 0)
                {
                    notes.Add($"{engine}: no parseable results");
                    continue;
                }

                var output = FormatResults(engine, query, results, notes);
                return ToolResult.Ok(context.Truncate(output, "search results"), $"Found {results.Count} results via {engine}");
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                notes.Add($"{engine}: timed out");
            }
            catch (HttpRequestException ex)
            {
                notes.Add($"{engine}: {ex.Message}");
            }
            catch (Exception ex) when (ex is UriFormatException or RegexMatchTimeoutException)
            {
                notes.Add($"{engine}: {ex.Message}");
            }
        }

        var detail = notes.Count == 0 ? "No search engines were tried." : string.Join("\n", notes.Select(n => "- " + n));
        return ToolResult.Fail($"No web search results found for '{query}'.\n{detail}");
    }

    private static IReadOnlyList<string> ResolveEngineOrder(string requestedEngine) => requestedEngine switch
    {
        "auto" or "" => ["google", "bing", "baidu"],
        "google" => ["google", "bing", "baidu"],
        "bing" => ["bing", "baidu"],
        "baidu" => ["baidu", "bing"],
        _ => [],
    };

    private static async Task<bool> IsGoogleAvailableAsync(CancellationToken ct)
    {
        lock (GoogleProbeGate)
        {
            if (DateTimeOffset.UtcNow - _googleProbeAt < TimeSpan.FromMinutes(10))
                return _googleProbeAvailable;
        }

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(TimeSpan.FromSeconds(3));

        var available = false;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, "https://www.google.com/generate_204");
            AddBrowserHeaders(request);
            using var response = await HttpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cts.Token).ConfigureAwait(false);
            available = response.IsSuccessStatusCode || response.StatusCode == System.Net.HttpStatusCode.NoContent;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { }
        catch (HttpRequestException) { }

        lock (GoogleProbeGate)
        {
            _googleProbeAt = DateTimeOffset.UtcNow;
            _googleProbeAvailable = available;
        }
        return available;
    }

    private static async Task<IReadOnlyList<WebSearchResult>> SearchAsync(
        string engine, string query, int maxResults, CancellationToken ct)
    {
        var url = engine switch
        {
            "google" => $"https://www.google.com/search?q={Uri.EscapeDataString(query)}&num={maxResults}&hl=zh-CN",
            "bing" => $"https://www.bing.com/search?q={Uri.EscapeDataString(query)}&count={maxResults}&setlang=zh-CN",
            "baidu" => $"https://www.baidu.com/s?wd={Uri.EscapeDataString(query)}&rn={maxResults}",
            _ => throw new ArgumentOutOfRangeException(nameof(engine), engine, "Unsupported search engine."),
        };

        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        AddBrowserHeaders(request);
        using var response = await HttpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException($"{(int)response.StatusCode} {response.ReasonPhrase}");

        var html = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        return engine switch
        {
            "google" => ExtractGoogleResults(html, maxResults),
            "bing" => ExtractBingResults(html, maxResults),
            "baidu" => ExtractBaiduResults(html, maxResults),
            _ => [],
        };
    }

    private static void AddBrowserHeaders(HttpRequestMessage request)
    {
        request.Headers.UserAgent.ParseAdd("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Haoyue/1.0");
        request.Headers.AcceptLanguage.ParseAdd("zh-CN,zh;q=0.9,en;q=0.8");
    }

    internal static IReadOnlyList<WebSearchResult> ExtractBingResults(string html, int maxResults)
    {
        var results = new List<WebSearchResult>();
        foreach (Match match in Regex.Matches(html, @"<li[^>]*class=""[^""]*\bb_algo\b[^""]*""[^>]*>(?<block>.*?)</li>", RegexOptions.IgnoreCase | RegexOptions.Singleline, TimeSpan.FromSeconds(2)))
        {
            var block = match.Groups["block"].Value;
            var link = Regex.Match(block, @"<h2[^>]*>\s*<a[^>]*href=""(?<url>[^""]+)""[^>]*>(?<title>.*?)</a>", RegexOptions.IgnoreCase | RegexOptions.Singleline, TimeSpan.FromSeconds(1));
            if (!link.Success) continue;

            var snippet = Regex.Match(block, @"<p[^>]*>(?<snippet>.*?)</p>", RegexOptions.IgnoreCase | RegexOptions.Singleline, TimeSpan.FromSeconds(1));
            AddResult(results, link.Groups["title"].Value, link.Groups["url"].Value, snippet.Groups["snippet"].Value, maxResults);
            if (results.Count >= maxResults) break;
        }
        return results;
    }

    internal static IReadOnlyList<WebSearchResult> ExtractGoogleResults(string html, int maxResults)
    {
        var results = new List<WebSearchResult>();
        foreach (Match match in Regex.Matches(html, @"<a[^>]*href=""(?<url>(?:/url\?q=|https?://)[^""]+)""[^>]*>\s*(?:<br\s*/?>)?\s*<h3[^>]*>(?<title>.*?)</h3>", RegexOptions.IgnoreCase | RegexOptions.Singleline, TimeSpan.FromSeconds(2)))
        {
            var afterLink = html[Math.Min(match.Index + match.Length, html.Length)..];
            var snippet = Regex.Match(afterLink, @"<div[^>]*class=""[^""]*(?:VwiC3b|IsZvec|GI74Re)[^""]*""[^>]*>(?<snippet>.*?)</div>", RegexOptions.IgnoreCase | RegexOptions.Singleline, TimeSpan.FromSeconds(1));
            AddResult(results, match.Groups["title"].Value, match.Groups["url"].Value, snippet.Groups["snippet"].Value, maxResults);
            if (results.Count >= maxResults) break;
        }
        return results;
    }

    internal static IReadOnlyList<WebSearchResult> ExtractBaiduResults(string html, int maxResults)
    {
        var results = new List<WebSearchResult>();
        foreach (Match match in Regex.Matches(html, @"<h3[^>]*>\s*<a[^>]*href=""(?<url>[^""]+)""[^>]*>(?<title>.*?)</a>\s*</h3>", RegexOptions.IgnoreCase | RegexOptions.Singleline, TimeSpan.FromSeconds(2)))
        {
            var afterLink = html[Math.Min(match.Index + match.Length, html.Length)..];
            var snippetEnd = afterLink.IndexOf("<h3", StringComparison.OrdinalIgnoreCase);
            var snippetBlock = snippetEnd > 0 ? afterLink[..Math.Min(snippetEnd, 1600)] : afterLink[..Math.Min(afterLink.Length, 1600)];
            AddResult(results, match.Groups["title"].Value, match.Groups["url"].Value, snippetBlock, maxResults);
            if (results.Count >= maxResults) break;
        }
        return results;
    }

    private static void AddResult(List<WebSearchResult> results, string rawTitle, string rawUrl, string rawSnippet, int maxResults)
    {
        if (results.Count >= maxResults) return;

        var url = NormalizeUrl(rawUrl);
        if (url is null) return;
        if (results.Any(r => string.Equals(r.Url, url, StringComparison.OrdinalIgnoreCase))) return;

        var title = CleanInlineText(rawTitle);
        if (title.Length == 0) return;

        var snippet = CleanInlineText(rawSnippet);
        if (snippet.Length > 260) snippet = snippet[..260] + "...";
        results.Add(new WebSearchResult(title, url, snippet));
    }

    private static string? NormalizeUrl(string rawUrl)
    {
        var url = System.Net.WebUtility.HtmlDecode(rawUrl).Trim();
        if (url.StartsWith("/url?", StringComparison.OrdinalIgnoreCase))
        {
            var query = url[(url.IndexOf('?') + 1)..];
            foreach (var part in query.Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                var pieces = part.Split('=', 2);
                if (pieces.Length == 2 && pieces[0] == "q")
                {
                    url = Uri.UnescapeDataString(pieces[1].Replace('+', ' '));
                    break;
                }
            }
        }

        return url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
               url.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
            ? url
            : null;
    }

    private static string CleanInlineText(string html)
    {
        var text = WebFetchTool.ExtractMainText(html).ReplaceLineEndings(" ");
        return Regex.Replace(text, @"\s+", " ", RegexOptions.None, TimeSpan.FromSeconds(1)).Trim();
    }

    private static string FormatResults(string engine, string query, IReadOnlyList<WebSearchResult> results, IReadOnlyList<string> notes)
    {
        var sb = new StringBuilder();
        sb.Append("Search query: ").AppendLine(query);
        sb.Append("Engine: ").AppendLine(engine);
        if (notes.Count > 0)
        {
            sb.AppendLine("Notes:");
            foreach (var note in notes) sb.Append(" - ").AppendLine(note);
        }
        sb.AppendLine();

        for (var i = 0; i < results.Count; i++)
        {
            var result = results[i];
            sb.Append(i + 1).Append(". ").AppendLine(result.Title);
            sb.Append("   URL: ").AppendLine(result.Url);
            if (result.Snippet.Length > 0)
                sb.Append("   Snippet: ").AppendLine(result.Snippet);
        }
        return sb.ToString().TrimEnd();
    }
}

/// <summary>
/// Fetches web page content, strips HTML markup, and returns readable markdown-like text.
/// 外部网站访问受「允许的网站」白名单约束（config.web.allowedSites）：列表非空时仅放行
/// 列表中的站点与 localhost（127.x / ::1 同理），支持 https://*.example.com 子域通配；
/// 列表为空则不限制。每次执行现读配置，桌面端增删立即生效。
/// </summary>
public sealed class WebFetchTool(IPromptProvider prompts, IConfigStore configStore) : BuiltinTool(prompts)
{
    public override bool RequiresWorkspace => false;
    public override bool RequiresNetwork => true;
    private static readonly HttpClient HttpClient = new(new HttpClientHandler
    {
        AllowAutoRedirect = true,
        AutomaticDecompression = System.Net.DecompressionMethods.All,
    })
    {
        Timeout = TimeSpan.FromSeconds(30)
    };

    public override string Name => "web_fetch";
    public override string StatusLabel => "Fetching web page";

    public override JsonObject ParameterSchema => ToolSchema.Object(
        ("url", ToolSchema.String("HTTP or HTTPS URL to fetch content from"), true),
        ("max_chars", ToolSchema.Integer("Maximum characters of text to extract, default 10000"), false));

    public override async Task<ToolResult> ExecuteAsync(JsonObject arguments, ToolContext context, CancellationToken ct)
    {
        var url = GetString(arguments, "url");
        if (string.IsNullOrWhiteSpace(url))
            return ToolResult.Fail("url is required.");

        if (!url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            url = "https://" + url;
        }

        // 允许的网站：与 sysinfo/bash 沙箱一样属运行时强制（模型无法绕过）。
        var rules = WebSiteAllowlist.Parse(configStore.Config.Web?.AllowedSites ?? []);
        var (allowed, denyReason) = WebSiteAllowlist.Evaluate(url, rules);
        if (!allowed)
        {
            context.Events.Publish(new Haoyue.Runtime.Events.WarningEvent(
                $"web_fetch 被允许的网站白名单拒绝：{url}"));
            return ToolResult.Fail(denyReason!);
        }

        // H-B: 模型请求的 max_chars 不再是绝对常量——收敛进本模型的自适应工具输出
        // 预算（context.MaxOutputChars），超长页面不再绕过窗口预算撑爆上下文。
        var maxChars = Math.Clamp(
            GetInt(arguments, "max_chars") ?? 10_000, 500, Math.Max(500, context.MaxOutputChars));

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            request.Headers.UserAgent.ParseAdd("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Haoyue/1.0");

            using var response = await HttpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                var status = (int)response.StatusCode;
                var transient = status == 429 || status >= 500;
                return ToolResult.Fail(
                    $"HTTP request to {url} failed with status code {status} ({response.ReasonPhrase}).",
                    $"http_{status}", retryable: transient,
                    retryAfterMs: response.Headers.RetryAfter?.Delta is { } wait ? (int)wait.TotalMilliseconds : 500);
            }

            // Content-type branching (L1): binary resources used to run through the HTML
            // strip pipeline and return mojibake. Redirect the model to a suitable tool
            // instead of polluting the context window.
            var mediaType = response.Content.Headers.ContentType?.MediaType ?? "";
            if (mediaType.StartsWith("image/", StringComparison.OrdinalIgnoreCase)
                || mediaType.StartsWith("audio/", StringComparison.OrdinalIgnoreCase)
                || mediaType.StartsWith("video/", StringComparison.OrdinalIgnoreCase)
                || mediaType.Contains("pdf", StringComparison.OrdinalIgnoreCase)
                || mediaType.Contains("octet-stream", StringComparison.OrdinalIgnoreCase)
                || mediaType.Contains("zip", StringComparison.OrdinalIgnoreCase)
                || mediaType.Contains("gzip", StringComparison.OrdinalIgnoreCase))
            {
                return ToolResult.Fail(
                    $"{url} 是二进制资源（Content-Type: {mediaType}），web_fetch 只返回文本。"
                    + "如需该资源，请改用 bash 工具下载后按格式处理。");
            }

            var rawContent = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            // Only HTML (and unknown types, for compatibility) go through tag stripping;
            // plain text / JSON / XML return as-is so structure is preserved.
            var isMarkup = mediaType.Length == 0
                || mediaType.Contains("html", StringComparison.OrdinalIgnoreCase)
                || mediaType.Contains("xml", StringComparison.OrdinalIgnoreCase);
            var extractedText = isMarkup ? ExtractMainText(rawContent) : rawContent;

            if (extractedText.Length > maxChars)
            {
                // H-B: head+tail 折叠中段——文章结论与关键数据常在尾部，头截断会丢掉。
                var body = Math.Max(2, maxChars - 96);
                var tailChars = Math.Max(1, (int)(body * 0.3));
                extractedText = extractedText[..(body - tailChars)]
                    + $"\n… [middle omitted: {extractedText.Length - maxChars} chars] …\n"
                    + extractedText[^tailChars..];
            }

            var summary = $"Fetched {extractedText.Length} characters from {url}";
            return ToolResult.Ok(extractedText, summary);
        }
        catch (HttpRequestException ex)
        {
            return ToolResult.Fail($"Network error fetching {url}: {ex.Message}", "network_error", retryable: true, retryAfterMs: 400);
        }
        catch (TaskCanceledException)
        {
            return ToolResult.Fail($"Request to {url} timed out.", "timeout", retryable: true, retryAfterMs: 400);
        }
        catch (Exception ex)
        {
            return ToolResult.Fail($"Failed to fetch {url}: {ex.Message}");
        }
    }

    internal static string ExtractMainText(string html)
    {
        if (string.IsNullOrWhiteSpace(html)) return "(empty response)";

        // Remove script and style tags completely
        var clean = Regex.Replace(html, @"<(script|style)[^>]*?>.*?</\1>", "", RegexOptions.IgnoreCase | RegexOptions.Singleline);
        // Replace common block breaks with newlines
        clean = Regex.Replace(clean, @"</(p|h[1-6]|li|tr|div)>", "\n", RegexOptions.IgnoreCase);
        clean = Regex.Replace(clean, @"<br\s*/?>", "\n", RegexOptions.IgnoreCase);
        // Strip remaining HTML tags
        clean = Regex.Replace(clean, @"<[^>]+>", "");
        // Decode HTML entities
        clean = System.Net.WebUtility.HtmlDecode(clean);
        // Clean up excessive blank lines
        clean = Regex.Replace(clean, @"\n\s*\n+", "\n\n");

        return clean.Trim();
    }
}
