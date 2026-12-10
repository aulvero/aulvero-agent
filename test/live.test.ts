import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { expect } from "./expect.js";

import { chooseGoal, GOAL_INTERVAL_MS, pendingBatches, runLive, type Answerer } from "../src/live.js";

function world() {
  const root = mkdtempSync(join(tmpdir(), "aulvero-live-"));
  const exchange = join(root, "exchange");
  mkdirSync(join(exchange, "tasks"), { recursive: true });
  const write = (rel: string, data: unknown) => writeFileSync(join(exchange, rel), typeof data === "string" ? data : JSON.stringify(data));
  const batch = (name: string, n: number) =>
    write(
      `tasks/${name}.jsonl`,
      Array.from({ length: n }, (_, i) => JSON.stringify({ task_id: `${name}-t${i}`, kind: "gsm8k", messages: [{ role: "user", content: `What is ${i} + ${i}?` }] }) + "\n").join(""),
    );
  write("model.json", { version: "v0000", export: "/models/kestrel" });
  write("control.json", { stopped: false, frozen: false });
  const asked: string[][] = [];
  const answerer = (tag = ""): Answerer => ({
    answer: async (messages) => {
      asked.push(messages.map((m) => m.content));
      return `#### ${tag}${messages[0].content.length}`;
    },
    dispose: async () => {},
  });
  const lines: string[] = [];
  const opts = (extra: object = {}) => ({
    exchange,
    stateDir: join(root, "state"),
    once: true,
    pollMs: 10,
    log: (l: string) => lines.push(l),
    load: async () => answerer(),
    ...extra,
  });
  const episodes = (name: string) =>
    readFileSync(join(exchange, "episodes", `${name}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { root, exchange, write, batch, asked, opts, lines, episodes, answerer };
}

describe("aulvero live", () => {
  it("answers every waiting batch and hands it back whole", async () => {
    const w = world();
    w.batch("b000000", 3);
    w.batch("b000001", 2);
    expect(pendingBatches(w.exchange)).toEqual(["b000000", "b000001"]);
    expect(await runLive(w.opts())).toBe(0);
    expect(pendingBatches(w.exchange)).toEqual([]);
    const eps = w.episodes("b000000");
    expect(eps.length).toBe(3);
    expect(eps[0]).toMatchObject({ task_id: "b000000-t0", model: "v0000" });
    expect(w.asked.length).toBe(5);
    expect(existsSync(join(w.root, "state", "partial", "b000000.jsonl"))).toBe(false);
  });

  it("does nothing while CAM is stopped", async () => {
    const w = world();
    w.batch("b000000", 3);
    w.write("control.json", { stopped: true });
    expect(await runLive(w.opts())).toBe(0);
    expect(w.asked.length).toBe(0);
    expect(w.lines.join("\n")).toMatch(/stopped/);
  });

  it("waits for an exported model", async () => {
    const w = world();
    w.batch("b000000", 1);
    w.write("model.json", { version: "v0000", export: null });
    expect(await runLive(w.opts())).toBe(1);
    expect(w.asked.length).toBe(0);
  });

  it("resumes a half-answered batch after a restart", async () => {
    const w = world();
    w.batch("b000000", 3);
    mkdirSync(join(w.root, "state", "partial"), { recursive: true });
    writeFileSync(
      join(w.root, "state", "partial", "b000000.jsonl"),
      JSON.stringify({ task_id: "b000000-t0", response: "#### earlier", model: "v0000" }) + "\n" +
        JSON.stringify({ task_id: "b000000-t1", response: "#### old model", model: "v9999" }) + "\n",
    );
    await runLive(w.opts());
    expect(w.asked.length).toBe(2); // t0 kept; t1 (another model's answer) and t2 redone
    const eps = w.episodes("b000000");
    expect(eps.map((e) => e.task_id).sort()).toEqual(["b000000-t0", "b000000-t1", "b000000-t2"]);
    expect(eps.find((e) => e.task_id === "b000000-t0").response).toBe("#### earlier");
    expect(eps.every((e) => e.model === "v0000")).toBe(true);
  });

  it("reloads when a new model goes live mid-batch", async () => {
    const w = world();
    w.batch("b000000", 4);
    const loads: string[] = [];
    let n = 0;
    await runLive(
      w.opts({
        load: async (m: { version: string }) => {
          loads.push(m.version);
          return {
            answer: async () => {
              n += 1;
              if (n === 2) w.write("model.json", { version: "v0001", export: "/models/new" });
              return `#### ${m.version}`;
            },
            dispose: async () => {},
          };
        },
      }),
    );
    expect(loads).toEqual(["v0000", "v0001"]);
    const eps = w.episodes("b000000");
    expect(eps.length).toBe(4);
    expect(eps.every((e) => e.model === "v0001")).toBe(true); // nothing credited to the old model
  });

  it("asks for practice where it is weakest", async () => {
    const w = world();
    w.batch("b000000", 1);
    w.write("progress.json", { version: "v0000", success: { gsm8k: 0.31, ifeval: 0.6 }, kinds: ["gsm8k", "ifeval"] });
    await runLive(w.opts());
    const goals = readFileSync(join(w.exchange, "goals.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(goals.length).toBe(1);
    expect(goals[0]).toMatchObject({ kind: "gsm8k", count: 20 });
    expect(goals[0].reason).toMatch(/31%/);
  });

  it("chooses goals sensibly", () => {
    const now = 10 * GOAL_INTERVAL_MS;
    const p = { version: "v1", success: { gsm8k: 0.95, ifeval: 0.5, facts: 0.7 } };
    expect(chooseGoal(p, "v1", {}, now)?.kind).toBe("ifeval");
    expect(chooseGoal(p, "v1", { ifeval: now - 1000 }, now)?.kind).toBe("facts"); // asked recently
    expect(chooseGoal(p, "v2", {}, now)).toBe(null); // progress of another model
    expect(chooseGoal({ version: "v1", success: { gsm8k: 0.95 } }, "v1", {}, now)).toBe(null); // mastered
  });
});
