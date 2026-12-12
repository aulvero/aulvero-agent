// The agent loop: one user message in, one checked answer out.
//
//   route -> run tools (shown as they run) -> build a grounded prompt within the context
//   budget -> generate -> verify every number and name -> retry once -> or quote the sources.
//
// The UI only listens to events, so the same loop drives the interactive screen, the
// one-shot command and the JSON output.

import type { Settings } from "./config.js";
import type { Engine, Message } from "./engine.js";
import { builtinHarness, closestExamples, renderSystem, triggeredSkills, type Harness } from "./harness.js";
import {
  concludeAnswer,
  countWrongEquations,
  cutLoop,
  detectConstraints,
  enforce,
  fixArithmetic,
  hasAnswerMark,
  isWordProblem,
} from "./middleware.js";
import {
  abstains,
  buildContext,
  copiesSource,
  extractiveAnswer,
  verify,
  type Context,
} from "./grounding.js";
import { route, type Lang, type Plan } from "./router.js";
import { mainName, splitSentences, stems } from "./text.js";
import * as calculator from "./tools/calculator.js";
import * as fetchTool from "./tools/fetch.js";
import * as files from "./tools/files.js";
import { result, type Source, type ToolResult } from "./tools/types.js";
import * as web from "./tools/web.js";
import * as wikidata from "./tools/wikidata.js";
import * as wikipedia from "./tools/wikipedia.js";

export type Verdict = "verified" | "quoted" | "exact" | "abstained" | "not-found" | "unverified" | "chat";

export interface Answer {
  text: string;
  verdict: Verdict;
  /** Sources the answer cites (or all the sources it was given), numbered. */
  sources: Source[];
  /** Facts the checker couldn't find in the sources (when it fell back to quoting). */
  unsupported: string[];
  /** The text was already streamed to the screen. */
  streamed: boolean;
  plan: Plan;
  /** What the harness did for this answer (for CAM: which skills, which fixes, what went wrong). */
  trace?: Trace;
}

/**
 * The trajectory of one conversation answer, in a form CAM can read: what was loaded, what
 * the model's first draft got wrong (measured even when the middleware is off), and what the
 * middleware changed.
 */
export interface Trace {
  harness: string;
  mode: Plan["mode"];
  skills: string[];
  shots: number;
  promptTokens: number;
  outputTokens: number;
  /** The draft used its whole length budget (it may not have concluded). */
  truncated: boolean;
  wordProblem: boolean;
  answerMarked: boolean;
  /** Arithmetic results in the draft that a calculator says are wrong. */
  wrongEquations: number;
  /** Formatting the message asked for, and what the draft didn't respect. */
  constraints: string[];
  unmet: string[];
  /** The draft repeated itself. */
  loop: boolean;
  /** What the middleware changed. */
  fixes: string[];
}

export type AgentEvent =
  | { type: "tool-start"; id: number; call: string }
  | { type: "tool-end"; id: number; result: ToolResult }
  | { type: "status"; text: string }
  | { type: "text"; text: string };

export interface TurnOptions {
  signal?: AbortSignal;
  /** Permission prompt (reading files outside the current folder). */
  ask?: files.Ask;
  onEvent?: (event: AgentEvent) => void;
  /** Text piped into the command (cat notes.txt | aulvero "summarise"). */
  stdin?: string;
}

interface Turn {
  user: string;
  assistant: string;
  /** First sentence of a checked answer: what the conversation is about. */
  answerFirstSentence: string;
  plan: Plan;
  sources: Source[];
}

// The conversation system prompt lives in the harness (prompts/system.<lang>.md).
const T = {
  en: {
    groundedSystem: (date: string) =>
      `You are Aulvero, a careful assistant. Today is ${date}. You answer questions only with facts from the sources you are given, and you cite them.`,
    instruction: `Answer the question in English in one to three sentences, using only facts written in the sources above. Cite the sources like [1]. If the sources don't contain the answer, reply exactly: "The sources don't say."`,
    stricter: `Copy the names, dates and numbers exactly as they are written in the sources. Do not add any fact that is not in the sources.`,
    question: "Question",
    sources: "Sources",
    calc: "Exact results (from a calculator)",
    noSources: "I couldn't find reliable information about this, so I won't guess.",
    noSourcesHint: "Try rephrasing with the main name or term, or point me to a page with a link or @file.",
    quoted: "Here is what the sources say:",
    dontSay: "The sources I found don't answer this.",
  },
  fr: {
    groundedSystem: (date: string) =>
      `Tu es Aulvero, un assistant rigoureux. Nous sommes le ${date}. Tu réponds uniquement avec des faits tirés des sources fournies, et tu les cites.`,
    instruction: `Réponds à la question en français, en une à trois phrases, uniquement avec des faits écrits dans les sources ci-dessus. Cite les sources comme ceci : [1]. Si les sources ne contiennent pas la réponse, réponds exactement : « Les sources ne le disent pas. »`,
    stricter: `Recopie les noms, les dates et les nombres exactement comme ils sont écrits dans les sources. N'ajoute aucun fait absent des sources.`,
    question: "Question",
    sources: "Sources",
    calc: "Résultats exacts (calculatrice)",
    noSources: "Je n'ai pas trouvé d'information fiable à ce sujet, donc je préfère ne pas deviner.",
    noSourcesHint: "Essayez de reformuler avec le nom ou le terme principal, ou donnez-moi une page avec un lien ou @fichier.",
    quoted: "Voici ce que disent les sources :",
    dontSay: "Les sources que j'ai trouvées ne répondent pas à cette question.",
  },
};

function today(lang: Lang): string {
  return new Date().toLocaleDateString(lang === "fr" ? "fr-FR" : "en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

function clockAnswer(lang: Lang): string {
  const now = new Date();
  const time = now.toLocaleTimeString(lang === "fr" ? "fr-FR" : "en-GB", { hour: "2-digit", minute: "2-digit" });
  return lang === "fr" ? `Nous sommes le ${today("fr")}, il est ${time}.` : `It's ${today("en")}, ${time}.`;
}

/** For an answer without [n] citations: the sources whose passages share the most with it. */
function supporting(answer: string, context: Context, max = 3): Source[] {
  const words = new Set(stems(answer));
  const score = new Map<Source, number>();
  for (const p of context.passages) {
    const shared = new Set(p.stems.filter((s) => words.has(s))).size;
    score.set(p.source, Math.max(score.get(p.source) ?? 0, shared));
  }
  const best = Math.max(0, ...score.values());
  if (!best) return context.sources.slice(0, max);
  return context.sources.filter((s) => (score.get(s) ?? 0) >= Math.max(2, best * 0.5)).slice(0, max);
}

/** The model repeated its instructions instead of answering. */
function echoesPrompt(text: string): boolean {
  return /Answer the question in|Cite the sources like|Réponds à la question en|Cite les sources comme|^\s*(?:Sources|Question)\s*:/m.test(text);
}

/** The question needs the model and none is loaded (maths and the date don't). */
export class NeedsModelError extends Error {
  name = "NeedsModelError";
}

export class Agent {
  private turns: Turn[] = [];
  private approved = new Set<string>();
  private toolIds = 0;
  /** System messages of a task being solved (CAM practice), added to the harness's prompt. */
  private taskSystem = "";

  constructor(
    private engineOrNull: Engine | null,
    private settings: Settings,
    private cwd = process.cwd(),
    private harnessValue: Harness = builtinHarness(),
  ) {}

  get harness(): Harness {
    return this.harnessValue;
  }

  setHarness(h: Harness): void {
    this.harnessValue = h;
  }

  /**
   * Answer one practice or benchmark task ({role, content} messages) from a fresh start,
   * through the whole harness, like a person's question.
   */
  async solve(messages: Message[], options: TurnOptions = {}): Promise<Answer> {
    this.reset();
    const turns = messages.filter((m) => m.role !== "system");
    const last = turns[turns.length - 1];
    if (!last || last.role !== "user") throw new Error("a task ends with a user message");
    const history: { user: string; assistant: string }[] = [];
    for (let i = 0; i + 1 < turns.length - 1; i += 2) {
      if (turns[i].role === "user" && turns[i + 1].role === "assistant") history.push({ user: turns[i].content, assistant: turns[i + 1].content });
    }
    this.restore(history);
    this.taskSystem = messages.filter((m) => m.role === "system").map((m) => m.content.trim()).filter(Boolean).join("\n\n");
    try {
      return await this.respond(last.content, options);
    } finally {
      this.taskSystem = "";
      this.reset();
    }
  }

  get modelName(): string {
    return this.engineOrNull?.name ?? "";
  }

  private get engine(): Engine {
    if (!this.engineOrNull) throw new NeedsModelError("no model");
    return this.engineOrNull;
  }

  reset(): void {
    this.turns = [];
  }

  /** The conversation so far, for saving and resuming. */
  history(): { user: string; assistant: string }[] {
    return this.turns.map((t) => ({ user: t.user, assistant: t.assistant }));
  }

  restore(history: { user: string; assistant: string }[]): void {
    this.turns = history.map((h) => ({
      ...h,
      answerFirstSentence: "",
      plan: route(h.user, { web: false, language: this.settings.language }),
      sources: [],
    }));
  }

  update(settings: Settings): void {
    this.settings = settings;
  }

  async respond(message: string, options: TurnOptions = {}): Promise<Answer> {
    const prev = this.turns[this.turns.length - 1];
    const plan = route(message, {
      web: this.settings.web && process.env.AULVERO_OFFLINE !== "1",
      language: this.settings.language,
      previous: prev
        ? {
            query: prev.plan.query,
            grounded: prev.plan.mode === "grounded",
            lang: prev.plan.lang,
            subject: mainName(prev.answerFirstSentence) || mainName(prev.plan.query),
          }
        : undefined,
    });
    if (options.stdin?.trim()) {
      plan.mode = "grounded";
      plan.pasted = options.stdin;
    }
    const answer = await this.run(plan, message, options);
    const first = answer.verdict === "verified" ? (splitSentences(answer.text)[0] ?? "") : "";
    this.turns.push({ user: message, assistant: answer.text, answerFirstSentence: first, plan, sources: answer.sources });
    if (this.turns.length > 20) this.turns.shift();
    return answer;
  }

  private async tool(options: TurnOptions, call: string, run: () => Promise<ToolResult>): Promise<ToolResult> {
    const id = ++this.toolIds;
    options.onEvent?.({ type: "tool-start", id, call });
    let res: ToolResult;
    try {
      res = await run();
    } catch (err) {
      res = result("tool", call, { ok: false, error: (err as Error).message, summary: (err as Error).message });
    }
    options.onEvent?.({ type: "tool-end", id, result: res });
    return res;
  }

  private async run(plan: Plan, message: string, options: TurnOptions): Promise<Answer> {
    const t = T[plan.lang];
    const base = { sources: [] as Source[], unsupported: [] as string[], streamed: false, plan };

    // Exact answers: the harness answers, the model isn't involved.
    if (plan.mode === "direct") {
      if (plan.clock) return { ...base, text: clockAnswer(plan.lang), verdict: "exact" };
      const res = await this.tool(options, `Calculator(${plan.calculations[0]})`, async () => calculator.run(plan.calculations[0]));
      if (res.ok) return { ...base, text: res.facts[0].replace(/\*/g, "×"), verdict: "exact" };
      plan.mode = "chat"; // not computable after all: let the model answer
    }
    if (!this.engineOrNull) {
      throw new NeedsModelError(
        plan.lang === "fr"
          ? "Aucun modèle n'est chargé : Aulvero ne peut répondre qu'aux calculs et à la date pour l'instant.\n  /models montre ce qui est disponible · /model <nom, dépôt ou dossier> en charge un"
          : "No model is loaded, so Aulvero can only do maths and the date for now.\n  /models shows what is available · /model <name, repo or folder> loads one",
      );
    }

    const facts: string[] = [];
    for (const expr of plan.calculations) {
      const res = await this.tool(options, `Calculator(${expr})`, async () => calculator.run(expr));
      if (res.ok) facts.push(...res.facts);
    }

    if (plan.mode === "chat") return this.chat(plan, message, facts, options);

    // ---- grounded: gather sources
    const sources: Source[] = [];
    for (const f of plan.files) {
      const res = await this.tool(options, `Read(${f})`, () => files.read(f, this.cwd, options.ask ?? null, this.approved));
      sources.push(...res.sources);
    }
    for (const url of plan.urls) {
      const res = await this.tool(options, `Fetch(${url})`, () => fetchTool.run(url, options.signal));
      sources.push(...res.sources);
    }
    if (plan.pasted) sources.push({ title: plan.lang === "fr" ? "Texte fourni" : "Your text", text: plan.pasted, kind: "stdin" });
    if (plan.searchQuery && !plan.files.length && !plan.urls.length && !plan.pasted) {
      sources.push(...(await this.lookUp(plan, options)));
      if (plan.followUp) {
        const previous = this.turns[this.turns.length - 1]?.sources ?? [];
        for (const s of previous) if (!sources.some((x) => x.url === s.url && x.title === s.title)) sources.push(s);
      }
    }
    if (options.signal?.aborted) throw new DOMException("cancelled", "AbortError");
    if (!sources.length) {
      return { ...base, text: `${t.noSources}\n${t.noSourcesHint}`, verdict: "not-found" };
    }
    return this.grounded(plan, sources, facts, options);
  }

  /** Wikipedia (+ Wikidata facts for the best article) and, if configured, the web. */
  private async lookUp(plan: Plan, options: TurnOptions): Promise<Source[]> {
    const q = plan.searchQuery!;
    const webConfig = { braveApiKey: this.settings.braveApiKey, searxngUrl: this.settings.searxngUrl };
    const wikiTask = (async () => {
      const queries = [plan.query, mainName(plan.query), q];
      let res = await this.tool(options, plan.lang === "en" ? `Wikipedia("${q}")` : `Wikipedia.${plan.lang}("${q}")`, () =>
        wikipedia.searchMany(queries, plan.lang, 3, options.signal, q),
      );
      let lang: Lang = plan.lang;
      if (!res.sources.length && plan.lang !== "en") {
        res = await this.tool(options, `Wikipedia("${q}")`, () => wikipedia.searchMany(queries, "en", 3, options.signal, q));
        lang = "en";
      }
      // Structured facts (Wikidata) for the two best articles.
      const facts = await Promise.all(
        res.sources.slice(0, 2).map((article) =>
          this.tool(options, `Wikidata("${article.title}")`, async () => {
            const qid = await wikidata.itemFor(article.title, lang, options.signal);
            const source = qid ? await wikidata.facts(qid, plan.lang, options.signal) : null;
            return result("wikidata", `Wikidata("${article.title}")`, {
              summary: source ? `${source.text.split("\n").length - 1} facts` : "no structured facts",
              sources: source ? [source] : [],
            });
          }),
        ),
      );
      return [...facts.flatMap((f) => f.sources), ...res.sources];
    })();
    const webTask = web.webSearchAvailable(webConfig)
      ? this.tool(options, `WebSearch("${q}")`, () => web.search(q, plan.lang, webConfig, ["wikipedia.org"], options.signal)).then((r) => r.sources)
      : Promise.resolve([] as Source[]);
    const [wiki, webSources] = await Promise.all([wikiTask, webTask]);
    return [...wiki, ...webSources];
  }

  private systemPrompt(lang: Lang): string {
    const base = renderSystem(this.harnessValue, lang, this.engine.name, today(lang));
    return this.taskSystem ? `${base}\n\n${this.taskSystem}` : base;
  }

  /** Recent turns that fit the budget, oldest first. */
  private historyMessages(budget: number, maxTurns: number): Message[] {
    const out: Message[] = [];
    let used = 0;
    for (const turn of this.turns.slice(-maxTurns).reverse()) {
      const cost = this.engine.countTokens(turn.user) + this.engine.countTokens(turn.assistant) + 10;
      if (used + cost > budget) break;
      out.unshift({ role: "user", content: turn.user }, { role: "assistant", content: turn.assistant });
      used += cost;
    }
    return out;
  }

  private async chat(plan: Plan, message: string, facts: string[], options: TurnOptions): Promise<Answer> {
    const t = T[plan.lang];
    const h = this.harnessValue;
    const ctx = Math.min(this.engine.contextLength, 4096);
    const reserve = Math.min(this.settings.maxNewTokens, Math.floor(ctx / 3));
    let content = message;
    if (facts.length) content += `\n\n${t.calc}:\n${facts.join("\n")}`;

    // Skills and their worked examples: loaded only when the message calls for them, and only
    // within their share of the context (a small model's context is precious).
    let system = this.systemPrompt(plan.lang);
    const skillBudget = Math.floor(ctx * h.knobs.maxSkillShare);
    let skillTokens = 0;
    const loaded: string[] = [];
    const shots: Message[] = [];
    for (const skill of triggeredSkills(h, message)) {
      const cost = this.engine.countTokens(skill.body) + 4;
      if (skillTokens + cost > skillBudget) continue;
      system += `\n\n${skill.body}`;
      skillTokens += cost;
      loaded.push(skill.name);
      for (const ex of closestExamples(skill, message, skill.shots)) {
        const exCost = this.engine.countTokens(ex.user) + this.engine.countTokens(ex.assistant) + 10;
        if (skillTokens + exCost > skillBudget) break;
        shots.push({ role: "user", content: ex.user }, { role: "assistant", content: ex.assistant });
        skillTokens += exCost;
      }
    }

    const fixed = this.engine.countTokens(system) + skillTokens + this.engine.countTokens(content) + 20;
    const messages: Message[] = [
      { role: "system", content: system },
      ...shots,
      ...this.historyMessages(Math.max(0, ctx - reserve - fixed), 6),
      { role: "user", content: this.fitText(content, ctx - reserve - this.engine.countTokens(system) - skillTokens - 20) },
    ];
    options.onEvent?.({ type: "status", text: "thinking" });
    const penalty = h.knobs.chatRepetitionPenalty;
    const draft = await this.engine.generate(messages, {
      maxNewTokens: reserve,
      temperature: this.settings.temperature,
      repetitionPenalty: penalty,
      signal: options.signal,
      onText: (chunk) => options.onEvent?.({ type: "text", text: chunk }),
    });

    // What the draft got wrong, measured whether or not the middleware is on.
    const constraints = detectConstraints(message);
    const outputTokens = this.engine.countTokens(draft);
    const trace: Trace = {
      harness: h.version,
      mode: plan.mode,
      skills: loaded,
      shots: shots.length / 2,
      promptTokens: this.engine.countMessages(messages),
      outputTokens,
      truncated: outputTokens >= reserve - 2,
      wordProblem: isWordProblem(message),
      answerMarked: hasAnswerMark(draft),
      wrongEquations: countWrongEquations(draft),
      constraints: constraints.map((c) => c.name),
      unmet: constraints.filter((c) => !c.satisfied(draft)).map((c) => c.name),
      loop: cutLoop(draft).cut,
      fixes: [],
    };

    const cont = (prefix: string, n: number) =>
      this.engine.generate(messages, { prefix, maxNewTokens: n, temperature: 0, repetitionPenalty: penalty, signal: options.signal });
    const ask = (instruction: string, n: number) =>
      this.engine.generate(
        [
          { role: "system", content: this.systemPrompt(plan.lang) },
          { role: "user", content: instruction },
        ],
        { maxNewTokens: n, temperature: 0, repetitionPenalty: penalty, signal: options.signal },
      );

    let text = draft;
    const mw = h.middleware;
    if (mw.loopGuard) {
      const cut = cutLoop(text);
      if (cut.cut) {
        text = cut.text;
        trace.fixes.push("loop: cut a repeated passage");
      }
    }
    if (mw.calc && trace.wrongEquations > 0) {
      options.onEvent?.({ type: "status", text: "checking the arithmetic" });
      const left = (prefix: string) => Math.max(32, reserve - this.engine.countTokens(prefix));
      const res = await fixArithmetic(text, (prefix) => cont(prefix, left(prefix)), h.knobs.maxCalcFixes, reserve);
      text = res.text;
      trace.fixes.push(...res.fixes.map((f) => `calc: ${f}`));
      if (mw.loopGuard) text = cutLoop(text).text;
    }
    if (mw.finalAnswer && trace.wordProblem) {
      const res = await concludeAnswer(text, (prefix, n) => cont(prefix, n));
      if (res.added) {
        text = res.text;
        trace.fixes.push("finalAnswer: stated the answer");
      }
    }
    if (mw.format && constraints.length) {
      const res = await enforce(text, constraints, ask);
      text = res.text;
      trace.fixes.push(...res.fixed.map((f) => `format: ${f}`));
    }
    return { text, verdict: plan.unverifiable ? "unverified" : "chat", sources: [], unsupported: [], streamed: true, plan, trace };
  }

  /** Cut a message that is too long for the context (keeps the start and the end). */
  private fitText(text: string, budget: number): string {
    if (this.engine.countTokens(text) <= budget) return text;
    let keep = text.length;
    while (keep > 200 && this.engine.countTokens(text.slice(0, keep / 2) + text.slice(-keep / 2)) > budget - 10) keep = Math.floor(keep * 0.8);
    return `${text.slice(0, keep / 2)}\n[…]\n${text.slice(-keep / 2)}`;
  }

  private groundedMessages(plan: Plan, context: Context, facts: string[], stricter: boolean): Message[] {
    const t = T[plan.lang];
    let user = `${t.sources}:\n${context.text}\n\n`;
    if (facts.length) user += `${t.calc}:\n${facts.join("\n")}\n\n`;
    user += `${t.question}: ${plan.query}\n\n${t.instruction}`;
    if (stricter) user += ` ${t.stricter}`;
    return [
      { role: "system", content: T[plan.lang].groundedSystem(today(plan.lang)) },
      { role: "user", content: user },
    ];
  }

  private async grounded(plan: Plan, sources: Source[], facts: string[], options: TurnOptions): Promise<Answer> {
    const t = T[plan.lang];
    const ctx = Math.min(this.engine.contextLength, 4096);
    const reserve = Math.min(256, this.settings.maxNewTokens);
    const skeleton = this.groundedMessages(plan, { text: "", sources: [], passages: [], documents: [] }, facts, true);
    const fixed = skeleton.reduce((n, m) => n + this.engine.countTokens(m.content), 0) + 40;
    const budget = Math.max(200, ctx - reserve - fixed);
    const context = buildContext(plan.query, sources, budget, (s) => this.engine.countTokens(s));
    const cited = (text: string) => {
      const numbers = new Set([...text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
      const list = context.sources.filter((s) => numbers.has(s.number ?? 0));
      return list.length ? list : supporting(text, context);
    };
    const quote = (unsupported: string[], minCoverage = this.harnessValue.knobs.minQuoteCoverage): Answer => {
      const quoted = extractiveAnswer(plan.query, context);
      if (process.env.AULVERO_DEBUG) {
        console.error(`[quote cov ${quoted.coverage.toFixed(2)} typed ${quoted.typed}] ${quoted.text}`);
      }
      if (!quoted.text || !quoted.typed || quoted.coverage < minCoverage) {
        return { text: t.dontSay, verdict: "abstained", sources: context.sources, unsupported, streamed: false, plan };
      }
      return { text: `${t.quoted}\n${quoted.text}`, verdict: "quoted", sources: cited(quoted.text), unsupported, streamed: false, plan };
    };

    // The question and the computed facts count as known, as do earlier answers that were checked.
    const known = `${plan.query}\n${facts.join("\n")}`;
    let unsupported: string[] = [];
    for (const stricter of [false, true]) {
      options.onEvent?.({ type: "status", text: stricter ? "rechecking" : "writing" });
      const text = await this.engine.generate(this.groundedMessages(plan, context, facts, stricter), {
        maxNewTokens: reserve,
        temperature: 0,
        repetitionPenalty: 1.0,
        signal: options.signal,
      });
      if (!text || echoesPrompt(text)) {
        if (!stricter) continue;
        return quote([]);
      }
      if (abstains(text)) {
        // The model says the sources don't answer. A clear match in the sources is quoted
        // (word for word, so it can't be wrong); otherwise the fixed sentence, nothing invented.
        const answer = quote([], this.harnessValue.knobs.minQuoteAfterAbstain);
        return answer.verdict === "quoted" ? answer : { ...answer, text: t.dontSay };
      }
      if (copiesSource(text, context)) return quote([]);
      options.onEvent?.({ type: "status", text: "checking" });
      const verdict = verify(text, context.documents, known);
      // The opening sentence carries the answer: if it isn't supported, the rest can't stand alone.
      const leadDropped = verdict.dropped.length > 0 && verdict.dropped[0] === splitSentences(text.replace(/^\s*\d+[.)]\s/gm, " "))[0];
      if (!verdict.unsupported.length && verdict.kept && !leadDropped) {
        return { text: verdict.kept, verdict: "verified", sources: cited(verdict.kept), unsupported: [], streamed: false, plan };
      }
      unsupported = verdict.unsupported.length ? verdict.unsupported : verdict.dropped;
    }
    return quote(unsupported);
  }
}
