import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { expect } from "./expect.js";

import { planDelete, runDelete, safeDataFolder } from "../src/uninstall.js";
import type { ScriptInstall } from "../src/updates.js";

/** A folder laid out the way install.sh leaves it, plus a data folder. */
function fakeComputer(launcher = "#!/bin/sh\n# aulvero-installer: launcher written by Aulvero's install.sh\n") {
  const root = mkdtempSync(join(tmpdir(), "aulvero-delete-"));
  const dir = join(root, "share", "aulvero");
  const bin = join(root, "bin");
  const data = join(root, "home", ".aulvero");
  for (const d of [join(dir, "app", "dist"), join(dir, "node", "bin"), bin, join(data, "models")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, "app", "dist", "cli.js"), "");
  writeFileSync(join(dir, "install.json"), "{}");
  writeFileSync(join(bin, "aulvero"), launcher);
  writeFileSync(join(bin, "other-tool"), "");
  writeFileSync(join(data, "settings.json"), "{}");
  const install: ScriptInstall = { repo: "aulvero/aulvero-agent", channel: "release", ref: "v0.1.0", commit: "", bin, dir };
  return { root, dir, bin, data, install, home: join(root, "home") };
}

describe("aulvero delete", () => {
  it("removes an install.sh install and its launcher, and keeps the data unless asked", () => {
    const c = fakeComputer();
    const plan = planDelete({ install: c.install, npmGlobal: false, dataDir: c.data, home: c.home });
    expect(plan.how).toBe("script");
    expect(plan.program).toContain(join(c.bin, "aulvero"));
    const r = runDelete(plan, c.install, false);
    expect(r.ok).toBe(true);
    expect(existsSync(c.dir)).toBe(false);
    expect(existsSync(join(c.bin, "aulvero"))).toBe(false);
    expect(existsSync(join(c.bin, "other-tool"))).toBe(true);
    expect(existsSync(join(c.data, "settings.json"))).toBe(true);
  });

  it("removes the data folder too when asked", () => {
    const c = fakeComputer();
    const plan = planDelete({ install: c.install, npmGlobal: false, dataDir: c.data, home: c.home });
    runDelete(plan, c.install, true);
    expect(existsSync(c.data)).toBe(false);
    expect(existsSync(c.home)).toBe(true);
  });

  it("leaves an `aulvero` command it didn't write, and other files in the install folder", () => {
    const c = fakeComputer("#!/bin/sh\nexec something-else\n");
    writeFileSync(join(c.dir, "mine.txt"), "");
    runDelete(planDelete({ install: c.install, npmGlobal: false, dataDir: c.data, home: c.home }), c.install, false);
    expect(existsSync(join(c.bin, "aulvero"))).toBe(true);
    expect(existsSync(join(c.dir, "mine.txt"))).toBe(true);
    expect(existsSync(join(c.dir, "app"))).toBe(false);
  });

  it("has no program to remove when run from the source code", () => {
    const c = fakeComputer();
    const plan = planDelete({ install: null, npmGlobal: false, dataDir: c.data, home: c.home });
    expect(plan.how).toBe("none");
    expect(plan.program).toEqual([]);
  });

  it("never treats the home folder, a parent of it or a root as the data folder", () => {
    expect(safeDataFolder(homedir())).toBe(false);
    expect(safeDataFolder(join(homedir(), ".."))).toBe(false);
    expect(safeDataFolder("/")).toBe(false);
    expect(safeDataFolder(join(homedir(), ".aulvero"))).toBe(true);
    const c = fakeComputer();
    expect(planDelete({ install: null, npmGlobal: false, dataDir: c.home, home: c.home }).data).toBe(null);
  });
});
