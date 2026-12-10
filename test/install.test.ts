import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { expect } from "./expect.js";

import { scriptInstall, versionLabel } from "../src/updates.js";
import { VERSION } from "../src/version.js";

function fakeInstall(info: Record<string, unknown> | null): string {
  const dir = mkdtempSync(join(tmpdir(), "aulvero-install-"));
  mkdirSync(join(dir, "app", "dist"), { recursive: true });
  const cli = join(dir, "app", "dist", "cli.js");
  writeFileSync(cli, "");
  if (info) writeFileSync(join(dir, "install.json"), JSON.stringify(info));
  return cli;
}

describe("installed with install.sh", () => {
  it("is recognised from install.json next to app/", () => {
    const cli = fakeInstall({ repo: "aulvero/aulvero-agent", ref: "main", commit: "1a2b3c4d5e6f", bin: "/x/bin" });
    const install = scriptInstall(cli);
    expect(install?.ref).toBe("main");
    expect(install?.bin).toBe("/x/bin");
    expect(versionLabel(install)).toBe(`${VERSION} (main@1a2b3c4)`);
  });

  it("is not an install from GitHub without install.json, or with odd values", () => {
    expect(scriptInstall(fakeInstall(null))).toBe(null);
    expect(scriptInstall(fakeInstall({ repo: "a/b; rm -rf ~", ref: "main", commit: "" }))).toBe(null);
    expect(scriptInstall("/nowhere/dist/cli.js")).toBe(null);
    expect(versionLabel(null)).toBe(VERSION);
  });
});
