// aulvero delete: remove Aulvero from this computer.
//
//  - installed with install.sh: the install folder's own files (app/, node/, install.json, …) and
//    the `aulvero` launcher, the same files as install.sh --uninstall;
//  - installed with npm install -g aulvero: npm uninstall -g aulvero;
//  - and, if asked, ~/.aulvero (settings, conversations, downloaded models).

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve } from "node:path";

import type { ScriptInstall } from "./updates.js";

/** What install.sh writes into its install folder. Nothing else in that folder is touched. */
const INSTALL_FILES = ["app", "app.old", "node", "staging", "install.json", "install.log"];

/** The first line install.sh writes in its launcher: a file without it is someone else's. */
const LAUNCHER_MARK = "aulvero-installer";

export interface DeletePlan {
  how: "script" | "npm" | "none";
  /** Files and folders that will be removed (for a script install). */
  program: string[];
  /** The data folder (~/.aulvero), if there is one and it is safe to remove. */
  data: string | null;
}

/** Is it safe to remove this folder as Aulvero's data? Not the home folder, a parent of it, or a root. */
export function safeDataFolder(path: string, home = homedir()): boolean {
  const p = resolve(path);
  if (p === parse(p).root) return false;
  // The home folder is inside p (or is p) when the way from p to it doesn't climb out of p.
  const toHome = relative(p, resolve(home));
  return toHome.startsWith("..") || isAbsolute(toHome);
}

function isLauncher(file: string): boolean {
  try {
    return readFileSync(file, "utf8").slice(0, 400).includes(LAUNCHER_MARK);
  } catch {
    return false;
  }
}

export function planDelete(opts: { install: ScriptInstall | null; npmGlobal: boolean; dataDir: string; home?: string }): DeletePlan {
  const data = existsSync(opts.dataDir) && safeDataFolder(opts.dataDir, opts.home) ? resolve(opts.dataDir) : null;
  if (opts.install) {
    const program = INSTALL_FILES.map((f) => join(opts.install!.dir, f)).filter((f) => existsSync(f));
    const launcher = opts.install.bin ? join(opts.install.bin, "aulvero") : null;
    if (launcher && isLauncher(launcher)) program.push(launcher);
    return { how: "script", program, data };
  }
  return { how: opts.npmGlobal ? "npm" : "none", program: [], data };
}

export interface DeleteResult {
  ok: boolean;
  removed: string[];
  message?: string;
}

/** Carry out the plan. The data folder is removed only when `withData` is set. */
export function runDelete(plan: DeletePlan, install: ScriptInstall | null, withData: boolean): DeleteResult {
  const removed: string[] = [];
  let ok = true;
  let message: string | undefined;
  if (plan.how === "script") {
    for (const p of plan.program) {
      rmSync(p, { recursive: true, force: true });
      removed.push(p);
    }
    // The install folder itself, if nothing else is left in it.
    if (install && existsSync(install.dir) && readdirSync(install.dir).length === 0) rmdirSync(install.dir);
  } else if (plan.how === "npm") {
    const run = spawnSync("npm", ["uninstall", "-g", "aulvero", "--no-fund", "--no-audit", "--loglevel=error"], {
      encoding: "utf8",
      timeout: 180000,
      shell: process.platform === "win32",
    });
    if (run.status === 0) removed.push("npm package aulvero");
    else {
      ok = false;
      const why = (run.stderr || run.error?.message || "").trim();
      message = /EACCES|permission/i.test(why)
        ? "Couldn't remove the npm package (no permission). Run: sudo npm uninstall -g aulvero"
        : `Couldn't remove the npm package${why ? ` (${why.split("\n").pop()})` : ""}. Run: npm uninstall -g aulvero`;
    }
  }
  if (withData && plan.data) {
    rmSync(plan.data, { recursive: true, force: true });
    removed.push(plan.data);
  }
  return { ok, removed, message };
}

/** ~/… for paths in the home folder. */
export function tilde(path: string, home = homedir()): string {
  return path === home ? "~" : path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}
