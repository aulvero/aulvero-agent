// Updates, like Claude Code: every time it starts, Aulvero checks (in the background) for a new
// version of itself and for new models on Hugging Face, says so, and updates itself when the
// session ends (if autoUpdate is on). A new version of itself comes from:
//  - a GitHub release, when installed with install.sh (the default: CI publishes a release each
//    time main passes its tests);
//  - a new commit on a branch, when installed with install.sh --ref <branch> (for development);
//  - npm, when installed with npm install -g aulvero.

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { State } from "./config.js";
import { compareVersions, installed, listRemote, newestChat, parseName, repoInfo, type Resolved } from "./models.js";
import { httpJson } from "./tools/types.js";
import { VERSION } from "./version.js";

/** Checks are made each time Aulvero starts; this only stops scripts that call it in a loop from
 * asking GitHub and Hugging Face every second. */
const CHECK_EVERY = 5 * 60 * 1000;

export interface Notice {
  kind: "agent" | "model" | "weights";
  text: string;
  /** What to type to get it. */
  action: string;
}

function due(state: State, key: string, force: boolean): boolean {
  if (force) return true;
  const last = Date.parse(state.get<string>(key, ""));
  return !Number.isFinite(last) || Date.now() - last > CHECK_EVERY;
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

/** The newest Aulvero on npm, or null when offline. */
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

// ------------------------------------------------------------------ installed with install.sh

export interface ScriptInstall {
  repo: string;
  /** "release": follows GitHub releases (the default). "source": follows the commits of `ref`. */
  channel: "release" | "source";
  ref: string;
  /** The commit installed ("" if GitHub couldn't say at install time). */
  commit: string;
  /** Where the launcher is (~/.local/bin). */
  bin?: string;
  /** The install folder (~/.local/share/aulvero): app/, node/, install.json. */
  dir: string;
}

const SAFE = /^[A-Za-z0-9._/-]+$/;

/** Installed with install.sh? Then <dir>/app/dist/cli.js is running and <dir>/install.json says what. */
export function scriptInstall(script = process.argv[1] ?? ""): ScriptInstall | null {
  try {
    const dist = dirname(realpathSync(script));
    const app = dirname(dist);
    if (basename(dist) !== "dist" || basename(app) !== "app") return null;
    const dir = dirname(app);
    const info = JSON.parse(readFileSync(join(dir, "install.json"), "utf8"));
    if (!SAFE.test(info.repo ?? "")) return null;
    const channel = info.channel === "release" ? "release" : "source";
    if (channel === "source" && !SAFE.test(info.ref ?? "")) return null;
    return { repo: info.repo, channel, ref: String(info.ref ?? ""), commit: String(info.commit ?? ""), bin: info.bin, dir };
  } catch {
    return null;
  }
}

/** "0.1.0", or "0.1.0 (main@1a2b3c4)" for an install from a branch. */
export function versionLabel(install = scriptInstall()): string {
  return install?.channel === "source" && install.commit ? `${VERSION} (${install.ref}@${install.commit.slice(0, 7)})` : VERSION;
}

const VERSION_TAG = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** The newest GitHub release ("0.1.3"), or null when offline. Read from the redirect of
 * /releases/latest, which has no API rate limit. */
export async function latestRelease(repo: string, state = new State(), force = false): Promise<string | null> {
  type Cached = { repo: string; version: string } | null;
  const cached = state.get<Cached>("latestRelease", null);
  const known = cached?.repo === repo ? cached.version : null;
  if (process.env.AULVERO_OFFLINE === "1" || (known && !due(state, "agentCheckedAt", force))) return known;
  try {
    const r = await fetch(`https://github.com/${repo}/releases/latest`, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(4000) });
    const tag = (r.headers.get("location") ?? "").split("/releases/tag/")[1] ?? "";
    const version = VERSION_TAG.exec(decodeURIComponent(tag))?.[1];
    if (!version) return known;
    state.set("latestRelease", { repo, version });
    state.set("agentCheckedAt", new Date().toISOString());
    return version;
  } catch {
    return known;
  }
}

/** The newest commit on the branch Aulvero was installed from, or null when offline. */
export async function latestCommit(install: ScriptInstall, state = new State(), force = false): Promise<string | null> {
  type Cached = { ref: string; commit: string } | null;
  const cached = state.get<Cached>("latestCommit", null);
  const known = cached && cached.ref === `${install.repo}@${install.ref}` ? cached.commit : null;
  if (process.env.AULVERO_OFFLINE === "1" || (known && !due(state, "agentCheckedAt", force))) return known;
  try {
    const r = await fetch(`https://api.github.com/repos/${install.repo}/commits/${install.ref}`, {
      headers: { Accept: "application/vnd.github.sha" },
      signal: AbortSignal.timeout(4000),
    });
    const sha = (await r.text()).trim();
    if (!r.ok || !/^[0-9a-f]{40}$/.test(sha)) return known;
    state.set("latestCommit", { ref: `${install.repo}@${install.ref}`, commit: sha });
    state.set("agentCheckedAt", new Date().toISOString());
    return sha;
  } catch {
    return known;
  }
}

/** What a self-update would install, from what the last check found: an npm version, or a commit. */
export function pendingUpdate(state = new State()): string | null {
  const install = scriptInstall();
  if (install?.channel === "release") {
    const cached = state.get<{ repo: string; version: string } | null>("latestRelease", null);
    return cached?.repo === install.repo && newer(cached.version, VERSION) ? cached.version : null;
  }
  if (install) {
    const cached = state.get<{ ref: string; commit: string } | null>("latestCommit", null);
    const ok = install.commit && cached?.ref === `${install.repo}@${install.ref}` && cached.commit !== install.commit;
    return ok ? cached!.commit : null;
  }
  const latest = state.get<string | null>("latestAgent", null);
  return latest && newer(latest, VERSION) ? latest : null;
}

/** Check now (or from the day's cache) for a new Aulvero. `checked` is false when offline. */
export async function checkAgent(state = new State(), force = false): Promise<{ target: string | null; checked: boolean }> {
  const install = scriptInstall();
  if (install?.channel === "release") {
    const latest = await latestRelease(install.repo, state, force);
    return { target: latest && newer(latest, VERSION) ? latest : null, checked: Boolean(latest) };
  }
  if (install) {
    const latest = await latestCommit(install, state, force);
    return { target: latest && install.commit && latest !== install.commit ? latest : null, checked: Boolean(latest) };
  }
  const latest = await latestAgent(state, force);
  return { target: latest && newer(latest, VERSION) ? latest : null, checked: Boolean(latest) };
}

export async function agentNotice(state = new State(), force = false): Promise<Notice | null> {
  const install = scriptInstall();
  if (install?.channel === "source") {
    const { target } = await checkAgent(state, force);
    if (!target) return null;
    return {
      kind: "agent",
      text: `A new Aulvero is on GitHub (${install.ref}@${target.slice(0, 7)}, you have ${install.commit.slice(0, 7)}).`,
      action: "aulvero update",
    };
  }
  const { target } = await checkAgent(state, force);
  if (!target) return null;
  return { kind: "agent", text: `Aulvero ${target} is available (you have ${VERSION}).`, action: "aulvero update" };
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

/** Install the newest version: with install.sh if it was installed that way, otherwise with npm. */
export function selfUpdate(target: string): UpdateResult {
  const install = scriptInstall();
  if (install) return scriptUpdate(install, target);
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

/** Run the installer of the new release (or commit) again, into the same folders. */
function scriptUpdate(install: ScriptInstall, target: string): UpdateResult {
  const release = install.channel === "release";
  const from = release ? VERSION : install.commit.slice(0, 7) || VERSION;
  const to = release ? target : target.slice(0, 7);
  const how = release ? `--version ${target}` : `--ref ${install.ref}`;
  const command = `curl -fsSL https://raw.githubusercontent.com/${install.repo}/main/install.sh | bash -s -- ${how}`;
  if (!SAFE.test(target)) return { ok: false, from, to, message: `Couldn't update automatically. Run: ${command}` };
  // The installer is taken from the release (or commit) being installed, never from a moving branch.
  const script = `https://raw.githubusercontent.com/${install.repo}/${release ? `v${target}` : target}/install.sh`;
  const args = release ? ["--version", target] : ["--ref", install.ref];
  const run = spawnSync("bash", ["-c", 'curl -fsSL "$0" | bash -s -- "$@" --quiet', script, ...args], {
    encoding: "utf8",
    timeout: 15 * 60 * 1000,
    env: { ...process.env, AULVERO_REPO: install.repo, AULVERO_INSTALL_DIR: install.dir, ...(install.bin ? { AULVERO_BIN_DIR: install.bin } : {}) },
  });
  if (run.status === 0) return { ok: true, from, to, message: `Updated Aulvero ${from} → ${to}.` };
  const why = (run.stderr || run.error?.message || "").trim().split("\n").slice(-1).join(" ").replace(/\x1b\[[0-9;]*m/g, "");
  return { ok: false, from, to, message: `Couldn't update automatically${why ? ` (${why})` : ""}. Run: ${command}` };
}
