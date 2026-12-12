// aulvero live: the model practises for CAM, the Continuous Autonomous Model.
//
// CAM (github.com/aulvero/aulvero-cam) hands out practice tasks in an exchange folder; this
// loop answers them with the live model and hands the answers back. CAM scores them with
// its own checkers (the agent never sees the answers) and trains a better model at night.
//
//   exchange/tasks/b000123.jsonl     CAM -> here   {"task_id", "kind", "messages"}
//   exchange/episodes/b000123.jsonl  here -> CAM   {"task_id", "response", "model"}
//   exchange/goals.jsonl             here -> CAM   {"kind", "count", "reason"}: the model's own goals
//   exchange/model.json              CAM -> here   which model is live (its ONNX folder)
//   exchange/control.json            CAM -> here   {"stopped", "frozen"}
//   exchange/progress.json           CAM -> here   success rate per kind (no answers)
//   exchange/harness.json            CAM -> here   which harness is live, and whether practice uses it
//
// Only CAM's tasks are answered here: people's conversations are never part of it.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Message } from "./engine.js";

export interface LiveModel {
  version: string;
  export: string | null;
}

/** An answer through the harness carries the harness version and what it did (its trace). */
export interface Answered {
  response: string;
  harness?: string;
  trace?: unknown;
}

export interface Answerer {
  answer(messages: Message[], signal?: AbortSignal): Promise<string | Answered>;
  dispose(): Promise<void>;
}

export interface LiveOptions {
  exchange: string;
  /** The agent's own memory of the practice (partial batches, goals asked). */
  stateDir: string;
  load: (model: LiveModel) => Promise<Answerer>;
  log: (line: string) => void;
  /** Stop when no task is waiting instead of waiting for more. */
  once?: boolean;
  pollMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

interface LiveState {
  goalsAsked: Record<string, number>; // kind -> time of the last request
  batches: number;
  answers: number;
}

/** A goal is asked for a kind at most this often. */
export const GOAL_INTERVAL_MS = 6 * 3600 * 1000;
/** Kinds the model already masters are left alone. */
export const GOAL_BELOW = 0.9;
export const GOAL_COUNT = 20;

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function readJsonl(path: string): any[] {
  if (!existsSync(path)) return [];
  const rows: any[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // a torn last line after a crash
    }
  }
  return rows;
}

function writeAtomic(path: string, text: string): void {
  const tmp = join(path, "..", `.${Date.now()}-${process.pid}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** Batches handed out by CAM and not answered yet, oldest first. */
export function pendingBatches(exchange: string): string[] {
  const tasks = join(exchange, "tasks");
  const answered = new Set(
    existsSync(join(exchange, "episodes"))
      ? readdirSync(join(exchange, "episodes"))
          .filter((f) => /^b\d+\.jsonl$/.test(f))
          .map((f) => f.slice(0, -6))
      : [],
  );
  if (!existsSync(tasks)) return [];
  return readdirSync(tasks)
    .filter((f) => /^b\d+\.jsonl$/.test(f))
    .map((f) => f.slice(0, -6))
    .filter((b) => !answered.has(b))
    .sort();
}

/**
 * The model's own goal: more practice on the kind it does worst at, if it is not yet
 * mastered and was not asked for recently. Kinds come from CAM, which ignores anything else.
 */
export function chooseGoal(
  progress: { version?: string; success?: Record<string, number>; kinds?: string[] } | null,
  version: string,
  asked: Record<string, number>,
  now: number,
): { kind: string; count: number; reason: string } | null {
  if (!progress || progress.version !== version || !progress.success) return null;
  const candidates = Object.entries(progress.success)
    .filter(([kind, rate]) => rate < GOAL_BELOW && now - (asked[kind] ?? 0) >= GOAL_INTERVAL_MS)
    .sort((a, b) => a[1] - b[1]);
  if (!candidates.length) return null;
  const [kind, rate] = candidates[0];
  return {
    kind,
    count: GOAL_COUNT,
    reason: `${kind} is my weakest kind (${Math.round(rate * 100)}% right): I want more practice on it`,
  };
}

export async function runLive(o: LiveOptions): Promise<number> {
  const now = o.now ?? Date.now;
  const poll = o.pollMs ?? 5000;
  const statePath = join(o.stateDir, "state.json");
  mkdirSync(join(o.stateDir, "partial"), { recursive: true });
  mkdirSync(join(o.exchange, "episodes"), { recursive: true });
  const state: LiveState = { goalsAsked: {}, batches: 0, answers: 0, ...(readJson<LiveState>(statePath) ?? {}) };
  const save = () => writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");

  let current: { model: LiveModel; answerer: Answerer } | null = null;
  let waitingSaid = "";
  const say = (key: string, line: string) => {
    if (waitingSaid !== key) o.log(line);
    waitingSaid = key;
  };
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      o.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        resolve();
      }, { once: true });
    });

  const control = () => readJson<{ stopped?: boolean }>(join(o.exchange, "control.json")) ?? {};

  try {
    while (!o.signal?.aborted) {
      if (control().stopped) {
        if (current) {
          await current.answerer.dispose();
          current = null;
        }
        say("stopped", "CAM is stopped: waiting for `cam start`.");
        if (o.once) return 0;
        await sleep(poll);
        continue;
      }
      const live = readJson<LiveModel>(join(o.exchange, "model.json"));
      if (!live?.version) {
        say("nomodel", `No live model in ${o.exchange} yet (is CAM set up? cam init).`);
        if (o.once) return 1;
        await sleep(poll);
        continue;
      }
      if (!live.export) {
        say(`noexport-${live.version}`, `${live.version} has no exported model for the agent yet (cam init --export, or on_promote).`);
        if (o.once) return 1;
        await sleep(poll);
        continue;
      }
      if (!current || current.model.version !== live.version || current.model.export !== live.export) {
        if (current) await current.answerer.dispose();
        current = null;
        o.log(`Loading ${live.version} from ${live.export}…`);
        current = { model: live, answerer: await o.load(live) };
        o.log(`${live.version} is live here.`);
      }

      const batch = pendingBatches(o.exchange)[0];
      if (!batch) {
        say("idle", "No task waiting: practice resumes when CAM hands out more.");
        if (o.once) return 0;
        await sleep(poll);
        continue;
      }
      waitingSaid = "";
      const done = await answerBatch(o, batch, current, control);
      if (done === null) continue; // stopped or model changed mid-batch: start again
      state.batches += 1;
      state.answers += done.n;
      o.log(`${batch}: ${done.n} answers in ${(done.ms / 1000).toFixed(1)} s (${current.model.version})`);

      const goal = chooseGoal(readJson(join(o.exchange, "progress.json")), current.model.version, state.goalsAsked, now());
      if (goal) {
        appendFileSync(join(o.exchange, "goals.jsonl"), JSON.stringify(goal) + "\n");
        state.goalsAsked[goal.kind] = now();
        o.log(`Goal: ${goal.reason}.`);
      }
      save();
    }
    return 0;
  } finally {
    if (current) await current.answerer.dispose();
    save();
  }
}

/** Answer every task of a batch. Answers are kept as they come (a restart resumes the
 * batch) and handed to CAM in one atomic rename when the batch is complete. */
async function answerBatch(
  o: LiveOptions,
  batch: string,
  current: { model: LiveModel; answerer: Answerer },
  control: () => { stopped?: boolean },
): Promise<{ n: number; ms: number } | null> {
  const t0 = Date.now();
  const tasks = readJsonl(join(o.exchange, "tasks", `${batch}.jsonl`));
  const partialPath = join(o.stateDir, "partial", `${batch}.jsonl`);
  const answered = readJsonl(partialPath).filter((r) => r.model === current.model.version);
  if (answered.length !== readJsonl(partialPath).length) {
    // Answers from an older model: redo the batch with the live one.
    writeAtomic(partialPath, answered.map((r) => JSON.stringify(r) + "\n").join(""));
  }
  const have = new Set(answered.map((r) => r.task_id as string));
  for (const task of tasks) {
    if (have.has(task.task_id)) continue;
    if (o.signal?.aborted || control().stopped) return null;
    const live = readJson<LiveModel>(join(o.exchange, "model.json"));
    if (live?.version !== current.model.version) return null; // a new model went live: reload first
    if (!Array.isArray(task.messages) || typeof task.task_id !== "string") continue;
    const messages: Message[] = task.messages.map((m: any) => ({ role: m.role, content: String(m.content) }));
    let got: Answered;
    try {
      const a = await current.answerer.answer(messages, o.signal);
      got = typeof a === "string" ? { response: a } : a;
    } catch (err) {
      if (o.signal?.aborted) return null;
      o.log(`${batch}: ${task.task_id} failed (${(err as Error).message}); answered as empty`);
      got = { response: "" };
    }
    if (o.signal?.aborted) return null;
    const row: Record<string, unknown> = { task_id: task.task_id, response: got.response, model: current.model.version };
    if (got.harness) row.harness = got.harness;
    if (got.trace) row.trace = got.trace;
    appendFileSync(partialPath, JSON.stringify(row) + "\n");
    answered.push(row);
    have.add(task.task_id);
  }
  writeAtomic(join(o.exchange, "episodes", `${batch}.jsonl`), answered.map((r) => JSON.stringify(r) + "\n").join(""));
  rmSync(partialPath, { force: true });
  return { n: answered.length, ms: Date.now() - t0 };
}
