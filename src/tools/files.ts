// Read local files the user points at with @path (like Claude Code).
// Inside the current folder: read directly. Outside: ask first, once per file.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { failed, result, type ToolResult } from "./types.js";

const MAX_BYTES = 1_000_000;

export type Ask = (question: string) => Promise<boolean>;

export function resolvePath(path: string, cwd: string): string {
  const expanded = path.startsWith("~") ? homedir() + path.slice(1) : path;
  return resolve(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
}

export function inside(path: string, folder: string): boolean {
  const rel = relative(resolve(folder), path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

export async function read(path: string, cwd: string, ask: Ask | null, approved: Set<string>): Promise<ToolResult> {
  const target = resolvePath(path, cwd);
  const shown = inside(target, cwd) ? relative(cwd, target) || "." : target;
  let call = `Read(${shown})`;
  let stat;
  try {
    stat = statSync(target);
  } catch {
    return failed("read", call, "file not found");
  }
  if (!inside(target, cwd) && !approved.has(target)) {
    if (!ask || !(await ask(`Allow Aulvero to read ${target}?`))) return failed("read", call, "permission denied");
    approved.add(target);
  }
  if (stat.isDirectory()) {
    call = `List(${shown})`;
    const entries = readdirSync(target, { withFileTypes: true })
      .filter((e) => !e.name.startsWith("."))
      .map((e) => e.name + (e.isDirectory() ? "/" : ""))
      .sort();
    return result("read", call, {
      summary: `${entries.length} entries`,
      sources: [{ title: `${shown}/`, text: entries.slice(0, 300).join("\n"), kind: "file" }],
    });
  }
  let data: Buffer;
  try {
    data = readFileSync(target).subarray(0, MAX_BYTES);
  } catch (err) {
    return failed("read", call, (err as NodeJS.ErrnoException).code === "EACCES" ? "no permission to read it" : "couldn't read it");
  }
  if (data.subarray(0, 8000).includes(0)) return failed("read", call, "binary file, not text");
  const text = data.toString("utf8");
  const lines = text.split("\n").length;
  const truncated = stat.size > MAX_BYTES ? " (first 1 MB)" : "";
  return result("read", call, {
    summary: `${lines.toLocaleString("en-US")} lines${truncated}`,
    sources: [{ title: shown, text, kind: "file" }],
  });
}
