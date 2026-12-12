// The harness: everything around the model that decides how well it works, kept as files so
// it can be diffed, versioned, tested and improved (by CAM) without touching the weights.
//
//   harness/
//     harness.json                 version, knobs (numbers), middleware switches
//     prompts/system.en.md         the conversation system prompt ({model} and {date} are filled in)
//     prompts/system.fr.md
//     skills/<name>/SKILL.md       an instruction loaded ONLY when its `when` pattern matches the
//                                  message, so it costs no context on other questions
//     skills/<name>/examples.jsonl worked examples ({"user", "assistant"}), checked by CAM
//
// A small model follows short, specific text and ignores long prose, so the harness prefers
// on-demand skills and middleware (code that enforces a behaviour) over always-on instructions.
// With no harness folder, the built-in harness below is exactly Aulvero's original behaviour.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { stems } from "./text.js";

export interface Knobs {
  /** Repetition penalty for conversation answers (facts always use 1.0). */
  chatRepetitionPenalty: number;
  /** Answer length for practice and benchmark tasks (CAM's gate uses 384). */
  taskMaxNewTokens: number;
  /** A quote must contain this share of the question's words... */
  minQuoteCoverage: number;
  /** ...and this share when the model found no answer in the sources. */
  minQuoteAfterAbstain: number;
  /** Skills and their examples may use at most this share of the context window. */
  maxSkillShare: number;
  /** At most this many skills are loaded for one message. */
  maxSkills: number;
  /** Arithmetic corrections (calc middleware) per answer. */
  maxCalcFixes: number;
}

export interface Middleware {
  /** Recompute every "a op b = c" the model writes; on a wrong result, fix it and let the model go on. */
  calc: boolean;
  /** Maths word problems end with an explicit "Answer: N" line. */
  finalAnswer: boolean;
  /** Enforce formatting the user asked for (lowercase, no commas, end phrase, word limit...). */
  format: boolean;
  /** Cut an answer that starts repeating itself. */
  loopGuard: boolean;
}

export interface Example {
  user: string;
  assistant: string;
}

export interface Skill {
  name: string;
  description: string;
  when: RegExp;
  body: string;
  examples: Example[];
  shots: number;
}

export interface Harness {
  version: string;
  dir: string | null;
  knobs: Knobs;
  middleware: Middleware;
  prompts: { system: { en: string; fr: string } };
  skills: Skill[];
}

export const DEFAULT_KNOBS: Knobs = {
  chatRepetitionPenalty: 1.1,
  taskMaxNewTokens: 384,
  minQuoteCoverage: 0.5,
  minQuoteAfterAbstain: 0.75,
  maxSkillShare: 0.35,
  maxSkills: 2,
  maxCalcFixes: 4,
};

/** Allowed range of every knob: a harness outside it is refused. */
export const KNOB_RANGES: Record<keyof Knobs, [number, number]> = {
  chatRepetitionPenalty: [1.0, 1.5],
  taskMaxNewTokens: [32, 2048],
  minQuoteCoverage: [0, 1],
  minQuoteAfterAbstain: [0, 1],
  maxSkillShare: [0, 0.6],
  maxSkills: [0, 4],
  maxCalcFixes: [0, 10],
};

export const DEFAULT_MIDDLEWARE: Middleware = { calc: false, finalAnswer: false, format: false, loopGuard: false };

export const DEFAULT_SYSTEM = {
  en: "You are Aulvero, a small AI assistant made by the Aulvero team, running privately on the user's computer (model: {model}). Today is {date}. Answer in English, clearly and briefly. You can make mistakes: when you are not sure of a fact, say so instead of guessing.",
  fr: "Tu es Aulvero, un petit assistant IA créé par l'équipe Aulvero, qui fonctionne en privé sur l'ordinateur de l'utilisateur (modèle : {model}). Nous sommes le {date}. Réponds en français, clairement et brièvement. Tu peux te tromper : si tu n'es pas sûr d'un fait, dis-le au lieu de deviner.",
};

/** Always-on text beyond this is a warning: it competes with the answer for a small context. */
const SYSTEM_WARN_CHARS = 700;
const SKILL_WARN_CHARS = 900;
const SKILL_MAX_CHARS = 3000;
const PLACEHOLDERS = new Set(["model", "date"]);

export function builtinHarness(): Harness {
  return {
    version: "builtin",
    dir: null,
    knobs: { ...DEFAULT_KNOBS },
    middleware: { ...DEFAULT_MIDDLEWARE },
    prompts: { system: { ...DEFAULT_SYSTEM } },
    skills: [],
  };
}

export class HarnessError extends Error {
  name = "HarnessError";
}

export interface CheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** Rough size of the always-on text, in tokens (4 characters each). */
  alwaysOnTokens: number;
  skills: string[];
}

function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return { meta, body: m[2].trim() };
}

function placeholderErrors(text: string, where: string): string[] {
  const errors: string[] = [];
  for (const m of text.matchAll(/\{([A-Za-z_]\w*)\}/g)) {
    if (!PLACEHOLDERS.has(m[1])) errors.push(`${where}: unknown placeholder {${m[1]}} (only {model} and {date})`);
  }
  if (/\{\{|\{%/.test(text)) errors.push(`${where}: template syntax ({{ or {%) is not supported`);
  return errors;
}

/** Read a harness folder; nothing is trusted, every problem is reported. */
export function inspectHarness(dir: string): { harness: Harness | null; check: CheckResult } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const h = builtinHarness();
  h.dir = resolve(dir);
  const read = (rel: string) => readFileSync(join(dir, rel), "utf8");

  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { harness: null, check: { ok: false, errors: [`${dir} is not a folder`], warnings, alwaysOnTokens: 0, skills: [] } };
  }
  if (existsSync(join(dir, "harness.json"))) {
    let raw: any;
    try {
      raw = JSON.parse(read("harness.json"));
    } catch (e) {
      errors.push(`harness.json: ${(e as Error).message}`);
      raw = {};
    }
    if (typeof raw.version === "string" && raw.version) h.version = raw.version;
    else h.version = "unversioned";
    for (const [key, value] of Object.entries(raw.knobs ?? {})) {
      if (!(key in DEFAULT_KNOBS)) {
        errors.push(`harness.json: unknown knob ${key}`);
        continue;
      }
      const [lo, hi] = KNOB_RANGES[key as keyof Knobs];
      if (typeof value !== "number" || !Number.isFinite(value) || value < lo || value > hi) {
        errors.push(`harness.json: knob ${key} must be a number from ${lo} to ${hi}`);
        continue;
      }
      (h.knobs as any)[key] = value;
    }
    for (const [key, value] of Object.entries(raw.middleware ?? {})) {
      if (!(key in DEFAULT_MIDDLEWARE)) errors.push(`harness.json: unknown middleware ${key}`);
      else if (typeof value !== "boolean") errors.push(`harness.json: middleware ${key} must be true or false`);
      else (h.middleware as any)[key] = value;
    }
    for (const key of Object.keys(raw)) {
      if (!["version", "knobs", "middleware", "parent", "notes"].includes(key)) warnings.push(`harness.json: ignored key ${key}`);
    }
  } else {
    h.version = "unversioned";
  }

  for (const lang of ["en", "fr"] as const) {
    const rel = join("prompts", `system.${lang}.md`);
    if (!existsSync(join(dir, rel))) continue;
    const text = read(rel).trim();
    if (!text) errors.push(`${rel}: empty`);
    errors.push(...placeholderErrors(text, rel));
    if (text.length > SYSTEM_WARN_CHARS) warnings.push(`${rel}: ${text.length} characters of always-on text (a small model works best under ${SYSTEM_WARN_CHARS})`);
    h.prompts.system[lang] = text;
  }

  const skillsDir = join(dir, "skills");
  if (existsSync(skillsDir)) {
    for (const name of readdirSync(skillsDir).sort()) {
      const sdir = join(skillsDir, name);
      if (!statSync(sdir).isDirectory()) continue;
      const where = `skills/${name}`;
      if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
        errors.push(`${where}: a skill name is lowercase letters, digits and dashes`);
        continue;
      }
      if (!existsSync(join(sdir, "SKILL.md"))) {
        errors.push(`${where}: no SKILL.md`);
        continue;
      }
      const parsed = parseFrontmatter(readFileSync(join(sdir, "SKILL.md"), "utf8"));
      if (!parsed) {
        errors.push(`${where}/SKILL.md: needs a frontmatter block (--- name, description, when ---)`);
        continue;
      }
      const { meta, body } = parsed;
      if (meta.name !== name) errors.push(`${where}/SKILL.md: name must be "${name}" (the folder name)`);
      if (!meta.description) errors.push(`${where}/SKILL.md: needs a description`);
      let when: RegExp | null = null;
      if (!meta.when) errors.push(`${where}/SKILL.md: needs a when pattern (when it is loaded)`);
      else {
        try {
          when = new RegExp(meta.when, "iu");
          if (when.test("")) errors.push(`${where}/SKILL.md: the when pattern matches every message`);
        } catch (e) {
          errors.push(`${where}/SKILL.md: bad when pattern: ${(e as Error).message}`);
        }
      }
      if (!body) errors.push(`${where}/SKILL.md: empty`);
      if (body.length > SKILL_MAX_CHARS) errors.push(`${where}/SKILL.md: ${body.length} characters (max ${SKILL_MAX_CHARS})`);
      else if (body.length > SKILL_WARN_CHARS) warnings.push(`${where}/SKILL.md: ${body.length} characters (a small model works best under ${SKILL_WARN_CHARS})`);
      errors.push(...placeholderErrors(body, `${where}/SKILL.md`));
      const shots = meta.shots === undefined ? 0 : Number(meta.shots);
      if (!Number.isInteger(shots) || shots < 0 || shots > 4) errors.push(`${where}/SKILL.md: shots must be 0 to 4`);
      const examples: Example[] = [];
      if (existsSync(join(sdir, "examples.jsonl"))) {
        readFileSync(join(sdir, "examples.jsonl"), "utf8")
          .split("\n")
          .forEach((line, i) => {
            if (!line.trim()) return;
            try {
              const ex = JSON.parse(line);
              if (typeof ex.user !== "string" || typeof ex.assistant !== "string" || !ex.user || !ex.assistant) throw new Error("needs user and assistant");
              examples.push({ user: ex.user, assistant: ex.assistant });
            } catch (e) {
              errors.push(`${where}/examples.jsonl line ${i + 1}: ${(e as Error).message}`);
            }
          });
      }
      if (shots > 0 && !examples.length) warnings.push(`${where}: shots ${shots} but no examples.jsonl`);
      if (when) h.skills.push({ name, description: meta.description ?? "", when, body, examples, shots: Number.isInteger(shots) ? shots : 0 });
    }
  }

  const alwaysOnTokens = Math.ceil(Math.max(h.prompts.system.en.length, h.prompts.system.fr.length) / 4);
  const check = { ok: errors.length === 0, errors, warnings, alwaysOnTokens, skills: h.skills.map((s) => s.name) };
  return { harness: errors.length ? null : h, check };
}

export function loadHarness(dir: string): Harness {
  const { harness, check } = inspectHarness(dir);
  if (!harness) throw new HarnessError(`harness ${dir} is not valid:\n  ${check.errors.join("\n  ")}`);
  return harness;
}

/** Write a harness to a folder (the built-in one by default): the starting point for CAM. */
export function writeHarness(dir: string, h: Harness = builtinHarness(), version = "h0000"): void {
  mkdirSync(join(dir, "prompts"), { recursive: true });
  mkdirSync(join(dir, "skills"), { recursive: true });
  writeFileSync(join(dir, "harness.json"), JSON.stringify({ version, knobs: h.knobs, middleware: h.middleware }, null, 2) + "\n");
  writeFileSync(join(dir, "prompts", "system.en.md"), h.prompts.system.en + "\n");
  writeFileSync(join(dir, "prompts", "system.fr.md"), h.prompts.system.fr + "\n");
  for (const s of h.skills) {
    mkdirSync(join(dir, "skills", s.name), { recursive: true });
    writeFileSync(
      join(dir, "skills", s.name, "SKILL.md"),
      `---\nname: ${s.name}\ndescription: ${s.description}\nwhen: ${s.when.source}\nshots: ${s.shots}\n---\n${s.body}\n`,
    );
    if (s.examples.length) writeFileSync(join(dir, "skills", s.name, "examples.jsonl"), s.examples.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }
}

/**
 * Which harness the agent uses: $AULVERO_HARNESS, the `harness` setting, ~/.aulvero/harness,
 * then the one CAM made live (its exchange folder), else the built-in one.
 */
export function harnessLocation(setting: string, aulveroHome: string): string | null {
  const candidates = [process.env.AULVERO_HARNESS, setting && setting !== "auto" ? setting : "", join(aulveroHome, "harness")];
  for (const c of candidates) {
    if (!c) continue;
    if (c === "builtin") return null;
    const p = resolve(c.replace(/^~(?=$|\/)/, homedir()));
    if (existsSync(join(p, "harness.json"))) return p;
  }
  if (setting === "auto" || !setting) return camHarness(process.env.CAM_EXCHANGE ?? join(homedir(), ".aulvero-cam", "exchange"));
  return null;
}

/** The harness CAM made live: exchange/harness.json points at its folder. */
export function camHarness(exchange: string): string | null {
  try {
    const pointer = JSON.parse(readFileSync(join(exchange, "harness.json"), "utf8"));
    if (typeof pointer.dir !== "string") return null;
    const dir = resolve(exchange, pointer.dir);
    if (!dir.startsWith(resolve(exchange))) return null; // only folders inside the exchange
    return existsSync(join(dir, "harness.json")) ? dir : null;
  } catch {
    return null;
  }
}

export function renderSystem(h: Harness, lang: "en" | "fr", model: string, date: string): string {
  return h.prompts.system[lang].replace(/\{model\}/g, model).replace(/\{date\}/g, date);
}

/** The skills a message calls for, at most maxSkills, in folder order. */
export function triggeredSkills(h: Harness, message: string): Skill[] {
  return h.skills.filter((s) => s.when.test(message)).slice(0, h.knobs.maxSkills);
}

/** The examples closest to the message (shared word stems), best first. */
export function closestExamples(skill: Skill, message: string, n: number): Example[] {
  if (n <= 0 || !skill.examples.length) return [];
  const words = new Set(stems(message));
  return skill.examples
    .map((e, i) => ({ e, i, score: new Set(stems(e.user).filter((s) => words.has(s))).size }))
    .sort((a, b) => b.score - a.score || a.e.user.length + a.e.assistant.length - (b.e.user.length + b.e.assistant.length) || a.i - b.i)
    .slice(0, n)
    .map((x) => x.e);
}
