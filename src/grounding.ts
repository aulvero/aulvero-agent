// Grounding: choose the passages that answer the question, then check the answer against them.
//
// Small models hallucinate most on facts: names, dates, numbers. So the harness
//   1. splits every source into passages and ranks them for the question (BM25 with
//      English/French related words),
//   2. puts the best ones in the prompt, numbered like citations, within the context budget,
//   3. checks every number and proper name of the answer against the documents.
// An answer that fails the check is never shown as fact: the agent retries once, then
// quotes the sources directly (extractive answer).

import { fold, queryWeights, splitSentences, stems } from "./text.js";
import { sourceLabel, type Source } from "./tools/types.js";

export type CountTokens = (text: string) => number;

const PASSAGE_WORDS = 110;
const MAX_PASSAGES_PER_SOURCE = 3;

export interface Passage {
  source: Source;
  text: string;
  position: number; // 0 = start of the document (leads hold the key facts)
  stems: string[];
  score: number;
}

export function splitPassages(source: Source, size = PASSAGE_WORDS): Passage[] {
  if (source.kind === "wikidata") {
    // One passage per fact, prefixed with the item's name, so ranking picks the facts asked for.
    const [header, ...facts] = source.text.split("\n");
    const name = header.replace(/\s*\(.*\)\s*$/, "");
    return facts.map((line, i) => {
      const text = `${name} — ${line}`;
      return { source, text, position: i, stems: stems(text), score: 0 };
    });
  }
  const pieces: string[] = [];
  for (const para of source.text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)) {
    if (para.split(/\s+/).length <= size * 1.5) {
      pieces.push(para);
      continue;
    }
    let current: string[] = [];
    for (const sentence of splitSentences(para)) {
      current.push(sentence);
      if (current.join(" ").split(/\s+/).length >= size) {
        pieces.push(current.join(" "));
        current = [];
      }
    }
    if (current.length) pieces.push(current.join(" "));
  }
  // Merge short pieces (headings, one-liners) into the next passage.
  const passages: string[] = [];
  let buffer = "";
  for (const piece of pieces) {
    buffer = buffer ? `${buffer}\n${piece}` : piece;
    if (buffer.split(/\s+/).length >= size * 0.5) {
      passages.push(buffer);
      buffer = "";
    }
  }
  if (buffer) {
    if (passages.length && buffer.split(/\s+/).length < 25) passages[passages.length - 1] += `\n${buffer}`;
    else passages.push(buffer);
  }
  return passages.map((t, i) => {
    const text = t.split(/[ \t]+/).join(" ");
    return { source, text, position: i, stems: stems(text), score: 0 };
  });
}

/** BM25 over every passage of every source, with weighted related words. */
export function rank(query: string, sources: Source[], k1 = 1.2, b = 0.75): Passage[] {
  const passages = sources.flatMap((s) => splitPassages(s));
  if (!passages.length) return [];
  const weights = queryWeights(query);
  const n = passages.length;
  const avg = passages.reduce((sum, p) => sum + p.stems.length, 0) / n || 1;
  const df = new Map<string, number>();
  for (const p of passages) for (const t of new Set(p.stems)) df.set(t, (df.get(t) ?? 0) + 1);
  for (const p of passages) {
    const tf = new Map<string, number>();
    for (const t of p.stems) tf.set(t, (tf.get(t) ?? 0) + 1);
    const length = p.stems.length || 1;
    let score = 0;
    for (const [t, w] of weights) {
      const f = tf.get(t);
      if (!f) continue;
      const d = df.get(t)!;
      const idf = Math.log(1 + (n - d + 0.5) / (d + 0.5));
      score += w * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * length) / avg)));
    }
    if (p.position === 0) score *= 1.3;
    if (p.source.kind === "file" || p.source.kind === "stdin" || p.source.kind === "page") score += 0.5;
    p.score = score;
  }
  return passages.sort((a, b) => b.score - a.score);
}

export interface Context {
  /** The numbered sources block for the prompt. */
  text: string;
  /** Sources in citation order. */
  sources: Source[];
  passages: Passage[];
  /** Everything retrieved, for checking the answer. */
  documents: Source[];
}

/** The best passages that fit the budget, grouped by source and numbered [1], [2]... */
export function buildContext(query: string, sources: Source[], budgetTokens: number, count: CountTokens, minScore = 0.2): Context {
  let ranked = rank(query, sources);
  // Structured facts and the leads of the first documents summarise what matters: put them first.
  const pinned = [
    ...ranked.filter((p) => p.source.kind === "wikidata" && p.score > 0),
    ...ranked
      .filter((p) => p.position === 0 && p.score > 0 && (p.source.kind === "wikipedia" || p.source.kind === "page"))
      .sort((a, b) => sources.indexOf(a.source) - sources.indexOf(b.source))
      .slice(0, 2),
  ];
  ranked = [...pinned, ...ranked.filter((p) => !pinned.includes(p))];

  const chosen: Passage[] = [];
  const perSource = new Map<Source, number>();
  let used = 0;
  for (let p of ranked) {
    if (p.score < minScore && chosen.length) break;
    if ((perSource.get(p.source) ?? 0) >= (p.source.kind === "wikidata" ? 6 : MAX_PASSAGES_PER_SOURCE)) continue;
    let cost = count(p.text) + 12;
    if (used + cost > budgetTokens) {
      if (chosen.length || budgetTokens < 60) continue;
      // Always keep something: trim the best passage to fit.
      let ws = p.text.split(" ");
      while (ws.length > 10 && count(ws.join(" ")) + 12 > budgetTokens) ws = ws.slice(0, Math.floor(ws.length * 0.8));
      p = { ...p, text: ws.join(" ") + " …" };
      cost = count(p.text) + 12;
    }
    chosen.push(p);
    perSource.set(p.source, (perSource.get(p.source) ?? 0) + 1);
    used += cost;
  }
  const order: Source[] = [];
  for (const p of chosen) if (!order.includes(p.source)) order.push(p.source);
  const blocks = order.map((source, i) => {
    source.number = i + 1;
    const body = chosen
      .filter((p) => p.source === source)
      .sort((a, b) => a.position - b.position)
      .map((p) => p.text)
      .join("\n");
    return `[${i + 1}] ${source.title} (${sourceLabel(source)})\n${body}`;
  });
  return { text: blocks.join("\n\n"), sources: order, passages: chosen, documents: sources };
}

// ---------------------------------------------------------------- verification

const NUMBER = /(?<![\p{L}\p{N}.])\d{1,3}(?:[ ,.  ]\d{3})+(?:[.,]\d+)?(?!\d)|(?<![\p{L}\p{N}.])\d+(?:[.,]\d+)?(?!\d)/gu;
const CITATION = /\[\d+(?:\s*[,–-]\s*\d+)*\]/g;
const LIST_MARKER = /^\s*\d+[.)]\s/gm;
const UPPER = "A-ZÀ-ÖØ-Þ";
const LOWER = "a-zà-öø-ÿ";
const NAME_WORD = `[${UPPER}][\\p{L}'’-]*[${LOWER}][\\p{L}'’-]*`;
const NAME = new RegExp(`${NAME_WORD}(?:\\s+(?:(?:de|du|des|la|le|von|van|of|di|da|del|bin)\\s+)?${NAME_WORD})*`, "gu");
// Capitalised words that are not facts.
const COMMON = new Set(
  `I I'm I've I'd I'll The This That These Those It Its In On At As An A If When While Where What Who Why How Yes No
  Note However According Also But And So Here There Today Aulvero Heron Kestrel Sources Source Wikipedia Wikidata Web
  Answer Question Le La Les Un Une Il Elle Ils Elles Ce Cette Ces Selon Oui Non Voici Cependant Aussi Mais Et En Au Aux
  Dans Sur Pour Par Avec Mon Ma Mes Je Nous Vous January February March April May June July August September October
  November December Monday Tuesday Wednesday Thursday Friday Saturday Sunday Janvier Février Mars Avril Mai Juin
  Juillet Août Septembre Octobre Novembre Décembre Lundi Mardi Mercredi Jeudi Vendredi Samedi Dimanche`
    .split(/\s+/)
    .map(fold),
);

export function canonNumber(raw: string): string {
  let digits = raw.replace(/[   ]/g, "");
  if (/^\d{1,3}(?:[,.]\d{3})+$/.test(digits)) digits = digits.replace(/[,.]/g, ""); // 1,083 or 1.083
  digits = digits.replace(",", ".");
  if (digits.includes(".")) digits = digits.replace(/0+$/, "").replace(/\.$/, "");
  return digits.replace(/^0+(?=\d)/, "") || "0";
}

export function numbersIn(text: string): Set<string> {
  return new Set([...text.replace(CITATION, " ").matchAll(NUMBER)].map((m) => canonNumber(m[0])));
}

/** Proper names, ignoring the first word of a sentence (capitalised anyway). */
export function namesIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const sentence of splitSentences(text.replace(CITATION, " "))) {
    for (const m of sentence.matchAll(NAME)) {
      let name = m[0].trim();
      const before = sentence.slice(0, m.index).trimEnd();
      if (m.index === 0 || /[:*\-•"«(]$/.test(before)) {
        name = name.split(/\s+/).slice(1).join(" ").replace(/^(?:de|du|des|la|le|von|van|of|di|da|del|bin)\s+/, "");
        if (!name) continue;
      }
      if (COMMON.has(fold(name)) || name.length < 3) continue;
      found.add(name);
    }
  }
  return found;
}

export interface Verdict {
  /** The answer with unsupported fact-free sentences removed. */
  kept: string;
  checked: string[];
  /** Facts (numbers, names) no passage supports: the answer must not be shown as checked. */
  unsupported: string[];
  /** Sentences without facts that no passage supports (removed from `kept`). */
  dropped: string[];
}

interface EvidenceSentence {
  stems: Set<string>;
  numbers: Set<string>;
  folded: string;
  words: Set<string>;
}

// Words that carry no claim of their own.
const GENERIC = new Set(
  stems(`source sources according say says said mention mentions mentioned state states answer question information
  known also called named located include includes including selon indique indiquent mentionne réponse question
  information appelé nommé situé`),
);

function prefixes(set: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const w of set) {
    out.add(w);
    if (w.length >= 6) out.add(`~${w.slice(0, 5)}`);
  }
  return out;
}

function evidenceSentences(source: Source): EvidenceSentence[] {
  const lines =
    source.kind === "wikidata"
      ? (() => {
          const [header, ...facts] = source.text.split("\n");
          const name = header.replace(/\s*\(.*\)\s*$/, "");
          return facts.map((f) => `${name} — ${f}`);
        })()
      : splitSentences(source.text);
  return lines.map((line) => {
    const folded = fold(line);
    return {
      stems: prefixes(stems(line)),
      numbers: numbersIn(line),
      folded,
      words: new Set(folded.match(/[\p{L}\p{N}]+/gu) ?? []),
    };
  });
}

function covered(stem: string, window: Set<string>): boolean {
  return window.has(stem) || (stem.length >= 6 && window.has(`~${stem.slice(0, 5)}`));
}

/**
 * Check the answer claim by claim. Each sentence must be backed by one place in the sources
 * (a sentence and its neighbours) that holds its facts (numbers, names) and most of its
 * other words. A fact found only elsewhere ("1945" in another paragraph) does not count.
 *   - a sentence with an unsupported fact -> the answer fails (retry, then quote the sources)
 *   - a sentence without facts and without support -> removed (fluff, or a made-up detail)
 */
export function verify(answer: string, documents: Source[], known = "", minCoverage = 0.5): Verdict {
  const text = answer.replace(LIST_MARKER, " ");
  const knownStems = new Set(stems(known));
  const knownNumbers = numbersIn(known);
  const knownFolded = fold(known);
  const knownWords = new Set(knownFolded.match(/[\p{L}\p{N}]+/gu) ?? []);
  // windows of three sentences, per document
  const windows: { stems: Set<string>; numbers: Set<string>; folded: string; words: Set<string> }[] = [];
  for (const doc of documents) {
    const sents = evidenceSentences(doc);
    for (let i = 0; i < sents.length; i++) {
      const group = sents.slice(Math.max(0, i - 1), i + 2);
      windows.push({
        stems: new Set(group.flatMap((g) => [...g.stems])),
        numbers: new Set(group.flatMap((g) => [...g.numbers])),
        folded: group.map((g) => g.folded).join(" "),
        words: new Set(group.flatMap((g) => [...g.words])),
      });
    }
  }
  const checked: string[] = [];
  const unsupported: string[] = [];
  const dropped: string[] = [];
  const kept: string[] = [];
  for (const sentence of splitSentences(text)) {
    const bare = sentence.replace(CITATION, " ");
    const novel = [...new Set(stems(bare))].filter((st) => !knownStems.has(st) && !GENERIC.has(st));
    const numbers = [...numbersIn(bare)].filter((n) => !knownNumbers.has(n) && !/^\d$/.test(n));
    const names = [...namesIn(bare)].filter((n) => !nameSupported(n, knownFolded, knownWords));
    const facts = [...numbers, ...names];
    checked.push(...facts);
    if (!novel.length && !facts.length) {
      kept.push(sentence);
      continue;
    }
    const coverage = (w: (typeof windows)[number]) =>
      novel.length ? novel.filter((st) => covered(st, w.stems)).length / novel.length : 1;
    if (facts.length) {
      // each fact needs a window that contains it and supports the rest of the sentence
      const missing = facts.filter(
        (f) =>
          !windows.some(
            (w) =>
              (numbers.includes(f) ? w.numbers.has(f) : nameSupported(f, w.folded, w.words)) &&
              coverage(w) >= Math.min(minCoverage, 0.4),
          ),
      );
      if (missing.length) {
        unsupported.push(...missing);
        continue;
      }
      kept.push(sentence);
      continue;
    }
    const best = windows.reduce((m, w) => Math.max(m, coverage(w)), 0);
    if (best >= minCoverage) kept.push(sentence);
    else dropped.push(sentence);
  }
  return { kept: kept.join(" ").trim(), checked, unsupported, dropped };
}

const ABSTAIN =
  /(i (?:do not|don't|cannot|can't|could not|couldn't) (?:know|find|tell|answer)|not (?:mentioned|in the sources|provided|stated|specified)|the sources (?:do not|don't|doesn't)|sources don't say|no information|je ne sais pas|je n'ai pas trouvé|les sources ne|pas d'information|aucune information|ne (?:mentionnent|précisent|disent|indiquent) pas)/i;

export function abstains(answer: string): boolean {
  return ABSTAIN.test(answer);
}

/** True when the "answer" mostly repeats a source verbatim instead of answering. */
export function copiesSource(answer: string, context: Context): boolean {
  const a = fold(answer).replace(/\s+/g, " ").trim();
  if (a.split(" ").length < 25) return false;
  if (/^\[\d+\]/.test(a)) return true;
  const evidence = fold(context.passages.map((p) => p.text).join(" ")).replace(/\s+/g, " ");
  const grams = (s: string) => {
    const w = s.split(" ");
    const out = new Set<string>();
    for (let i = 0; i + 8 <= w.length; i++) out.add(w.slice(i, i + 8).join(" "));
    return out;
  };
  const ag = grams(a);
  if (!ag.size) return false;
  const eg = grams(evidence);
  let shared = 0;
  for (const g of ag) if (eg.has(g)) shared++;
  return shared / ag.size > 0.6;
}

// ---------------------------------------------------------------- extractive fallback

const YEAR = /\b(1\d{3}|20\d{2})\b/;
const MEASURE = /\d[\d,.   ]*\s*(?:m|km|cm|mm|ft|feet|metres|meters|mètres|kg|t|tonnes|tons|%|km2|km²|mi|miles|inhabitants|habitants|people|years|ans|°C|°F)\b/i;

function questionBonus(question: string, sentence: string): number {
  const q = fold(question);
  if (/\b(when|what year|quand|en quelle annee|depuis quand|date)\b/.test(q)) return YEAR.test(sentence) ? 1.5 : 0;
  if (/\b(how (tall|high|big|long|far|heavy|large|deep|old|many|much)|height|hauteur|taille|combien|population|superficie|area|mesure)\b/.test(q)) {
    return MEASURE.test(sentence) || /\d/.test(sentence) ? 1.5 : 0;
  }
  if (/\b(who|qui)\b/.test(q)) return namesIn(sentence).size ? 1 : 0;
  if (/\b(where|ou se|ou est|situe|located)\b/.test(q)) return /\b(in|at|en|dans|à|near|located|situé|situ[ée]e?)\b/.test(sentence) ? 1 : 0;
  return 0;
}

/** Quote the sentences of the sources that best answer the question, with citations.
 *  `score` says how well the best sentence matches (below ~2.5 it is probably off-topic). */
export function extractiveAnswer(question: string, context: Context, maxSentences = 2): { text: string; score: number } {
  const weights = queryWeights(question);
  const scored: [number, string, number][] = [];
  for (const p of context.passages) {
    const sentences = p.source.kind === "wikidata" ? [p.text] : splitSentences(p.text);
    sentences.forEach((sentence, i) => {
      const n = sentence.split(/\s+/).length;
      if (p.source.kind !== "wikidata" && (n < 5 || n > 80)) return;
      let overlap = 0;
      for (const s of new Set(stems(sentence))) overlap += weights.get(s) ?? 0;
      if (!overlap) return;
      let score = overlap + questionBonus(question, sentence) + 0.05 * p.score;
      if (p.position === 0 && i < 2) score += 1;
      if (p.source.number === 1) score += 0.8;
      if (p.source.kind === "wikidata") score += 0.5;
      scored.push([score, sentence, p.source.number ?? 0]);
    });
  }
  const best = scored.sort((a, b) => b[0] - a[0]).slice(0, maxSentences);
  const text = [...new Set(best.map(([, s, n]) => `${s.replace(/\s+$/, "")}${/[.!?]$/.test(s) ? "" : "."} [${n}]`))].join(" ");
  return { text, score: best[0]?.[0] ?? 0 };
}
