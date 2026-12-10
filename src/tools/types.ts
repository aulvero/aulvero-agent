import { USER_AGENT } from "../version.js";

/** A document an answer may rely on. */
export interface Source {
  title: string;
  text: string;
  url?: string;
  kind: "wikipedia" | "wikidata" | "web" | "page" | "file" | "stdin";
  /** Citation number, assigned when the prompt is built. */
  number?: number;
}

export interface ToolResult {
  name: string;
  /** How the call is shown: Wikipedia("Eiffel Tower") */
  call: string;
  /** One line after the call: "2 articles", "= 391" */
  summary: string;
  sources: Source[];
  /** Exact results (calculator). */
  facts: string[];
  ok: boolean;
  error?: string;
}

export function result(name: string, call: string, fields: Partial<ToolResult> = {}): ToolResult {
  return { name, call, summary: "", sources: [], facts: [], ok: true, ...fields };
}

export function failed(name: string, call: string, error: string): ToolResult {
  return result(name, call, { ok: false, error, summary: error });
}

export function sourceLabel(source: Source): string {
  return { wikipedia: "Wikipedia", wikidata: "Wikidata", web: "Web", page: "Page", file: "File", stdin: "Input" }[
    source.kind
  ];
}

export class ToolError extends Error {}

export interface GetOptions {
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** GET with a timeout, a size limit and our User-Agent. Returns the body as text. */
export async function httpGet(url: string, options: GetOptions = {}): Promise<{ text: string; type: string; url: string }> {
  const { timeoutMs = 8000, maxBytes = 3_000_000, headers = {}, signal } = options;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, "Accept-Language": "en, fr;q=0.9", ...headers },
      redirect: "follow",
      signal: combined,
    });
  } catch (err) {
    const name = (err as Error).name;
    if (name === "TimeoutError") throw new ToolError("timed out");
    if (name === "AbortError") throw new ToolError("cancelled");
    throw new ToolError("unreachable (are you offline?)");
  }
  if (!response.ok) throw new ToolError(`answered ${response.status}`);
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          break;
        }
      }
    } catch (err) {
      if ((err as Error).name === "TimeoutError") throw new ToolError("timed out");
      throw new ToolError("connection lost");
    }
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
  return { text, type, url: response.url || url };
}

export async function httpJson<T = any>(url: string, options: GetOptions = {}): Promise<T> {
  const { text } = await httpGet(url, { ...options, headers: { Accept: "application/json", ...options.headers } });
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ToolError("returned something that isn't JSON");
  }
}
