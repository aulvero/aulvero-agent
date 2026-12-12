// Settings (what the user chose) and state (what Aulvero remembers), like ~/.claude for Claude Code.
//
//   ~/.aulvero/settings.json    settings (aulvero config set <key> <value>)
//   ~/.aulvero/state.json       update checks, downloaded models
//   ~/.aulvero/history          prompt history
//   ~/.aulvero/sessions/        conversations (aulvero --continue)
//   ~/.aulvero/models/          downloaded models
// AULVERO_HOME moves all of it.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const HOME = process.env.AULVERO_HOME || join(homedir(), ".aulvero");
export const paths = {
  settings: join(HOME, "settings.json"),
  state: join(HOME, "state.json"),
  history: join(HOME, "history"),
  sessions: join(HOME, "sessions"),
  models: join(HOME, "models"),
};

export interface Settings {
  /** heron, kestrel, a Hugging Face repo id (Aulvero/Heron-1-500M) or a local folder */
  model: string;
  /** look up Wikipedia, Wikidata and the web to check answers */
  web: boolean;
  /** auto, en or fr */
  language: string;
  /** install new Aulvero versions when a session ends */
  autoUpdate: boolean;
  /** check for new Aulvero and model versions (at most once a day) */
  checkUpdates: boolean;
  /** for conversation; fact answers always use greedy decoding */
  temperature: number;
  maxNewTokens: number;
  /** model weights: auto, fp32, fp16, q8 or q4 (smaller downloads, slightly less accurate) */
  dtype: string;
  /** optional Brave Search API key, for full web search (https://brave.com/search/api/) */
  braveApiKey: string;
  /** optional SearXNG instance with the JSON API enabled, e.g. http://localhost:8080 */
  searxngUrl: string;
  /** auto (yours in ~/.aulvero/harness, else the one CAM made live, else built-in), builtin, or a folder */
  harness: string;
}

export const DEFAULTS: Settings = {
  model: "heron",
  web: true,
  language: "auto",
  autoUpdate: true,
  checkUpdates: true,
  temperature: 0.3,
  maxNewTokens: 512,
  dtype: "auto",
  braveApiKey: "",
  searxngUrl: "",
  harness: "auto",
};

export const SETTING_HELP: Record<keyof Settings, string> = {
  model: "heron, kestrel, a Hugging Face repo id or a local folder",
  web: "on/off: check answers against Wikipedia, Wikidata and the web",
  language: "auto, en or fr",
  autoUpdate: "on/off: update Aulvero automatically",
  checkUpdates: "on/off: look for new Aulvero and model versions",
  temperature: "0 to 1, for conversation (facts always use 0)",
  maxNewTokens: "longest answer, in tokens",
  dtype: "auto, fp32, fp16, q8 or q4",
  braveApiKey: "Brave Search API key, for full web search",
  searxngUrl: "your SearXNG instance, for full web search",
  harness: "auto, builtin or a harness folder (prompts, skills, middleware)",
};

function readJson(path: string): Record<string, unknown> {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/** Atomic write: a crash never leaves half a file. */
export function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

export function coerce(current: unknown, value: unknown): unknown {
  if (typeof current === "boolean") {
    if (typeof value === "boolean") return value;
    const t = String(value).trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(t)) return true;
    if (["0", "false", "no", "off"].includes(t)) return false;
    throw new Error(`expected on or off, got "${value}"`);
  }
  if (typeof current === "number") {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(`expected a number, got "${value}"`);
    return n;
  }
  return String(value);
}

export function loadSettings(): Settings {
  const stored = readJson(paths.settings);
  const settings: Settings = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
    if (key in stored) {
      try {
        (settings as unknown as Record<string, unknown>)[key] = coerce(DEFAULTS[key], stored[key]);
      } catch {
        // keep the default rather than refuse to start
      }
    }
  }
  return settings;
}

export function saveSettings(settings: Settings): void {
  writeJson(paths.settings, settings);
}

export function setSetting(settings: Settings, key: string, value: string): Settings {
  if (!(key in DEFAULTS)) {
    throw new Error(`Unknown setting "${key}". Settings: ${Object.keys(DEFAULTS).join(", ")}`);
  }
  const k = key as keyof Settings;
  return { ...settings, [k]: coerce(DEFAULTS[k], value) };
}

/** A small JSON store for what Aulvero remembers between runs. */
export class State {
  private data: Record<string, unknown>;
  constructor(private path = paths.state) {
    this.data = readJson(path);
  }
  get<T>(key: string, fallback: T): T {
    return (this.data[key] as T) ?? fallback;
  }
  set(key: string, value: unknown): void {
    this.data[key] = value;
    try {
      writeJson(this.path, this.data);
    } catch {
      // state is a convenience: never fail a session because it can't be written
    }
  }
}
