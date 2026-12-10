// Updates, like Claude Code: Aulvero checks npm for a new version of itself and Hugging Face for
// new models (at most once a day, in the background), says so, and updates itself when a
// session ends (if it was installed with npm install -g and autoUpdate is on).

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";

import { State } from "./config.js";
import { compareVersions, installed, listRemote, newestChat, parseName, repoInfo, type Resolved } from "./models.js";
import { httpJson } from "./tools/types.js";
import { VERSION } from "./version.js";

const DAY = 24 * 60 * 60 * 1000;

export interface Notice {
  kind: "agent" | "model" | "weights";
  text: string;
  /** What to type to get it. */
  action: string;
}

function due(state: State, key: string, force: boolean): boolean {
  if (force) return true;
  const last = Date.parse(state.get<string>(key, ""));
  return !Number.isFinite(last) || Date.now() - last > DAY;
}

/** Semver comparison (1.2.10 > 1.2.9; a pre-release is older than its release). */
export function newer(a: string, b: string): boolean {
  const [ma, pa = ""] = a.split("-", 2);
  const [mb, pb = ""] = b.split("-", 2);
  const c = compareVersions(ma, mb);
  if (c !== 0) return c > 0;
  if (pa === pb) return false;
  if (!pa) return true;
  if (!pb) return false;
  return pa > pb;
}

/** The newest Aulvero on npm, or null when offline. Cached for a day. */
export async function latestAgent(state = new State(), force = false): Promise<string | null> {
  if (process.env.AULVERO_OFFLINE === "1") return state.get<string | null>("latestAgent", null);
  if (!due(state, "agentCheckedAt", force)) return state.get<string | null>("latestAgent", null);
  try {
    const data = await httpJson<{ version?: string }>("https://registry.npmjs.org/aulvero/latest", { timeoutMs: 4000 });
    if (data.version) {
      state.set("latestAgent", data.version);
      state.set("agentCheckedAt", new Date().toISOString());
    }
    return data.version ?? null;
  } catch {
    return state.get<string | null>("latestAgent", null);
  }
}

/** New model versions, and new weights for the model in use. */
export async function modelNotices(model: Resolved, state = new State(), force = false): Promise<Notice[]> {
  const notices: Notice[] = [];
  if (model.local) return notices;
  if (process.env.AULVERO_OFFLINE !== "1" && due(state, "modelsCheckedAt", force)) {
    try {
      const remote = await listRemote();
      const latest = Object.fromEntries(newestChat(remote));
      state.set("latestModels", latest);
      state.set("remoteShas", Object.fromEntries(remote.map((m) => [m.repo, m.sha])));
      state.set("modelsCheckedAt", new Date().toISOString());
    } catch {
      // offline: use what we knew
    }
  }
  const latest = state.get<Record<string, { version: string; repo: string }>>("latestModels", {});
  const name = parseName(model.id);
  const family = name?.family ?? model.family;
  if (family && name && latest[family] && compareVersions(latest[family].version, name.version) > 0) {
    const repo = latest[family].repo;
    notices.push({
      kind: "model",
      text: `${repo.split("/")[1]} is out (you are using ${model.name}).`,
      action: `/model ${family}-${latest[family].version}`,
    });
  }
  const local = installed(state)[model.id];
  const remoteSha = state.get<Record<string, string>>("remoteShas", {})[model.id];
  if (local?.sha && remoteSha && local.sha !== remoteSha) {
    notices.push({ kind: "weights", text: `An update of ${model.name} is available.`, action: `aulvero models pull ${model.name}` });
  }
  return notices;
}

export async function agentNotice(state = new State(), force = false): Promise<Notice | null> {
  const latest = await latestAgent(state, force);
  if (!latest || !newer(latest, VERSION)) return null;
  return { kind: "agent", text: `Aulvero ${latest} is available (you have ${VERSION}).`, action: "aulvero update" };
}

/** Remember which revision of a model was downloaded, to notice updates. */
export async function recordInstall(repo: string, dtype: string, state = new State()): Promise<void> {
  const all = installed(state);
  let sha = all[repo]?.sha;
  try {
    sha = (await repoInfo(repo)).sha;
  } catch {
    // offline: keep what we had
  }
  all[repo] = { repo, sha, dtype, installedAt: all[repo]?.installedAt ?? new Date().toISOString() };
  state.set("models", all);
}

// ------------------------------------------------------------------ self-update

/** Was this copy installed with `npm install -g aulvero`? (Not a dev checkout or npx.) */
export function installedGlobally(): boolean {
  try {
    const script = realpathSync(process.argv[1] ?? "");
    if (!/[\\/]node_modules[\\/]aulvero[\\/]/.test(script) || /[\\/]_npx[\\/]/.test(script)) return false;
    const root = spawnSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 10000, shell: process.platform === "win32" });
    const globalRoot = root.stdout?.trim();
    return Boolean(globalRoot) && script.startsWith(realpathSync(globalRoot));
  } catch {
    return false;
  }
}

export interface UpdateResult {
  ok: boolean;
  from: string;
  to?: string;
  message: string;
}

/** Install the newest version with npm (the same command a person would type). */
export function selfUpdate(target: string): UpdateResult {
  if (!installedGlobally()) {
    return {
      ok: false,
      from: VERSION,
      to: target,
      message: `Aulvero ${target} is available. Update with: npm install -g aulvero@latest`,
    };
  }
  const run = spawnSync("npm", ["install", "-g", `aulvero@${target}`, "--no-fund", "--no-audit", "--loglevel=error"], {
    encoding: "utf8",
    timeout: 180000,
    shell: process.platform === "win32",
  });
  if (run.status === 0) return { ok: true, from: VERSION, to: target, message: `Updated Aulvero ${VERSION} → ${target}.` };
  const why = (run.stderr || run.error?.message || "").trim().split("\n").slice(-2).join(" ");
  const permission = /EACCES|permission/i.test(why);
  return {
    ok: false,
    from: VERSION,
    to: target,
    message: permission
      ? `Couldn't update (no permission to write the global npm folder). Run: sudo npm install -g aulvero@latest`
      : `Couldn't update automatically${why ? ` (${why})` : ""}. Run: npm install -g aulvero@latest`,
  };
}

export function autoUpdateDisabled(): boolean {
  return Boolean(process.env.AULVERO_DISABLE_AUTOUPDATE || process.env.CI || process.env.AULVERO_OFFLINE === "1");
}
