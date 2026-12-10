// The router decides, for each message, what the harness does before the model writes a word:
// compute it exactly, look it up, read what the user pointed at, or just talk.
// The model never decides alone whether to trust its memory: facts are always looked up.

import { looksLikeMath } from "./tools/calculator.js";
import { detectLanguage, fold, keywords, words } from "./text.js";

export type Lang = "en" | "fr";

export interface Plan {
  /** chat: the model answers alone. grounded: from sources, checked. direct: the harness answers (maths). */
  mode: "chat" | "grounded" | "direct";
  lang: Lang;
  /** What the question is about, for ranking (includes the previous question for follow-ups). */
  query: string;
  /** Search keywords for Wikipedia, Wikidata and the web. */
  searchQuery?: string;
  urls: string[];
  files: string[];
  /** Pasted text to answer from (a long message with an instruction). */
  pasted?: string;
  /** Exact computations to run; with mode "direct" the first one is the whole answer. */
  calculations: string[];
  /** A factual question that couldn't be checked (web off): the answer is marked unverified. */
  unverifiable: boolean;
  /** Reuse the previous turn's sources (follow-up question). */
  followUp: boolean;
  /** Date or time question: answered from the system clock. */
  clock?: boolean;
}

export interface RouteOptions {
  web: boolean;
  language: string; // auto, en, fr
  /** The previous turn; `subject` is what it was about ("Alexander Fleming"), for pronouns. */
  previous?: { query: string; grounded: boolean; lang: Lang; subject?: string };
}

const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+/gi;
const FILE_RE = /(?:^|\s)@((?:~|\.{1,2})?\/?[^\s@]+)/g;

const LEAD_IN =
  /^(?:what(?:'s| is)|how much is|calculate|compute|evaluate|solve|work out|quel est le résultat de|combien (?:font|fait|vaut)|calcule[rz]?|que vaut|résous)\s*:?\s*/i;
const PERCENT_OF = /(\d+(?:[.,]\d+)?)\s*%\s*(?:of|de|du|des)\s*(\d[\d\s.,]*)/i;
const EMBEDDED_MATH = /(?:\d[\d.,]*|\))\s*(?:[-+*/×÷^]|\*\*)\s*(?:[\d(][\d\s.,+\-*/×÷^()]*)/g;

const CLOCK =
  /^(?:what(?:'s| is) (?:the )?(?:time|date|day)(?: is it)?(?: today| now)?|what time is it|what day is (?:it|today)|today's date|quelle heure (?:est-il|il est)|on est quel jour|quel jour (?:sommes-nous|on est|est-on)|quelle est la date(?: d'aujourd'hui)?|la date d'aujourd'hui)\s*\??\s*$/i;
const SMALL_TALK =
  /^(?:hi|hello|hey|yo|good (?:morning|afternoon|evening|night)|thanks?(?: you)?|thank you|ok(?:ay)?|cool|great|nice|bye|goodbye|see you|how are you|bonjour|bonsoir|salut|coucou|merci(?: beaucoup)?|d'accord|super|génial|au revoir|à plus|ça va|comment ça va|comment vas-tu)\b[\s!.?,]*(?:aulvero)?[\s!.?]*$/i;
const ABOUT_ME =
  /\b(?:who are you|what are you|what can you do|your name|who (?:made|created|trained|built) you|are you (?:an? )?(?:ai|bot|human|chatgpt|claude)|qui es[- ]tu|qui êtes[- ]vous|tu es qui|que sais[- ]tu faire|ton nom|qui t'a (?:créé|fait|entraîné))\b/i;
// Writing and transforming: no facts to look up (the content comes from the user or is creative).
const CREATIVE =
  /^(?:please\s+|can you\s+|could you\s+|peux-tu\s+|pourrais-tu\s+|tu peux\s+)?(?:write|compose|draft|rewrite|rephrase|reword|paraphrase|translate|correct|proofread|fix|improve|shorten|simplify|summari[sz]e|brainstorm|imagine|invent|create|generate|make up|list (?:ideas|names)|give me (?:ideas|names|a name|a title|a slogan)|suggest|écris|écrire|rédige|rédiger|réécris|reformule|traduis|traduire|corrige|corriger|améliore|résume|résumer|imagine|invente|crée|génère|propose|donne-moi des idées)\b/i;
const CODE = /\b(?:code|function|python|javascript|typescript|java|c\+\+|rust|sql|regex|bash|script|bug|error|compile|algorithm|fonction|programme)\b/i;
const QUESTION_START =
  /^(?:who|whom|whose|what|when|where|which|why|how (?:many|much|tall|high|big|long|far|old|deep|large|heavy|fast)|is|are|was|were|did|does|do|has|have|can|could|tell me (?:about|more)|explain|define|describe|qui|que|quoi|quand|où|ou est|quel(?:le)?s?|combien|pourquoi|est-ce|qu'est-ce|explique|définis|décris|parle-moi|dis-moi)\b/i;
const HOW_TO = /^(?:how (?:do|can|should|to|would)|comment (?:faire|puis-je|peut-on|on fait|je)|what should i|que dois-je|should i|dois-je)\b/i;
const PRONOUN_FOLLOW_UP = /\b(?:he|she|it|they|him|her|his|its|their|them|il|elle|ils|elles|lui|leur|leurs|son|sa|ses)\b/i;
const FOLLOW_UP_START = /^(?:and|what about|how about|et|et pour|et en|also|aussi)\b/i;

function resolvePronoun(question: string, subject: string): string {
  let done = false;
  const once = (re: RegExp, by: (m: string) => string) => {
    if (done) return;
    const next = question.replace(re, (m) => by(m));
    if (next !== question) {
      question = next;
      done = true;
    }
  };
  once(/\b(?:his|her|its|their)\b(?=\s+\p{L})/iu, () => `${subject}'s`);
  once(/\b(?:he|she|it|they|him|them)\b/i, () => subject);
  once(/\b(?:il|elle|ils|elles|lui)\b/i, () => subject);
  once(/\b(?:son|sa|ses|leur|leurs)\s+(\p{L}+)/iu, (m) => `${m} de ${subject}`);
  return question;
}

const NUM = String.raw`\d[\d.,]*`;
const SPOKEN: [RegExp, string][] = [
  [new RegExp(String.raw`(?:the )?square root of\s+(${NUM})`, "gi"), "sqrt($1)"],
  [new RegExp(String.raw`(?:la )?racine carrée de\s+(${NUM})`, "gi"), "sqrt($1)"],
  [new RegExp(String.raw`(${NUM})\s+(?:squared|au carré)`, "gi"), "$1^2"],
  [new RegExp(String.raw`(${NUM})\s+(?:cubed|au cube)`, "gi"), "$1^3"],
  [new RegExp(String.raw`(${NUM})\s*(?:percent|per cent|pour ?cent)`, "gi"), "$1%"],
  [/\s+(?:to the power of|raised to(?: the power of)?|à la puissance|puissance)\s+(?=[\d(])/gi, " ^ "],
  [/\s+(?:times|multiplied by|multiplié par|multipliés par|fois|x)\s+(?=[\d(])/gi, " * "],
  [/\s+(?:divided by|over|divisé par|divisés par)\s+(?=[\d(])/gi, " / "],
  [/\s+(?:plus|and|et)\s+(?=[\d(])/gi, " + "],
  [/\s+(?:minus|moins)\s+(?=[\d(])/gi, " - "],
];

/** "12 times 12", "7 multiplié par 8", "square root of 144" -> 12 * 12, 7 * 8, sqrt(144).
 * Words become operators only between numbers, so ordinary sentences are left alone. */
export function spokenMath(text: string): string {
  let out = text;
  for (const [re, to] of SPOKEN) out = out.replace(re, to);
  return out;
}

function mathExpression(text: string): string | null {
  const spoken = spokenMath(text);
  const stripped = spoken.trim().replace(LEAD_IN, "").replace(/[?!.=\s]+$/, "").trim();
  if (stripped && looksLikeMath(stripped)) return stripped;
  const pct = PERCENT_OF.exec(spoken);
  if (pct && spoken.replace(pct[0], "").replace(LEAD_IN, "").replace(/[?!.=\s]/g, "").length === 0) {
    return `${pct[1]}% * ${pct[2].trim()}`;
  }
  return null;
}

export function route(message: string, options: RouteOptions): Plan {
  const text = message.trim();
  const lang: Lang =
    options.language === "en" || options.language === "fr"
      ? options.language
      : detectLanguage(text, options.previous?.lang ?? "en");
  const urls = [...new Set(text.match(URL_RE) ?? [])];
  const files = [...text.matchAll(FILE_RE)].map((m) => m[1].replace(/[.,;:!?]+$/, ""));
  const question = text.replace(URL_RE, " ").replace(FILE_RE, " ").replace(/\s+/g, " ").trim();
  const plan: Plan = { mode: "chat", lang, query: question || text, urls, files, calculations: [], unverifiable: false, followUp: false };

  // 0. Date and time: the clock knows, the model doesn't.
  if (CLOCK.test(question)) {
    plan.mode = "direct";
    plan.clock = true;
    return plan;
  }
  // 1. Pure arithmetic: the harness answers exactly; the model isn't involved.
  const whole = mathExpression(question);
  if (whole && !urls.length && !files.length) {
    plan.mode = "direct";
    plan.calculations = [whole];
    return plan;
  }
  // Arithmetic inside a longer message: compute it and give the result to the model.
  for (const m of question.matchAll(EMBEDDED_MATH)) {
    const expr = m[0].trim().replace(/[.,]+$/, "");
    if (looksLikeMath(expr)) plan.calculations.push(expr);
  }
  const pct = PERCENT_OF.exec(question);
  if (pct) plan.calculations.push(`${pct[1]}% * ${pct[2].trim()}`);

  // 2. The user pointed at something: answer from it.
  if (urls.length || files.length) {
    plan.mode = "grounded";
    return plan;
  }
  // A long pasted text with an instruction: the text is the source.
  if (text.length > 600 && text.split("\n").length > 3) {
    const [first, ...rest] = text.split("\n");
    plan.mode = "grounded";
    plan.pasted = rest.join("\n");
    plan.query = first;
    return plan;
  }

  // A word problem: the computed results are the facts; an encyclopedia can't help.
  if (plan.calculations.length) return plan;

  // 3. Conversation, writing, code: the model answers alone.
  if (SMALL_TALK.test(question) || ABOUT_ME.test(question)) return plan;
  if (CREATIVE.test(question) || CODE.test(question)) return plan;

  // 4. Knowledge: look it up, answer from the sources, check the answer.
  const wordCount = words(question).length;
  const prev = options.previous;
  // "When did he die?", "and his wife?", "et sa population ?" after a looked-up answer
  const isFollowUp = Boolean(
    prev?.grounded && wordCount <= 8 && (PRONOUN_FOLLOW_UP.test(question) || FOLLOW_UP_START.test(question)),
  );
  const isQuestion =
    /\?\s*$/.test(question) || QUESTION_START.test(question) || HOW_TO.test(question) || (wordCount <= 5 && /\p{Lu}/u.test(question));
  if (!isQuestion && !isFollowUp) return plan;

  if (HOW_TO.test(question) && !/\b(work|works|fonctionne|marche)\b/i.test(question)) {
    // Procedures and advice: no encyclopedia answer to check against; the model answers.
    return plan;
  }
  plan.followUp = isFollowUp;
  if (isFollowUp && prev?.subject && PRONOUN_FOLLOW_UP.test(question)) {
    // "When did he die?" -> "When did Alexander Fleming die?"
    plan.query = resolvePronoun(question, prev.subject);
    plan.searchQuery = keywords(plan.query);
  } else if (isFollowUp && prev) {
    const subject = prev.subject || keywords(prev.query, 4);
    plan.query = `${question.replace(/\s*\?$/, "")} (${subject})?`;
    plan.searchQuery = keywords(`${subject} ${question}`);
  } else {
    plan.query = question;
    plan.searchQuery = keywords(question);
  }
  if (!options.web) {
    plan.unverifiable = true;
    return plan;
  }
  plan.mode = "grounded";
  return plan;
}

/** For tests and /debug: a one-line description of the plan. */
export function describe(plan: Plan): string {
  const parts: string[] = [plan.mode, plan.lang];
  if (plan.searchQuery) parts.push(`search="${plan.searchQuery}"`);
  if (plan.calculations.length) parts.push(`calc=${plan.calculations.join(" | ")}`);
  if (plan.urls.length) parts.push(`urls=${plan.urls.length}`);
  if (plan.files.length) parts.push(`files=${plan.files.join(",")}`);
  if (plan.followUp) parts.push("follow-up");
  if (plan.unverifiable) parts.push("unverifiable");
  return parts.join(" ");
}

export const _internal = { mathExpression, fold };
