// Aulvero models on Hugging Face: names, versions, downloads and update checks.
//
// Names follow <Family>-<version>-<size>: the chat model has no suffix, the base model ends in
// -Base (Aulvero/Heron-1-500M, Aulvero/Heron-1-500M-Base). "heron" means the newest Heron.

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import { paths, State } from "./config.js";
import { httpJson } from "./tools/types.js";

export const ORG = "Aulvero";

export const FAMILIES: Record<string, { size: string; about: string }> = {
  heron: { size: "500M", about: "the main model: best answers" },
  kestrel: { size: "250M", about: "half the size: faster, for small machines" },
};

const NAME_RE = /^([A-Za-z]+)-(\d+(?:\.\d+)*)-(\d+(?:\.\d+)?[MB])(-Base)?$/;

export interface ModelName {
  family: string; // lowercase
  version: string;
  size: string;
  base: boolean;
}

export function parseName(repo: string): ModelName | null {
  const m = NAME_RE.exec(repo.split("/").pop() ?? "");
  return m ? { family: m[1].toLowerCase(), version: m[2], size: m[3], base: Boolean(m[4]) } : null;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export function repoFor(family: string, version: string, base = false): string {
  const f = FAMILIES[family];
  const name = family[0].toUpperCase() + family.slice(1);
  return `${ORG}/${name}-${version}-${f.size}${base ? "-Base" : ""}`;
}

export function hfToken(): string | undefined {
  if (process.env.HF_TOKEN) return process.env.HF_TOKEN;
  const file = join(process.env.HF_HOME || join(homedir(), ".cache", "huggingface"), "token");
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

const authHeaders = (): Record<string, string> => {
  const token = hfToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

export interface RemoteModel {
  repo: string;
  sha?: string;
  private?: boolean;
  lastModified?: string;
}

/** Every Aulvero model the user can see (public ones, and private ones if logged in). */
export async function listRemote(signal?: AbortSignal): Promise<RemoteModel[]> {
  const data = await httpJson<any[]>(`https://huggingface.co/api/models?author=${ORG}&limit=200&full=false`, {
    headers: authHeaders(),
    signal,
    timeoutMs: 6000,
  });
  return (Array.isArray(data) ? data : []).map((m) => ({ repo: m.id ?? m.modelId, sha: m.sha, private: m.private, lastModified: m.lastModified }));
}

export interface RepoInfo {
  repo: string;
  sha: string;
  files: { name: string; size?: number }[];
}

export async function repoInfo(repo: string, signal?: AbortSignal): Promise<RepoInfo> {
  const data = await httpJson(`https://huggingface.co/api/models/${repo}?blobs=true`, { headers: authHeaders(), signal, timeoutMs: 8000 });
  return { repo, sha: data.sha, files: (data.siblings ?? []).map((s: any) => ({ name: s.rfilename, size: s.size })) };
}

/** Newest chat version per family, from a remote list. */
export function newestChat(models: RemoteModel[]): Map<string, { version: string; repo: string }> {
  const out = new Map<string, { version: string; repo: string }>();
  for (const m of models) {
    const n = parseName(m.repo);
    if (!n || n.base || !FAMILIES[n.family] || n.size !== FAMILIES[n.family].size) continue;
    const cur = out.get(n.family);
    if (!cur || compareVersions(n.version, cur.version) > 0) out.set(n.family, { version: n.version, repo: m.repo });
  }
  return out;
}

// ------------------------------------------------------------------ local models

export interface Installed {
  repo: string;
  sha?: string;
  dtype: string;
  installedAt: string;
}

export function installed(state = new State()): Record<string, Installed> {
  return state.get<Record<string, Installed>>("models", {});
}

export function cacheFolder(repo: string): string {
  return join(paths.models, ...repo.split("/"));
}

export function isDownloaded(repo: string, dtype: string): boolean {
  return existsSync(join(cacheFolder(repo), "onnx", onnxFile(dtype)));
}

export function onnxFile(dtype: string): string {
  return { fp32: "model.onnx", fp16: "model_fp16.onnx", q8: "model_quantized.onnx", q4: "model_q4.onnx", q4f16: "model_q4f16.onnx" }[dtype] ?? "model.onnx";
}

export function removeModel(repo: string, state = new State()): boolean {
  const folder = cacheFolder(repo);
  const existed = existsSync(folder);
  rmSync(folder, { recursive: true, force: true });
  const all = installed(state);
  delete all[repo];
  state.set("models", all);
  return existed;
}

export function folderSize(path: string): number {
  try {
    const st = statSync(path);
    if (!st.isDirectory()) return st.size;
  } catch {
    return 0;
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(path);
  } catch {
    return 0;
  }
  return entries.reduce((total, entry) => total + folderSize(join(path, entry)), 0);
}

export interface Resolved {
  /** Repo id (Aulvero/Heron-1-500M) or local folder. */
  id: string;
  /** Shown to the user. */
  name: string;
  local: boolean;
  family?: string;
  version?: string;
}

/**
 * What the user asked for (a family, a repo id or a folder) to a concrete model.
 * A family resolves to the newest version that is downloaded, else the newest known remotely,
 * else version 1.
 */
export function resolveModel(spec: string, state = new State()): Resolved {
  const s = spec.trim();
  const asPath = resolve(s.startsWith("~") ? homedir() + s.slice(1) : s);
  if ((s.startsWith(".") || s.startsWith("/") || s.startsWith("~")) && existsSync(asPath)) {
    return { id: asPath, name: basename(asPath), local: true };
  }
  if (s.includes("/")) {
    const n = parseName(s);
    return { id: s, name: s.split("/").pop()!, local: false, family: n?.family, version: n?.version };
  }
  const m = /^([a-z]+)(?:[-@ ]?(\d+(?:\.\d+)*))?$/i.exec(s);
  const family = m?.[1].toLowerCase();
  if (!family || !FAMILIES[family]) {
    throw new Error(`Unknown model "${spec}". Try ${Object.keys(FAMILIES).join(" or ")}, a Hugging Face repo id, or a folder.`);
  }
  let version = m?.[2];
  if (!version) {
    const local = Object.keys(installed(state))
      .map((repo) => parseName(repo))
      .filter((n): n is ModelName => Boolean(n && n.family === family && !n.base))
      .sort((a, b) => compareVersions(b.version, a.version))[0];
    const remote = state.get<Record<string, { version: string }>>("latestModels", {})[family];
    version = local?.version ?? remote?.version ?? "1";
  }
  const repo = repoFor(family, version);
  return { id: repo, name: repo.split("/")[1], local: false, family, version };
}
