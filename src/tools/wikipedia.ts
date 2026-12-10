// Wikipedia (English or French): search, then read the full text of the best articles.

import { failed, httpJson, result, ToolError, type Source, type ToolResult } from "./types.js";

// Sections with no facts about the subject.
const TAIL =
  /\n==+ *(See also|References|Notes|Further reading|External links|Bibliography|Sources|Citations|Voir aussi|Notes et références|Références|Liens externes|Bibliographie|Articles connexes) *==+/i;
const DISAMBIGUATION = /(may refer to|can refer to|peut désigner|peut faire référence)/i;

const api = (lang: string, params: Record<string, string | number>, signal?: AbortSignal) =>
  httpJson(
    `https://${lang}.wikipedia.org/w/api.php?` +
      new URLSearchParams({ format: "json", formatversion: "2", ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) }),
    { signal },
  );

async function article(lang: string, title: string, signal?: AbortSignal): Promise<Source | null> {
  const data = await api(lang, { action: "query", prop: "extracts|info", inprop: "url", explaintext: 1, redirects: 1, titles: title }, signal);
  const page = data?.query?.pages?.[0];
  if (!page || page.missing || !page.extract) return null;
  if (DISAMBIGUATION.test(String(page.extract).slice(0, 400))) return null;
  let text = String(page.extract).split(TAIL)[0];
  text = text.replace(/\n(==+) *(.+?) *\1/g, "\n\n$2.\n");   // headings become short lines
  text = cleanup(text);
  return { title: page.title, text: text.trim(), url: page.fullurl, kind: "wikipedia" };
}

export async function search(query: string, lang = "en", limit = 2, signal?: AbortSignal): Promise<ToolResult> {
  const call = lang === "en" ? `Wikipedia("${query}")` : `Wikipedia.${lang}("${query}")`;
  try {
    const data = await api(lang, { action: "query", list: "search", srsearch: query, srlimit: limit + 2, srprop: "" }, signal);
    const titles: string[] = (data?.query?.search ?? []).map((h: { title: string }) => h.title);
    const articles = (await Promise.all(titles.map((t) => article(lang, t, signal).catch(() => null))))
      .filter((a): a is Source => a !== null)
      .slice(0, limit);
    return result("wikipedia", call, {
      summary: articles.length ? articles.map((a) => a.title).join(", ") : "no article found",
      sources: articles,
    });
  } catch (err) {
    return failed("wikipedia", call, err instanceof ToolError ? `Wikipedia ${err.message}` : "Wikipedia failed");
  }
}

/**
 * Several searches at once (the main name, the whole question, the keywords), merged in
 * turn so each strategy contributes its best article. Wikipedia's search is good at
 * names ("Eiffel Tower") and natural questions ("why is the sky blue"), less at both.
 */
export async function searchMany(queries: string[], lang = "en", limit = 3, signal?: AbortSignal, label?: string): Promise<ToolResult> {
  const unique = [...new Set(queries.map((q) => q.trim()).filter(Boolean))];
  const call = `${lang === "en" ? "Wikipedia" : `Wikipedia.${lang}`}("${label ?? unique[0] ?? ""}")`;
  try {
    const lists = await Promise.all(
      unique.map((q) =>
        api(lang, { action: "query", list: "search", srsearch: q, srlimit: 3, srprop: "" }, signal)
          .then((d) => (d?.query?.search ?? []).map((h: { title: string }) => h.title) as string[])
          .catch(() => [] as string[]),
      ),
    );
    const titles: string[] = [];
    for (let i = 0; i < 3; i++) for (const list of lists) if (list[i] && !titles.includes(list[i])) titles.push(list[i]);
    const articles = (await Promise.all(titles.slice(0, limit + 3).map((t) => article(lang, t, signal).catch(() => null))))
      .filter((a): a is Source => a !== null)
      .slice(0, limit);
    return result("wikipedia", call, {
      summary: articles.length ? articles.map((a) => a.title).join(", ") : "no article found",
      sources: articles,
    });
  } catch (err) {
    return failed("wikipedia", call, err instanceof ToolError ? `Wikipedia ${err.message}` : "Wikipedia failed");
  }
}

/** Pronunciations and the empty brackets the plain-text extracts leave behind. */
export function cleanup(text: string): string {
  return text
    .replace(/\[[^\]\n]*[ʁəɪʊæɔɛŋθðʃʒˈˌːɑɒʌɜɐ][^\]\n]*\]/g, "") // IPA
    .replace(/\(\s*(?:[;,]\s*)*(?:[\p{Lu}][\p{L}]+(?: [\p{L}]+)?:\s*)?(?:[;,]\s*)*\)/gu, "") // "(, French: )"
    .replace(/\(\s*[;,]\s*/g, "(")
    .replace(/\s*[;,]\s*\)/g, ")")
    .replace(/[ \t]+([,.;:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ");
}
