// One question, one answer, then exit: `aulvero -p "question"`, `--json`, or text piped in.
// The answer goes to stdout; progress and tool lines go to stderr, so the output can be piped.

import type { Answer } from "./agent.js";
import type { Runtime } from "./runtime.js";
import { sourceLabel } from "./tools/types.js";

const isTTY = process.stderr.isTTY;
const dim = (s: string) => (isTTY ? `\x1b[2m${s}\x1b[0m` : s);
const color = (code: number, s: string) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);

const BADGE: Partial<Record<Answer["verdict"], string>> = {
  verified: "✓ Checked against the sources",
  quoted: "❝ Quoted from the sources",
  exact: "✓ Exact",
  unverified: "⚠ Not checked (lookups are off): this may contain mistakes",
};

export async function printAnswer(runtime: Runtime, question: string, options: { json: boolean; stdin?: string }): Promise<number> {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  let lastWidth = 0;
  const status = (text: string) => {
    if (!isTTY || options.json) return;
    process.stderr.write(`\r${" ".repeat(lastWidth)}\r${dim(text)}`);
    lastWidth = text.length;
  };
  const endStatus = () => status("");

  const answer = await runtime.agent.respond(question, {
    signal: controller.signal,
    stdin: options.stdin,
    ask: async () => false, // no prompts in one-shot mode: files outside the folder are refused
    onEvent: (e) => {
      if (options.json) return;
      if (e.type === "tool-start") status(`⏺ ${e.call}`);
      else if (e.type === "tool-end") {
        endStatus();
        if (isTTY) process.stderr.write(dim(`⏺ ${e.result.call}  ⎿ ${e.result.summary}`) + "\n");
      } else if (e.type === "status") status(`${e.text}…`);
    },
  });
  endStatus();

  if (options.json) {
    process.stdout.write(
      JSON.stringify(
        {
          answer: answer.text,
          verdict: answer.verdict,
          model: runtime.hasModel ? runtime.model.name : null,
          sources: answer.sources.map((s) => ({ number: s.number, title: s.title, url: s.url, kind: sourceLabel(s) })),
          unsupported: answer.unsupported,
        },
        null,
        2,
      ) + "\n",
    );
    return 0;
  }
  process.stdout.write(answer.text + "\n");
  const badge = BADGE[answer.verdict];
  if (badge) process.stdout.write(color(answer.verdict === "verified" || answer.verdict === "exact" ? 32 : 33, badge) + "\n");
  if (answer.verdict === "verified" || answer.verdict === "quoted") {
    const seen = new Set<string>();
    for (const s of answer.sources) {
      const key = `${s.title}|${s.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      process.stdout.write(color(2, `  [${s.number}] ${s.title} · ${sourceLabel(s)}${s.url ? `  ${s.url}` : ""}`) + "\n");
    }
  }
  return 0;
}
