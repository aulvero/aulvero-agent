// Middleware: code that runs around the model's answer and enforces what prose can't.
//
// A 500M-parameter model often knows what to do and still slips: 7 × 8 = 54, an answer that
// rambles past its budget without concluding, "write in lowercase" followed by a capital.
// Instructions don't fix slips; checks do. Each check here is deterministic, cheap, and only
// acts when the message or the answer calls for it. Every one also runs passively (switched
// off it still *reports* what it would have done), so CAM can see which failures happen
// before deciding which middleware to switch on.

import { evaluate } from "./tools/calculator.js";
import { splitSentences } from "./text.js";

/** Continue the answer from `prefix` (the model writes what comes next). */
export type Continue = (prefix: string, maxNewTokens: number) => Promise<string>;
/** A short separate generation (a title, a postscript line). */
export type Ask = (instruction: string, maxNewTokens: number) => Promise<string>;

// ---------------------------------------------------------------- arithmetic

// 1,200 or 1200 or 3.5 (a comma only as a thousands separator, so "54, so" is 54)
const DIGITS = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const NUM = String.raw`\$?${DIGITS}`;
const OP = String.raw`(?:\*\*|[-+*/×÷^]|\sx\s)`;
// "12 * 4 = 48", "(3 + 5) × 2 = 16", "<<48/2=24>>": an expression of at least one operation,
// then "=", then the number the model claims.
const EQUATION = new RegExp(
  String.raw`(\(?\s*${NUM}\s*\)?(?:\s*${OP}\s*\(?\s*${NUM}\s*\)?)+)\s*=\s*(-?\$?${DIGITS})(?![\d.]*\d)`,
  "g",
);

function plainNumber(s: string): number {
  return Number(s.replace(/[$,]/g, ""));
}

function shown(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toPrecision(10)));
}

export interface WrongEquation {
  /** Index in the text just after "=" (where the correct result goes). */
  at: number;
  /** Where the claimed result ends. */
  end: number;
  expression: string;
  claimed: string;
  correct: string;
}

/** The first equation whose result is wrong, if any (from `from` on). */
export function firstWrongEquation(text: string, from = 0): WrongEquation | null {
  EQUATION.lastIndex = from;
  for (let m = EQUATION.exec(text); m; m = EQUATION.exec(text)) {
    const expression = m[1].trim();
    if (/%/.test(expression)) continue;
    const parenOpen = (expression.match(/\(/g) ?? []).length;
    const parenClose = (expression.match(/\)/g) ?? []).length;
    if (parenOpen !== parenClose) continue;
    // "1,2,3" is a list, not a number; thousands separators are fine
    if (/\d,(?!\d{3}\b)/.test(expression)) continue;
    let value: number;
    try {
      value = evaluate(expression.replace(/\$/g, "").replace(/(\d),(\d{3})/g, "$1$2").replace(/\sx\s/g, " * "));
    } catch {
      continue;
    }
    const claimed = plainNumber(m[2]);
    if (!Number.isFinite(claimed)) continue;
    if (Math.abs(value - claimed) <= 1e-6 * Math.max(1, Math.abs(value))) continue;
    // A rounded result written by the model ("10 / 3 = 3.33") is not a mistake.
    const decimals = (m[2].split(".")[1] ?? "").length;
    if (!Number.isInteger(value) && Math.abs(Number(value.toFixed(decimals)) - claimed) < 1e-9) continue;
    const resultStart = m.index + m[0].length - m[2].length;
    return { at: resultStart, end: m.index + m[0].length, expression, claimed: m[2], correct: shown(value) };
  }
  return null;
}

export function countWrongEquations(text: string): number {
  let n = 0;
  let from = 0;
  for (let w = firstWrongEquation(text, from); w; w = firstWrongEquation(text, from)) {
    n += 1;
    from = w.end;
  }
  return n;
}

/**
 * Fix the first wrong result, keep the text up to it, and let the model continue from the
 * corrected number: what follows then builds on the right value. Up to `maxFixes` times.
 */
export async function fixArithmetic(text: string, cont: Continue, maxFixes: number, budget: number): Promise<{ text: string; fixes: string[] }> {
  const fixes: string[] = [];
  let out = text;
  let from = 0;
  while (fixes.length < maxFixes) {
    const w = firstWrongEquation(out, from);
    if (!w) break;
    fixes.push(`${w.expression} = ${w.claimed} → ${w.correct}`);
    const prefix = out.slice(0, w.at) + w.correct;
    const rest = await cont(prefix, budget);
    out = prefix + rest;
    from = prefix.length;
  }
  return { text: out, fixes };
}

// ---------------------------------------------------------------- word problems

const WORD_PROBLEM =
  /\b(?:how (?:many|much|long|far|old)|what (?:is|was) the (?:total|cost|price|difference|sum|number|amount)|in total|altogether|combien|au total)\b/i;
const ANSWER_MARK = /(?:####|answer is|réponse est)\s*:?\s*\$?\s*-?\d/i;

/** A maths word problem: a number and a quantity to find ("half as many" counts too). */
export function isWordProblem(message: string): boolean {
  return /\d/.test(message) && WORD_PROBLEM.test(message);
}

export function hasAnswerMark(text: string): boolean {
  return ANSWER_MARK.test(text);
}

/** Make the model state its final answer when it didn't ("The answer is N."). */
export async function concludeAnswer(text: string, cont: Continue): Promise<{ text: string; added: boolean }> {
  if (hasAnswerMark(text)) return { text, added: false };
  const prefix = `${text.trimEnd()}\nThe answer is `;
  const rest = await cont(prefix, 16);
  const m = /^\s*\$?\s*(-?\d[\d,]*(?:\.\d+)?)/.exec(rest);
  if (!m) return { text, added: false };
  return { text: `${prefix}${m[1].replace(/,/g, "")}.`, added: true };
}

// ---------------------------------------------------------------- repetition

/** Cut the answer where it starts repeating a sentence it already wrote (3rd time). */
export function cutLoop(text: string): { text: string; cut: boolean } {
  const sentences = splitSentences(text);
  const seen = new Map<string, number>();
  let pos = 0;
  for (const s of sentences) {
    const key = s.toLowerCase().replace(/\s+/g, " ").trim();
    const idx = text.indexOf(s, pos);
    if (idx >= 0) pos = idx + s.length;
    if (key.length < 12) continue;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n === 2 && idx > 0) return { text: text.slice(0, idx).trimEnd(), cut: true };
  }
  return { text, cut: false };
}

// ---------------------------------------------------------------- formatting the user asked for

const WORD_RE = /\b\w+\b/gu;
export const countWords = (t: string) => (t.match(WORD_RE) ?? []).length;
const sentencesOf = (t: string) => t.trim().split(/(?<=[.!?])\s+/).filter((s) => s.trim());

export interface Constraint {
  name: string;
  satisfied(text: string): boolean;
  /** Make the text satisfy the constraint, or return it unchanged if it can't. */
  apply(text: string, ask: Ask | null): Promise<string>;
}

function quoted(s: string): string | null {
  const m = /["“«]\s*([^"”»]+?)\s*["”»]/.exec(s);
  return m ? m[1] : null;
}

function compare(quantifier: string): "lt" | "le" | "ge" | "gt" {
  const q = quantifier.toLowerCase();
  if (/less than|fewer than|under|below|moins de/.test(q)) return "lt";
  if (/at most|no more than|not exceed|maximum|up to|au plus|pas plus de/.test(q)) return "le";
  if (/more than|over|plus de/.test(q) && !/no more/.test(q)) return "gt";
  return "ge";
}

function keepUnits(text: string, units: string[], join: string, limit: number, count: (t: string) => number): string {
  const kept: string[] = [];
  for (const u of units) {
    if (count([...kept, u].join(join)) > limit) break;
    kept.push(u);
  }
  if (kept.length) return kept.join(join);
  // even the first unit is too long: keep its first words
  const words = units[0]?.split(/\s+/) ?? [];
  while (words.length && count(words.join(" ")) > limit) words.pop();
  return words.join(" ");
}

/** The formatting constraints a message states (English and French). */
export function detectConstraints(message: string): Constraint[] {
  const m = message;
  const out: Constraint[] = [];

  const upper = /\b(?:all capital letters|all caps|all uppercase|in capital letters|in uppercase|capital letters only|en majuscules)\b/i.test(m);
  const lower = /\b(?:all lowercase|lowercase letters|in lowercase|lowercase only|no capital letters|en minuscules)\b/i.test(m);
  if (upper && !lower) {
    out.push({ name: "uppercase", satisfied: (t) => t === t.toUpperCase() && /\p{L}/u.test(t), apply: async (t) => t.toUpperCase() });
  } else if (lower && !upper) {
    out.push({ name: "lowercase", satisfied: (t) => t === t.toLowerCase() && /\p{L}/u.test(t), apply: async (t) => t.toLowerCase() });
  }

  if (/\b(?:without (?:using )?(?:any )?commas?|no commas|refrain from (?:the use of |using )?(?:any )?commas?|avoid (?:using )?(?:any )?commas?|(?:do not|don't) use (?:any )?commas?|sans (?:aucune )?virgules?)\b/i.test(m)) {
    out.push({
      name: "no-commas",
      satisfied: (t) => !/[,，]/.test(t),
      apply: async (t) => t.replace(/(\d),(\d{3})/g, "$1$2").replace(/\s*[,，]\s*/g, " ").replace(/ {2,}/g, " "),
    });
  }

  const endM = /(?:finish|end|conclude|terminate)\s+(?:your|the)\s+(?:entire\s+|whole\s+)?(?:response|answer|reply|email|letter|essay|story|poem|post|text|message)\s+with\s+(?:this|the|these)?\s*(?:exact\s+)?(?:phrase|sentence|words?|line)?\s*:?\s*(["“«][^"”»]+["”»])/i.exec(m);
  const endPhrase = endM ? quoted(endM[1]) : null;
  if (endPhrase) {
    out.push({
      name: "end-phrase",
      satisfied: (t) => t.trim().endsWith(endPhrase),
      apply: async (t) => {
        const body = t.trim();
        const i = body.lastIndexOf(endPhrase);
        // The phrase is there with a little text after it: cut that text. Otherwise add it.
        if (i >= 0 && body.length - (i + endPhrase.length) < 200) return body.slice(0, i + endPhrase.length);
        return `${body}\n${endPhrase}`;
      },
    });
  }

  if (/wrap (?:your |the )?(?:entire |whole )?(?:response|answer|output|reply)\s+(?:with|in|inside)\s+double quot/i.test(m)) {
    out.push({
      name: "quotation",
      satisfied: (t) => /^".*"$/s.test(t.trim()) && t.trim().length >= 2,
      apply: async (t) => `"${t.trim().replace(/^"+|"+$/g, "")}"`,
    });
  }

  if (/\b(?:entire output|entire response|whole response|whole output|your (?:entire )?(?:response|answer|output))\b[^.]{0,60}\bJSON\b|\bwrap(?:ped)?\b[^.]{0,40}\bin JSON\b|\bin JSON format\b|\bas (?:a )?JSON\b/i.test(m)) {
    const strip = (t: string) => t.trim().replace(/^```[a-zA-Z]*\n?/, "").replace(/\n?```$/, "").trim();
    const isJson = (t: string) => {
      try {
        JSON.parse(strip(t));
        return true;
      } catch {
        return false;
      }
    };
    out.push({
      name: "json",
      satisfied: isJson,
      apply: async (t) => {
        // A JSON object the model wrote inside other text: keep just the object.
        const s = t.indexOf("{");
        const e = t.lastIndexOf("}");
        if (s >= 0 && e > s && isJson(t.slice(s, e + 1))) return t.slice(s, e + 1);
        return JSON.stringify({ answer: strip(t) }, null, 2);
      },
    });
  }

  const psM = /\b(?:postscript|post script)\b[^.]{0,40}?(?:starting|beginning|that starts|which starts)\s+with\s+["“]?(P\.\s?P\.\s?S\.?|P\.\s?S\.?)/i.exec(m) ?? /\badd (?:a )?(P\.S\.|P\.P\.S\.?)/i.exec(m);
  const psAny = psM || /\bpostscript\b/i.test(m);
  if (psAny) {
    const marker = psM ? psM[1].replace(/\s/g, "") : "P.S.";
    out.push({
      name: "postscript",
      satisfied: (t) => {
        const i = t.indexOf(marker);
        return i >= 0 && t.slice(i + marker.length).trim().length > 0;
      },
      apply: async (t, ask) => {
        if (!ask) return t;
        const line = firstLine(await ask(`Write one short friendly sentence to add at the end of this answer:\n\n${t.slice(0, 600)}`, 40));
        return line ? `${t.trimEnd()}\n\n${marker} ${line}` : t;
      },
    });
  }

  if (/\btitle\b[^.]{0,60}(?:double angular brackets|<<)/i.test(m)) {
    out.push({
      name: "title",
      satisfied: (t) => /<<[^<>\n]+>>/.test(t),
      apply: async (t, ask) => {
        let title = ask ? firstLine(await ask(`Give a title of at most six words for this text. Reply with the title only.\n\n${t.slice(0, 600)}`, 16)) : "";
        title = title.replace(/[<>"*#]/g, "").trim();
        if (!title) title = (t.match(WORD_RE) ?? []).slice(0, 5).join(" ");
        return title ? `<<${title}>>\n\n${t.trimStart()}` : t;
      },
    });
  }

  const wordsM = /\b(less than|fewer than|under|at most|no more than|not exceed|a maximum of|up to|at least|more than|over|no less than|a minimum of|moins de|au plus|au moins|plus de)\s+(\d+)\s+(?:words|mots)\b/i.exec(m);
  if (wordsM) {
    const n = Number(wordsM[2]);
    const c = compare(wordsM[1]);
    const ok = (t: string) => {
      const w = countWords(t);
      return c === "lt" ? w < n : c === "le" ? w <= n : c === "gt" ? w > n : w >= n;
    };
    out.push({
      name: `words-${c}-${n}`,
      satisfied: ok,
      apply: async (t, ask) => {
        if (c === "lt" || c === "le") return keepUnits(t, sentencesOf(t), " ", c === "lt" ? n - 1 : n, countWords);
        if (!ask) return t;
        // Too short: ask for more and keep whichever answer is long enough.
        const longer = await ask(`${m}\n\nWrite at least ${c === "gt" ? n + 1 : n} words.`, Math.min(1024, Math.ceil(n * 2.2) + 64));
        return countWords(longer) > countWords(t) ? longer : t;
      },
    });
  }

  const sentM = /\b(less than|fewer than|at most|no more than|under|exactly)\s+(\d+)\s+sentences?\b/i.exec(m);
  if (sentM) {
    const n = Number(sentM[2]);
    const exact = /exactly/i.test(sentM[1]);
    const c = exact ? "le" : compare(sentM[1]);
    const limit = c === "lt" ? n - 1 : n;
    out.push({
      name: `sentences-${exact ? "eq" : c}-${n}`,
      satisfied: (t) => (exact ? sentencesOf(t).length === n : sentencesOf(t).length <= limit),
      apply: async (t) => (sentencesOf(t).length > limit ? sentencesOf(t).slice(0, Math.max(1, limit)).join(" ") : t),
    });
  }

  const bulletM = /\bexactly\s+(\d+)\s+bullet points?\b/i.exec(m);
  if (bulletM) {
    const n = Number(bulletM[1]);
    const isBullet = (l: string) => /^\s*[*\-•]\s+\S/.test(l) || /^\s*\d+[.)]\s+\S/.test(l);
    out.push({
      name: `bullets-${n}`,
      satisfied: (t) => t.split("\n").filter((l) => /^\s*[*-]\s+\S/.test(l)).length === n,
      apply: async (t) => {
        const lines = t.split("\n");
        let bullets = lines.filter(isBullet).map((l) => `* ${l.replace(/^\s*(?:[*\-•]|\d+[.)])\s+/, "")}`);
        if (!bullets.length) bullets = sentencesOf(t).map((s) => `* ${s}`);
        if (bullets.length < n) return t;
        return bullets.slice(0, n).join("\n");
      },
    });
  }

  const parM = /\b(\d+)\s+paragraphs?\b[\s\S]{0,120}?(?:\*\*\*|markdown divider)/i.exec(m);
  if (parM) {
    const n = Number(parM[1]);
    const parts = (t: string) => t.trim().split(/\s*\*\s*\*\s*\*\s*/).filter((p) => p.trim());
    out.push({
      name: `paragraphs-${n}`,
      satisfied: (t) => parts(t).length === n,
      apply: async (t) => {
        let paras = t.trim().split(/\n\s*\n|\s*\*\s*\*\s*\*\s*/).filter((p) => p.trim());
        if (paras.length < n) paras = sentencesOf(t);
        if (paras.length < n) return t;
        // n groups of consecutive pieces, as even as possible
        const groups: string[] = [];
        for (let g = 0; g < n; g++) {
          const a = Math.floor((g * paras.length) / n);
          const b = Math.floor(((g + 1) * paras.length) / n);
          groups.push(paras.slice(a, b).join(" "));
        }
        return groups.join("\n\n***\n\n");
      },
    });
  }
  return out;
}

function firstLine(t: string): string {
  return (t.trim().split("\n").find((l) => l.trim()) ?? "").trim();
}

/**
 * Apply the constraints in an order where later ones can't undo earlier ones: content first
 * (length, structure, added parts), then the end phrase, then the character-level ones
 * (case, commas), then the wrappers (JSON, quotes).
 */
const ORDER = ["words", "sentences", "bullets", "paragraphs", "title", "postscript", "end-phrase", "no-commas", "lowercase", "uppercase", "json", "quotation"];

export async function enforce(text: string, constraints: Constraint[], ask: Ask | null): Promise<{ text: string; fixed: string[] }> {
  const rank = (c: Constraint) => ORDER.findIndex((p) => c.name.startsWith(p));
  const fixed: string[] = [];
  let out = text;
  for (const c of [...constraints].sort((a, b) => rank(a) - rank(b))) {
    if (c.satisfied(out)) continue;
    const next = await c.apply(out, ask);
    if (next !== out) {
      out = next;
      fixed.push(c.name);
    }
  }
  return { text: out, fixed };
}
