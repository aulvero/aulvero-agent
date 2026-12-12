// What a session needs, for the interactive screen and the one-shot command alike:
// settings, the model (downloaded on first use), and the agent.

import { Agent } from "./agent.js";
import { HOME, loadSettings, State, type Settings } from "./config.js";
import { chooseDtype, Engine, type Progress } from "./engine.js";
import { builtinHarness, harnessLocation, inspectHarness, type Harness } from "./harness.js";
import { FAMILIES, isDownloaded, repoInfo, resolveModel, type Resolved } from "./models.js";
import { recordInstall } from "./updates.js";

export interface StartOptions {
  model?: string;
  web?: boolean;
  language?: string;
  dtype?: string;
  onProgress?: (p: Progress & { model: string }) => void;
}

/** No model could be loaded (not published yet, private, or offline before the first download). */
export class NoModelError extends Error {
  name = "NoModelError";
}

export class Runtime {
  settings: Settings;
  state = new State();
  engine!: Engine;
  agent!: Agent;
  model!: Resolved;
  /** The model asked for, loaded or not (for update checks and messages). */
  wanted?: Resolved;
  harness: Harness;
  /** Why the configured harness wasn't used (it is invalid): the built-in one runs instead. */
  harnessProblem = "";

  constructor(options: StartOptions = {}) {
    this.settings = loadSettings();
    if (options.web !== undefined) this.settings.web = options.web;
    if (options.language) this.settings.language = options.language;
    if (options.dtype) this.settings.dtype = options.dtype;
    const h = resolveHarness(this.settings);
    this.harness = h.harness;
    this.harnessProblem = h.problem;
    // Usable before any model is loaded: maths and the date need no model.
    this.agent = new Agent(null, this.settings, process.cwd(), this.harness);
  }

  get dtype(): string {
    return this.engine?.dtype ?? "";
  }

  /** True once a model is loaded and questions can be answered. */
  get hasModel(): boolean {
    return Boolean(this.engine);
  }

  /** Load (and download if needed) a model. Keeps the conversation when switching. */
  async load(spec: string, onProgress?: StartOptions["onProgress"]): Promise<void> {
    const model = resolveModel(spec, this.state);
    if (!this.engine) this.wanted = model;
    if (!model.local && !["fp32", "fp16", "q8", "q4"].some((d) => isDownloaded(model.id, d))) {
      // First use: make sure the model exists (and that the account can see it) before downloading.
      try {
        await repoInfo(model.id);
      } catch (err) {
        if (/answered (401|403|404)/.test((err as Error).message)) throw new NoModelError(explainLoadError(model, new Error("404")));
      }
    }
    const dtype = await chooseDtype(model, this.settings.dtype);
    let engine: Engine;
    try {
      engine = await Engine.load(model, dtype, (p) => onProgress?.({ ...p, model: model.name }));
    } catch (err) {
      const msg = explainLoadError(model, err as Error);
      throw /isn't available|no connection/.test(msg) ? new NoModelError(msg) : new Error(msg);
    }
    if (!model.local) await recordInstall(model.id, dtype, this.state);
    const old = this.engine;
    this.engine = engine;
    this.model = model;
    const history = this.agent.history();
    this.agent = new Agent(engine, this.settings, process.cwd(), this.harness);
    this.agent.restore(history);
    if (old && old !== engine) await old.dispose();
  }

  update(settings: Settings): void {
    this.settings = settings;
    this.agent?.update(settings);
  }
}

/** The harness the settings point at; an invalid one is reported and the built-in one used. */
export function resolveHarness(settings: Settings): { harness: Harness; dir: string | null; problem: string } {
  const dir = harnessLocation(settings.harness, HOME);
  if (!dir) return { harness: builtinHarness(), dir: null, problem: "" };
  const { harness, check } = inspectHarness(dir);
  if (!harness) return { harness: builtinHarness(), dir, problem: `${dir}: ${check.errors[0]}` };
  return { harness, dir, problem: "" };
}

export function explainLoadError(model: Resolved, err: Error): string {
  const msg = err.message ?? String(err);
  if (model.local) return msg;
  if (/401|403|404|not found|Could not locate|Unauthorized|gated/i.test(msg)) {
    const family = model.family && FAMILIES[model.family] ? ` (${model.family})` : "";
    if (family && model.id.startsWith("Aulvero/")) {
      return (
        `${model.name} isn't published yet${process.env.HF_TOKEN ? " (or not shared with your account)" : ""}. It downloads automatically once it is.\n` +
        `  Try Aulvero now with another model: /model HuggingFaceTB/SmolLM2-360M-Instruct`
      );
    }
    return (
      `${model.id}${family} isn't available on Hugging Face${process.env.HF_TOKEN ? " for your account" : ""}.\n` +
      `  · Private model? Log in: set HF_TOKEN, or run  hf auth login\n` +
      `  · Other models: aulvero models list   ·   use one: aulvero --model <repo-or-folder>`
    );
  }
  if (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONNRE|network|timed? ?out/i.test(msg)) {
    return `Couldn't download ${model.name}: no connection to huggingface.co. Connect once to download it; after that Aulvero works offline.`;
  }
  return `Couldn't load ${model.name}: ${msg}`;
}
