// What a session needs, for the interactive screen and the one-shot command alike:
// settings, the model (downloaded on first use), and the agent.

import { Agent } from "./agent.js";
import { loadSettings, State, type Settings } from "./config.js";
import { chooseDtype, Engine, type Progress } from "./engine.js";
import { FAMILIES, isDownloaded, repoInfo, resolveModel, type Resolved } from "./models.js";
import { recordInstall } from "./updates.js";

export interface StartOptions {
  model?: string;
  web?: boolean;
  language?: string;
  dtype?: string;
  onProgress?: (p: Progress & { model: string }) => void;
}

export class Runtime {
  settings: Settings;
  state = new State();
  engine!: Engine;
  agent!: Agent;
  model!: Resolved;

  constructor(options: StartOptions = {}) {
    this.settings = loadSettings();
    if (options.web !== undefined) this.settings.web = options.web;
    if (options.language) this.settings.language = options.language;
    if (options.dtype) this.settings.dtype = options.dtype;
  }

  get dtype(): string {
    return this.engine?.dtype ?? "";
  }

  /** Load (and download if needed) a model. Keeps the conversation when switching. */
  async load(spec: string, onProgress?: StartOptions["onProgress"]): Promise<void> {
    const model = resolveModel(spec, this.state);
    if (!model.local && !["fp32", "fp16", "q8", "q4"].some((d) => isDownloaded(model.id, d))) {
      // First use: make sure the model exists (and that the account can see it) before downloading.
      try {
        await repoInfo(model.id);
      } catch (err) {
        if (/answered (401|403|404)/.test((err as Error).message)) throw new Error(explainLoadError(model, new Error("404")));
      }
    }
    const dtype = await chooseDtype(model, this.settings.dtype);
    let engine: Engine;
    try {
      engine = await Engine.load(model, dtype, (p) => onProgress?.({ ...p, model: model.name }));
    } catch (err) {
      throw new Error(explainLoadError(model, err as Error));
    }
    if (!model.local) await recordInstall(model.id, dtype, this.state);
    const old = this.engine;
    this.engine = engine;
    this.model = model;
    if (this.agent) {
      const history = this.agent.history();
      this.agent = new Agent(engine, this.settings);
      this.agent.restore(history);
    } else {
      this.agent = new Agent(engine, this.settings);
    }
    if (old && old !== engine) await old.dispose();
  }

  update(settings: Settings): void {
    this.settings = settings;
    this.agent?.update(settings);
  }
}

export function explainLoadError(model: Resolved, err: Error): string {
  const msg = err.message ?? String(err);
  if (model.local) return msg;
  if (/401|403|404|not found|Could not locate|Unauthorized|gated/i.test(msg)) {
    const family = model.family && FAMILIES[model.family] ? ` (${model.family})` : "";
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
