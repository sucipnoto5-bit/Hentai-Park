using System.Collections.Concurrent;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Park.Core;
using Park.Core.Localization;
using Park.Engine.Sources;

namespace Park.App.Services;

internal static class ContentTranslation
{
    private static readonly ConcurrentDictionary<(string Target, string Text), string> SearchCache = new();

    private static readonly IReadOnlyDictionary<(string Keyword, string Target), string> CuratedSearchTerms =
        new Dictionary<(string, string), string>
        {
            [("抖音", "en")] = "tiktok",
            [("抖音", "ja")] = "ティックトック",
            [("抖音", "ko")] = "틱톡",
            [("原神", "en")] = "genshin impact",
            [("原神", "ja")] = "原神",
            [("原神", "ko")] = "원신",
            [("牛头人", "en")] = "ntr",
            [("牛头人", "ja")] = "寝取り",
            [("黑丝", "en")] = "black stockings",
            [("黑丝", "ja")] = "黒スト",
            [("白丝", "en")] = "white stockings",
            [("白丝", "ja")] = "白スト",
            [("丝袜", "en")] = "stockings",
            [("丝袜", "ja")] = "ストッキング",
            [("女仆", "en")] = "maid",
            [("女仆", "ja")] = "メイド",
            [("人妻", "en")] = "milf",
            [("人妻", "ja")] = "人妻",
            [("无码", "en")] = "uncensored",
            [("步兵", "en")] = "uncensored",
            [("无码", "ja")] = "無修正",
            [("步兵", "ja")] = "無修正",
            [("有码", "en")] = "censored",
            [("骑兵", "en")] = "censored",
            [("里番", "en")] = "hentai",
            [("本子", "en")] = "doujinshi",
            [("巨乳", "en")] = "big breasts",
            [("百合", "en")] = "yuri",
            [("耽美", "en")] = "yaoi",
            [("中文字幕", "en")] = "chinese subtitle",
        };
    private static readonly Lazy<Dictionary<int, string>> TraditionalToSimplifiedMap = new(() =>
    {
        var map = new Dictionary<int, string>();
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Park.Search.TSCharacters.txt");
        if (stream is null) return map;
        using var reader = new StreamReader(stream, Encoding.UTF8);
        while (reader.ReadLine() is { } line)
        {
            if (line.Length == 0 || line[0] == '#') continue;
            var tab = line.IndexOf('\t');
            if (tab <= 0 || tab + 1 >= line.Length) continue;
            var key = Rune.GetRuneAt(line, 0).Value;
            var rest = line.AsSpan(tab + 1).Trim();
            var space = rest.IndexOfAny(' ', '\t');
            var value = (space >= 0 ? rest[..space] : rest).ToString();
            if (value.Length > 0) map[key] = value;
        }
        return map;
    });

    internal static string TraditionalToSimplified(string text)
    {
        var map = TraditionalToSimplifiedMap.Value;
        if (map.Count == 0 || text.Length == 0) return text;
        var builder = new StringBuilder(text.Length);
        foreach (var rune in text.EnumerateRunes())
        {
            if (map.TryGetValue(rune.Value, out var replacement))
                builder.Append(replacement);
            else
                builder.Append(rune);
        }
        return builder.ToString();
    }

    internal static Task<string> TranslateAsync(string text, CancellationToken ct) =>
        TranslateToAsync(text, PublicContract.Languages.First(language => language.Id == L.CurrentLocale).TranslationId, ct);

    internal static async Task<string> TranslateToAsync(string text, string targetLanguage, CancellationToken ct)
    {
        if (SearchCache.TryGetValue((targetLanguage, text), out var cached)) return cached;
        var url = "https://translate.googleapis.com/translate_a/t?client=gtx&sl=auto&dt=t&tl=" +
            Uri.EscapeDataString(targetLanguage) + "&q=" + Uri.EscapeDataString(text);
        var options = JsonSerializer.SerializeToElement(new { url, followRedirects = false, timeout = 12000 });
        var response = await AppHost.Instance.Http.SendSourceRequestAsync("_translation", ["translate.googleapis.com"], "native", options, ct);
        if (response.Status is < 200 or >= 300 || response.Body.Length > 512000 ||
            JsonNode.Parse(response.Body) is not JsonArray rows)
            throw new InvalidDataException();
        if (rows.FirstOrDefault() is not JsonArray sentences) throw new InvalidDataException();
        var translated = sentences.FirstOrDefault() is JsonValue textValue
            ? textValue.GetValue<string>()
            : string.Concat(sentences.OfType<JsonArray>().Select(row => row.FirstOrDefault()?.GetValue<string>()));
        translated = translated.Trim();
        if (translated.Length == 0) throw new InvalidDataException();
        if (targetLanguage.Equals("zh-CN", StringComparison.OrdinalIgnoreCase) || targetLanguage.Equals("zh-Hans", StringComparison.OrdinalIgnoreCase))
            translated = TraditionalToSimplified(translated);
        if (SearchCache.Count < 256) SearchCache[(targetLanguage, text)] = translated;
        return translated;
    }

    internal static string? SearchKeywordScript(string keyword)
    {
        var trimmed = keyword.Trim();
        if (trimmed.Length == 0 || trimmed.Contains("://", StringComparison.Ordinal)) return null;
        if (trimmed.Any(c => c is >= '\u3400' and <= '\u4DBF' or >= '\u4E00' and <= '\u9FFF' or >= '\uF900' and <= '\uFAFF')) return "zh";
        if (trimmed.Any(c => c is >= '\u3040' and <= '\u30FF')) return "ja";
        if (trimmed.Any(c => c is >= '\uAC00' and <= '\uD7AF' or >= '\u1100' and <= '\u11FF')) return "ko";
        var ascii = trimmed.All(c => c < 128 && (char.IsLetterOrDigit(c) || c is ' ' or '\'' or '&' or '.' or '-' or '+'));
        var alpha = trimmed.Count(c => c is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z'));
        var codeLike = !trimmed.Contains(' ') && trimmed.Any(char.IsDigit) && alpha <= 5;
        return ascii && alpha > 0 && !codeLike ? "en" : null;
    }

    internal static IReadOnlyList<string> SiteSearchTargets(string? language, string queryScript)
    {
        var raw = (language ?? string.Empty).Trim().ToLowerInvariant();
        if (raw.Length == 0) return [];
        var sep = raw.IndexOfAny(['-', '_']);
        var baseLang = sep >= 0 ? raw[..sep] : raw;
        IReadOnlyList<string> targets = baseLang switch
        {
            "zh" or "chinese" => raw.Contains("hant") || raw.Contains("tw") || raw.Contains("hk") || raw.Contains("mo") ? ["zh-TW"] : ["zh-CN"],
            "multi" => ["en", "ja"],
            "ja" or "japanese" => ["ja"],
            "ko" or "korean" => ["ko"],
            "en" or "english" => ["en"],
            "es" or "spanish" => ["es"],
            "ru" or "russian" => ["ru"],
            "ar" or "arabic" => ["ar"],
            _ => ["en"],
        };
        return targets.Where(t => !(queryScript == "zh" && t == "zh-CN") && t != queryScript).ToList();
    }

    internal static async Task<IReadOnlyDictionary<string, IReadOnlyList<string>>> TranslateSearchForSitesAsync(
        string keyword, IReadOnlyList<InstalledSourceRecord> sites, CancellationToken ct)
    {
        var trimmed = keyword.Trim();
        var script = SearchKeywordScript(trimmed);
        if (script is null) return new Dictionary<string, IReadOnlyList<string>>();

        var siteTargets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
        var needed = new HashSet<string>(StringComparer.Ordinal);
        foreach (var src in sites)
        {
            var targets = SiteSearchTargets(src.Manifest.Language, script);
            if (targets.Count > 0)
            {
                siteTargets[src.Key] = targets;
                foreach (var target in targets) needed.Add(target);
            }
        }
        if (needed.Count == 0) return new Dictionary<string, IReadOnlyList<string>>();

        var translated = new ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        var simplified = TraditionalToSimplified(trimmed);
        await Task.WhenAll(needed.Select(async target =>
        {
            if (CuratedSearchTerms.TryGetValue((simplified, target), out var curated))
            {
                translated[target] = curated;
                return;
            }
            try
            {
                var word = (await TranslateToAsync(trimmed, target, ct)).Trim();
                if (target == "en" && word.Equals("tik tok", StringComparison.OrdinalIgnoreCase)) word = "tiktok";
                if (word.Length > 0) translated[target] = word;
            }
            catch { /* 单个语言失败不阻断原词搜索 */ }
        }));

        var result = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
        foreach (var (key, targets) in siteTargets)
        {
            var terms = new List<string> { trimmed };
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { trimmed };
            foreach (var target in targets)
            {
                if (translated.TryGetValue(target, out var word) && seen.Add(word))
                    terms.Add(word);
            }
            if (terms.Count > 1) result[key] = terms;
        }
        return result;
    }
}
