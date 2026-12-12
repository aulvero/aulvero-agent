import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { expect } from "./expect.js";

import { Agent } from "../src/agent.js";
import { runBench } from "../src/bench.js";
import { DEFAULTS } from "../src/config.js";
import type { GenerateOptions, Message } from "../src/engine.js";
import { builtinHarness, camHarness, closestExamples, inspectHarness, loadHarness, triggeredSkills, writeHarness } from "../src/harness.js";
import {
  concludeAnswer,
  countWords,
  countWrongEquations,
  cutLoop,
  detectConstraints,
  enforce,
  firstWrongEquation,
  fixArithmetic,
  isWordProblem,
} from "../src/middleware.js";

const tmp = () => mkdtempSync(join(tmpdir(), "aulvero-harness-"));

/** A model that answers from a script: each call gets the next reply (or a function of the prompt). */
function fakeEngine(replies: ((messages: Message[], o: GenerateOptions) => string)[]) {
  const calls: { messages: Message[]; options: GenerateOptions }[] = [];
  const engine = {
    name: "fake-500M",
    contextLength: 2048,
    countTokens: (t: string) => Math.ceil(t.length / 4),
    countMessages: (ms: Message[]) => ms.reduce((n, m) => n + Math.ceil(m.content.length / 4) + 4, 0),
    generate: async (messages: Message[], options: GenerateOptions) => {
      calls.push({ messages, options });
      const r = replies.shift();
      return r ? r(messages, options) : "";
    },
    dispose: async () => {},
  };
  return { engine: engine as any, calls };
}

const settings = { ...DEFAULTS, web: false, temperature: 0, maxNewTokens: 384 };

function skill(dir: string, name: string, when: string, body: string, shots = 0, examples: object[] = []) {
  mkdirSync(join(dir, "skills", name), { recursive: true });
  writeFileSync(join(dir, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: test skill\nwhen: ${when}\nshots: ${shots}\n---\n${body}\n`);
  if (examples.length) writeFileSync(join(dir, "skills", name, "examples.jsonl"), examples.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

describe("harness files", () => {
  it("the built-in harness round-trips through a folder", () => {
    const dir = tmp();
    writeHarness(dir);
    const h = loadHarness(dir);
    expect(h.version).toBe("h0000");
    expect(h.knobs).toEqual(builtinHarness().knobs);
    expect(h.prompts.system.en).toBe(builtinHarness().prompts.system.en);
  });

  it("refuses what would break a run, and says why", () => {
    const dir = tmp();
    writeHarness(dir);
    writeFileSync(join(dir, "harness.json"), JSON.stringify({ version: "h1", knobs: { maxSkillShare: 2, nope: 1 }, middleware: { calc: "yes" } }));
    writeFileSync(join(dir, "prompts", "system.en.md"), "Hello {user}, today is {{date}}");
    skill(dir, "math", "(", "Body");
    skill(dir, "Bad_Name", "x", "Body");
    const { harness, check } = inspectHarness(dir);
    expect(harness).toBe(null);
    const all = check.errors.join("\n");
    expect(all).toMatch(/maxSkillShare must be/);
    expect(all).toMatch(/unknown knob nope/);
    expect(all).toMatch(/middleware calc must be true or false/);
    expect(all).toMatch(/unknown placeholder \{user\}/);
    expect(all).toMatch(/template syntax/);
    expect(all).toMatch(/bad when pattern/);
    expect(all).toMatch(/lowercase letters/);
  });

  it("a skill that would fire on every message is refused", () => {
    const dir = tmp();
    writeHarness(dir);
    skill(dir, "always", ".*", "Body");
    expect(inspectHarness(dir).check.errors.join()).toMatch(/matches every message/);
  });

  it("loads skills only for the messages they are for, best examples first", () => {
    const dir = tmp();
    writeHarness(dir);
    skill(dir, "math", "how many|how much", "Work step by step.", 1, [
      { user: "Tom has 3 cats and buys 2 more cats. How many cats?", assistant: "3 + 2 = 5. The answer is 5." },
      { user: "A shirt costs 10 dollars. How much do 4 shirts cost?", assistant: "4 * 10 = 40. The answer is 40." },
    ]);
    const h = loadHarness(dir);
    expect(triggeredSkills(h, "Write a poem").length).toBe(0);
    expect(triggeredSkills(h, "How many apples are left?")[0].name).toBe("math");
    expect(closestExamples(h.skills[0], "How much do 3 hats cost if one hat costs 5 dollars?", 1)[0].assistant).toMatch(/40/);
  });

  it("follows the harness CAM made live, never a folder outside the exchange", () => {
    const ex = tmp();
    writeHarness(join(ex, "harnesses", "h0003"), builtinHarness(), "h0003");
    writeFileSync(join(ex, "harness.json"), JSON.stringify({ version: "h0003", dir: "harnesses/h0003" }));
    expect(camHarness(ex)).toBe(join(ex, "harnesses", "h0003"));
    writeFileSync(join(ex, "harness.json"), JSON.stringify({ version: "x", dir: "../../etc" }));
    expect(camHarness(ex)).toBe(null);
  });
});

describe("middleware: arithmetic", () => {
  it("finds the first wrong result and leaves right ones alone", () => {
    expect(countWrongEquations("3 + 4 = 7 and 6 * 7 = 42")).toBe(0);
    const w = firstWrongEquation("She has 3 + 4 = 7 apples, then 7 * 8 = 54 apples.")!;
    expect(w.expression).toBe("7 * 8");
    expect(w.correct).toBe("56");
    expect(countWrongEquations("<<48/2=23>> and 1,200 + 300 = 1,500 and 10 / 3 = 3.33")).toBe(1);
  });

  it("ignores lists, percentages and dates", () => {
    expect(countWrongEquations("1, 2, 3 = 6")).toBe(0);
    expect(countWrongEquations("20% of 50 = 12")).toBe(0);
  });

  it("fixes the result and lets the model continue from the right value", async () => {
    const asked: string[] = [];
    const res = await fixArithmetic(
      "7 * 8 = 54, so 54 - 4 = 50. The answer is 50.",
      async (prefix) => {
        asked.push(prefix);
        return ", so 56 - 4 = 52. The answer is 52.";
      },
      4,
      100,
    );
    expect(asked[0]).toBe("7 * 8 = 56");
    expect(res.text).toBe("7 * 8 = 56, so 56 - 4 = 52. The answer is 52.");
    expect(res.fixes).toEqual(["7 * 8 = 54 → 56"]);
  });

  it("asks a rambling answer to conclude", async () => {
    expect(isWordProblem("Tom has 3 cats and 2 dogs. How many pets does he have?")).toBe(true);
    expect(isWordProblem("How many moons does Mars have?")).toBe(false);
    expect(isWordProblem("She sold 48 clips, then half as many. How many in total?")).toBe(true);
    const r = await concludeAnswer("3 cats and 2 dogs make 5 pets in", async (p) => {
      expect(p.endsWith("The answer is ")).toBe(true);
      return "5 pets.";
    });
    expect(r.text.endsWith("The answer is 5.")).toBe(true);
    expect((await concludeAnswer("#### 5", async () => "9")).added).toBe(false);
  });

  it("cuts a loop at its second repetition", () => {
    const r = cutLoop("The cat sat on the mat. It was happy there. The cat sat on the mat. It was happy there.");
    expect(r.cut).toBe(true);
    expect(r.text).toBe("The cat sat on the mat. It was happy there.");
  });
});

describe("middleware: formatting the user asked for", () => {
  const fix = async (message: string, text: string, ask: any = null) => (await enforce(text, detectConstraints(message), ask)).text;

  it("case, commas, end phrase, quotes, JSON", async () => {
    expect(await fix("Answer in all lowercase letters.", "Paris is Big.")).toBe("paris is big.");
    expect(await fix("Respond in English and in all capital letters.", "Paris is big.")).toBe("PARIS IS BIG.");
    expect(await fix("Do not use any commas in your response.", "Yes, it costs 1,200 euros, roughly.")).toBe("Yes it costs 1200 euros roughly.");
    expect(await fix('Finish your response with this exact phrase "Any other questions?". No other words should follow.', "Here it is.")).toBe(
      "Here it is.\nAny other questions?",
    );
    expect(await fix('End your response with the exact phrase "Bye!"', "Hello. Bye! Have fun")).toBe("Hello. Bye!");
    expect(await fix("Wrap your entire response with double quotation marks.", "Hi there")).toBe('"Hi there"');
    expect(JSON.parse(await fix("Your entire output should be wrapped in JSON format.", "Hi there")).answer).toBe("Hi there");
    expect(await fix("Your entire output should be wrapped in JSON format.", 'Sure: {"a": 1} done')).toBe('{"a": 1}');
  });

  it("length limits, bullets, paragraphs", async () => {
    const long = "One two three. Four five six. Seven eight nine.";
    expect(countWords(await fix("Answer in less than 7 words.", long))).toBeLessThan(7);
    expect(await fix("Use fewer than 3 sentences.", long)).toBe("One two three. Four five six.");
    expect(await fix("Your answer must contain exactly 2 bullet points.", "- a\n- b\n- c")).toBe("* a\n* b");
    expect(await fix("There should be 3 paragraphs. Paragraphs are separated with the markdown divider: ***", long)).toBe(
      "One two three.\n\n***\n\nFour five six.\n\n***\n\nSeven eight nine.",
    );
  });

  it("title and postscript ask the model for the missing part", async () => {
    const ask = async (instruction: string) => (/title/.test(instruction) ? "A Day in Paris" : "See you soon!");
    const titled = await fix("Write a poem. Include a title wrapped in double angular brackets, i.e. <<title>>.", "Roses are red.", ask);
    expect(titled.startsWith("<<A Day in Paris>>")).toBe(true);
    const ps = await fix("At the end of your response, please explicitly add a postscript starting with P.S.", "Hello.", ask);
    expect(ps).toBe("Hello.\n\nP.S. See you soon!");
  });

  it("does nothing when nothing is asked", () => {
    expect(detectConstraints("What is the capital of France?").length).toBe(0);
  });
});

describe("agent through a harness", () => {
  it("the built-in harness is the original behaviour, with a trace", async () => {
    const { engine, calls } = fakeEngine([() => "7 * 8 = 54."]);
    const agent = new Agent(engine, settings);
    const a = await agent.solve([{ role: "user", content: "Tell me a joke about 7 cats" }]);
    expect(a.text).toBe("7 * 8 = 54.");
    expect(calls.length).toBe(1);
    expect(calls[0].options.repetitionPenalty).toBe(1.1);
    // Off, the middleware still reports what it saw.
    expect(a.trace!.wrongEquations).toBe(1);
    expect(a.trace!.fixes).toEqual([]);
  });

  it("loads the skill and its example, fixes arithmetic and states the answer", async () => {
    const dir = tmp();
    writeHarness(dir);
    writeFileSync(join(dir, "harness.json"), JSON.stringify({ version: "h7", middleware: { calc: true, finalAnswer: true } }));
    skill(dir, "math", "how many", "Solve step by step. End with: The answer is N.", 1, [{ user: "Tom has 2 and gets 3. How many?", assistant: "2 + 3 = 5. The answer is 5." }]);
    const { engine, calls } = fakeEngine([
      () => "Each box has 7 * 8 = 54 pens, minus 4 is",
      (_m, o) => {
        expect(o.prefix).toBe("Each box has 7 * 8 = 56");
        return " pens, minus 4 is 52";
      },
      () => "52",
    ]);
    const agent = new Agent(engine, settings, process.cwd(), loadHarness(dir));
    const a = await agent.solve([{ role: "user", content: "A box has 7 rows of 8 pens and 4 are lost. How many pens are left?" }]);
    expect(calls[0].messages[0].content).toMatch(/Solve step by step/);
    expect(calls[0].messages[1].content).toMatch(/Tom has 2/); // the worked example
    expect(a.text).toBe("Each box has 7 * 8 = 56 pens, minus 4 is 52\nThe answer is 52.");
    expect(a.trace).toMatchObject({ harness: "h7", skills: ["math"], shots: 1, wordProblem: true, wrongEquations: 1 });
    expect(a.trace!.fixes).toEqual(["calc: 7 * 8 = 54 → 56", "finalAnswer: stated the answer"]);
  });

  it("a task's own system message is kept, and nothing carries over between tasks", async () => {
    const { engine, calls } = fakeEngine([() => "ok", () => "ok"]);
    const agent = new Agent(engine, settings);
    await agent.solve([
      { role: "system", content: "Reply in French." },
      { role: "user", content: "Say hello" },
    ]);
    await agent.solve([{ role: "user", content: "Say hello" }]);
    expect(calls[0].messages[0].content).toMatch(/Reply in French/);
    expect(calls[1].messages[0].content.includes("Reply in French")).toBe(false);
    expect(calls[1].messages.length).toBe(2);
  });

  it("enforces formatting with the format middleware on", async () => {
    const dir = tmp();
    writeHarness(dir);
    writeFileSync(join(dir, "harness.json"), JSON.stringify({ version: "h8", middleware: { format: true } }));
    const { engine } = fakeEngine([() => "Paris, the capital, is Lovely."]);
    const agent = new Agent(engine, settings, process.cwd(), loadHarness(dir));
    const a = await agent.solve([{ role: "user", content: "Describe Paris in all lowercase letters and without using any commas." }]);
    expect(a.text).toBe("paris the capital is lovely.");
    expect(a.trace!.unmet).toEqual(["lowercase", "no-commas"]);
  });
});

describe("aulvero bench", () => {
  it("answers every task once and resumes after a stop", async () => {
    const dir = tmp();
    const out = join(dir, "out.jsonl");
    const tasks = ["a", "b", "c"].map((id) => ({ id, messages: [{ role: "user" as const, content: `q ${id}` }] }));
    const controller = new AbortController();
    let n = 0;
    const solve = async (ms: Message[]) => {
      n += 1;
      if (n === 2) controller.abort();
      if (ms[0].content === "q c") throw new Error("boom");
      return { response: `answer to ${ms[0].content}`, trace: { mode: "chat" } };
    };
    await runBench({ tasks, out, solve, signal: controller.signal });
    expect(readFileSync(out, "utf8").trim().split("\n").length).toBe(2);
    const r = await runBench({ tasks, out, solve });
    expect(r).toEqual({ answered: 0, skipped: 2, failed: 1 });
    const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows.map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(rows[2]).toMatchObject({ response: "", verdict: "error" });
  });
});
