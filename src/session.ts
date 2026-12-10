// Conversations are saved per folder, so `aulvero --continue` picks up where you left off.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { paths, writeJson } from "./config.js";

export interface SavedTurn {
  user: string;
  assistant: string;
}

export interface Session {
  id: string;
  cwd: string;
  model: string;
  started: string;
  updated: string;
  turns: SavedTurn[];
}

export function newSession(cwd: string, model: string): Session {
  const now = new Date();
  const id = now.toISOString().replace(/[:.]/g, "-");
  return { id, cwd, model, started: now.toISOString(), updated: now.toISOString(), turns: [] };
}

export function saveSession(session: Session): void {
  if (!session.turns.length) return;
  try {
    mkdirSync(paths.sessions, { recursive: true });
    writeJson(join(paths.sessions, `${session.id}.json`), { ...session, updated: new Date().toISOString() });
  } catch {
    // never fail a conversation because it can't be saved
  }
}

/** The most recent conversation started in this folder. */
export function lastSession(cwd: string): Session | null {
  if (!existsSync(paths.sessions)) return null;
  const files = readdirSync(paths.sessions)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse();
  for (const f of files) {
    try {
      const s = JSON.parse(readFileSync(join(paths.sessions, f), "utf8")) as Session;
      if (s.cwd === cwd && Array.isArray(s.turns)) return s;
    } catch {
      // skip a broken file
    }
  }
  return null;
}

export function loadHistory(): string[] {
  try {
    return readFileSync(paths.history, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string).slice(-500);
  } catch {
    return [];
  }
}

export function appendHistory(line: string): void {
  try {
    mkdirSync(paths.sessions, { recursive: true });
    const prev = loadHistory();
    if (prev[prev.length - 1] === line) return;
    const content = [...prev.slice(-499), line].map((l) => JSON.stringify(l)).join("\n") + "\n";
    writeFileSync(paths.history, content, { mode: 0o600 });
  } catch {
    // ignore
  }
}
