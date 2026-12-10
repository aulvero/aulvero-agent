// Read a web page as plain text: no JavaScript, no third-party service.

import { failed, httpGet, result, ToolError, type Source, type ToolResult } from "./types.js";

const SKIP = new Set(["script", "style", "noscript", "svg", "nav", "footer", "header", "aside", "form", "button",
  "iframe", "template", "select", "figure", "canvas", "math"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "li", "ul", "ol", "br", "tr", "table", "pre",
  "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "dd", "dt", "td", "th", "hr"]);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–",
  mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", eacute: "é",
  egrave: "è", agrave: "à", ccedil: "ç", ecirc: "ê", ocirc: "ô", deg: "°", euro: "€", copy: "©", times: "×" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** [title, text]: keeps paragraphs, drops scripts, menus and very short lines. */
export function htmlToText(html: string): [string, string] {
  const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim();
  html = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  const out: string[] = [];
  let skipping = 0;
  const tag = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>|([^<]+)/g;
  for (let m: RegExpExecArray | null; (m = tag.exec(html)); ) {
    if (m[3] !== undefined) {
      if (!skipping) out.push(m[3]);
      continue;
    }
    const name = m[1].toLowerCase();
    const closing = m[0][1] === "/";
    const selfClosing = m[2] === "/";
    if (SKIP.has(name)) {
      if (closing) skipping = Math.max(0, skipping - 1);
      else if (!selfClosing) skipping++;
    } else if (BLOCK.has(name)) {
      out.push("\n");
    }
  }
  const lines = decodeEntities(out.join("")).split("\n").map((l) => l.replace(/\s+/g, " ").trim());
  // Menus and buttons are short; content is sentences.
  const kept = lines.filter((l) => l.length >= 40 || (/[.:?!]$/.test(l) && l.length > 15));
  return [title, kept.join("\n\n")];
}

export async function fetchPage(url: string, signal?: AbortSignal, timeoutMs = 8000): Promise<Source> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ToolError(`not a web address: ${url}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new ToolError(`not a web address: ${url}`);
  const page = await httpGet(url, { signal, timeoutMs });
  if (page.type && !/html|text\/plain|xml|json|markdown/.test(page.type)) {
    throw new ToolError(`can't read this kind of file (${page.type.split(";")[0]})`);
  }
  const host = new URL(page.url).hostname.replace(/^www\./, "");
  if (/html/.test(page.type) || /^\s*<(!doctype|html)/i.test(page.text)) {
    const [title, text] = htmlToText(page.text);
    return { title: title || host, text, url: page.url, kind: "page" };
  }
  return { title: host, text: page.text.trim(), url: page.url, kind: "page" };
}

export async function run(url: string, signal?: AbortSignal): Promise<ToolResult> {
  const call = `Fetch(${url})`;
  try {
    const source = await fetchPage(url, signal);
    if (!source.text) return failed("fetch", call, "no readable text on this page");
    const words = source.text.split(/\s+/).length;
    return result("fetch", call, { summary: `${source.title} · ${words.toLocaleString("en-US")} words`, sources: [source] });
  } catch (err) {
    return failed("fetch", call, err instanceof ToolError ? err.message : "couldn't read the page");
  }
}
