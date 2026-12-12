// aulvero bench: answer a file of tasks through the whole agent (router, harness, middleware)
// and write one row per task. CAM uses it to try a harness on practice tasks (probe) and on
// its held-out tests (gate). It sees questions only: answers and scores stay in CAM.
//
//   tasks.jsonl   {"id", "messages": [{"role", "content"}]}        (task_id is accepted too)
//   out.jsonl     {"id", "response", "verdict", "trace", "ms"}
//
// Rows are appended as they are made, so a run that is killed resumes where it stopped.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import type { Message } from "./engine.js";

export interface BenchTask {
  id: string;
  messages: Message[];
}

export interface Solved {
  response: string;
  verdict?: string;
  trace?: unknown;
}

export function readTasks(path: string): BenchTask[] {
  const tasks: BenchTask[] = [];
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (!line.trim()) return;
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        throw new Error(`${path} line ${i + 1}: not JSON`);
      }
      const id = row.id ?? row.task_id;
      if (typeof id !== "string" || !Array.isArray(row.messages) || !row.messages.length) {
        throw new Error(`${path} line ${i + 1}: needs an id and messages`);
      }
      tasks.push({ id, messages: row.messages.map((m: any) => ({ role: m.role, content: String(m.content ?? "") })) });
    });
  return tasks;
}

function doneIds(out: string): Set<string> {
  const ids = new Set<string>();
  if (!existsSync(out)) return ids;
  for (const line of readFileSync(out, "utf8").split("\n")) {
    try {
      const row = JSON.parse(line);
      if (typeof row.id === "string") ids.add(row.id);
    } catch {
      // a torn last line
    }
  }
  return ids;
}

export async function runBench(o: {
  tasks: BenchTask[];
  out: string;
  solve: (messages: Message[], signal?: AbortSignal) => Promise<Solved>;
  log?: (line: string) => void;
  signal?: AbortSignal;
}): Promise<{ answered: number; skipped: number; failed: number }> {
  mkdirSync(dirname(o.out), { recursive: true });
  const done = doneIds(o.out);
  let answered = 0;
  let failed = 0;
  const todo = o.tasks.filter((t) => !done.has(t.id));
  for (const [i, task] of todo.entries()) {
    if (o.signal?.aborted) break;
    const t0 = Date.now();
    let row: Record<string, unknown>;
    try {
      const r = await o.solve(task.messages, o.signal);
      row = { id: task.id, response: r.response, verdict: r.verdict ?? null, trace: r.trace ?? null, ms: Date.now() - t0 };
      answered += 1;
    } catch (err) {
      if (o.signal?.aborted) break;
      // An empty answer is a wrong answer, not a crash: the run goes on.
      row = { id: task.id, response: "", verdict: "error", trace: null, ms: Date.now() - t0, error: (err as Error).message.slice(0, 300) };
      failed += 1;
    }
    appendFileSync(o.out, JSON.stringify(row) + "\n");
    o.log?.(`${i + 1}/${todo.length} ${task.id} ${((Date.now() - t0) / 1000).toFixed(1)} s${row.error ? ` (error: ${row.error})` : ""}`);
  }
  return { answered, skipped: o.tasks.length - todo.length, failed };
}
