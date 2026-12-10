// Web search through official APIs only:
//   - Brave Search API, when the user set a key (aulvero config set braveApiKey ...)
//   - a SearXNG instance, when the user set one (aulvero config set searxngUrl ...)
// Without either, Aulvero relies on Wikipedia and Wikidata (see agent.ts): we never scrape
// search engines or get around their bot protection.

import { fetchPage } from "./fetch.js";
import { failed, httpJson, result, ToolError, type Source, type ToolResult } from "./types.js";

const READ_PAGES = 2;
const PAGE_TIMEOUT_MS = 6000;
// Pages that are mostly scripts, logins or video: keep the snippet, don't read the page.
const DONT_READ = /(youtube\.com|facebook\.com|instagram\.com|(^|\.)x\.com|twitter\.com|tiktok\.com|linkedin\.com|pinterest\.|reddit\.com|quora\.com)/;

export interface WebConfig {
  braveApiKey?: string;
  searxngUrl?: string;
}

export function webSearchAvailable(config: WebConfig): boolean {
  return Boolean(config.braveApiKey || config.searxngUrl);
}

interface Hit {
  title: string;
  url: string;
  snippet: string;
}

const stripTags = (s: string) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

async function brave(query: string, lang: string, key: string, signal?: AbortSignal): Promise<Hit[]> {
  const data = await httpJson(
    "https://api.search.brave.com/res/v1/web/search?" +
      new URLSearchParams({ q: query, count: "8", search_lang: lang, safesearch: "moderate", text_decorations: "false" }),
    { headers: { "X-Subscription-Token": key }, signal },
  );
  return (data?.web?.results ?? []).map((r: any) => ({ title: r.title, url: r.url, snippet: stripTags(r.description ?? "") }));
}

async function searxng(query: string, lang: string, base: string, signal?: AbortSignal): Promise<Hit[]> {
  const data = await httpJson(`${base.replace(/\/$/, "")}/search?` + new URLSearchParams({ q: query, format: "json", language: lang, safesearch: "1" }), { signal });
  return (data?.results ?? []).map((r: any) => ({ title: r.title, url: r.url, snippet: stripTags(r.content ?? "") }));
}

export async function search(query: string, lang: string, config: WebConfig, skipHosts: string[] = [], signal?: AbortSignal): Promise<ToolResult> {
  const call = `WebSearch("${query}")`;
  let hits: Hit[];
  try {
    if (config.braveApiKey) hits = await brave(query, lang, config.braveApiKey, signal);
    else if (config.searxngUrl) hits = await searxng(query, lang, config.searxngUrl, signal);
    else return failed("web", call, "no web search configured");
  } catch (err) {
    return failed("web", call, err instanceof ToolError ? `web search ${err.message}` : "web search failed");
  }
  const seen = new Set<string>();
  const sources: Source[] = [];
  for (const h of hits) {
    if (!/^https?:\/\//.test(h.url) || seen.has(h.url)) continue;
    const host = new URL(h.url).hostname.replace(/^www\./, "");
    if (skipHosts.some((s) => host.endsWith(s))) continue;
    seen.add(h.url);
    sources.push({ title: h.title || host, text: h.snippet, url: h.url, kind: "web" });
  }
  // Read the first pages fully; keep the snippet when a page can't be read in time.
  const readable = sources.filter((s) => !DONT_READ.test(new URL(s.url!).hostname)).slice(0, READ_PAGES);
  await Promise.all(
    readable.map(async (s) => {
      try {
        const page = await fetchPage(s.url!, signal, PAGE_TIMEOUT_MS);
        if (page.text.length > s.text.length) s.text = `${s.text}\n\n${page.text}`.trim();
      } catch {
        // keep the snippet
      }
    }),
  );
  return result("web", call, { summary: sources.length ? `${sources.length} results` : "no results", sources });
}
