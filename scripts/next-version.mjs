#!/usr/bin/env node
// The version CI publishes for this commit. package.json holds the release line (x.y.z); each
// green push to main publishes the next free patch of that line:
//   package.json 0.1.0, no tags        -> 0.1.0
//   package.json 0.1.0, tags v0.1.0-2  -> 0.1.3
//   package.json 0.2.0, tags v0.1.x    -> 0.2.0   (bump package.json to start a new line)
// Usage: node scripts/next-version.mjs   (reads package.json and `git tag`)

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** @param {string} base package.json version  @param {string[]} tags existing git tags */
export function nextVersion(base, tags) {
  const b = SEMVER.exec(base);
  if (!b) throw new Error(`package.json version must be x.y.z, got ${base}`);
  const [major, minor, patch] = b.slice(1).map(Number);
  let next = patch;
  for (const tag of tags) {
    const t = SEMVER.exec(tag.trim());
    if (!t || !tag.trim().startsWith("v")) continue;
    const [M, m, p] = t.slice(1).map(Number);
    if (M > major || (M === major && m > minor)) {
      throw new Error(`release v${M}.${m}.${p} is newer than package.json ${base}: bump package.json`);
    }
    if (M === major && m === minor && p >= next) next = p + 1;
  }
  return `${major}.${minor}.${next}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const base = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const tags = execFileSync("git", ["tag", "--list", "v*"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  process.stdout.write(nextVersion(base, tags) + "\n");
}
