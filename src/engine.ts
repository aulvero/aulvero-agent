// Runs a model on this machine with Transformers.js (ONNX Runtime): nothing leaves the computer.

import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { paths } from "./config.js";
import { hfToken, isDownloaded, onnxFile, repoInfo, type Resolved } from "./models.js";

export interface Message {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Progress {
  loaded: number;
  total: number;
  file?: string;
}

export interface GenerateOptions {
  maxNewTokens: number;
  temperature: number;
  repetitionPenalty?: number;
  /** Start of the answer, already written: the model continues it (the result excludes it). */
  prefix?: string;
  onText?: (text: string) => void;
  signal?: AbortSignal;
}

const DTYPE_ORDER = ["fp32", "q8", "fp16", "q4"];

/** The precision to use: the user's choice, else full precision when the model offers it. */
export async function chooseDtype(model: Resolved, wanted: string): Promise<string> {
  if (wanted !== "auto") return wanted;
  let files: string[] = [];
  if (model.local) {
    try {
      files = readdirSync(join(model.id, "onnx"));
    } catch {
      files = [];
    }
  } else {
    for (const d of DTYPE_ORDER) if (isDownloaded(model.id, d)) return d;
    try {
      files = (await repoInfo(model.id)).files.map((f) => basename(f.name));
    } catch {
      return "fp32";
    }
  }
  return DTYPE_ORDER.find((d) => files.includes(onnxFile(d))) ?? "fp32";
}

export class Engine {
  private constructor(
    private tokenizer: any,
    private model: any,
    readonly name: string,
    readonly dtype: string,
    readonly contextLength: number,
    private stopIds: number[],
    private lib: typeof import("@huggingface/transformers"),
  ) {}

  static async load(model: Resolved, dtype: string, onProgress?: (p: Progress) => void): Promise<Engine> {
    const token = hfToken();
    if (token && !process.env.HF_TOKEN) process.env.HF_TOKEN = token; // private models (only sent to huggingface.co)
    const lib = await import("@huggingface/transformers");
    const { env, AutoTokenizer, AutoModelForCausalLM, AutoConfig } = lib;
    env.cacheDir = paths.models;
    env.logLevel = env.logLevel !== undefined ? 40 : env.logLevel; // errors only
    let id = model.id;
    if (model.local) {
      env.allowLocalModels = true;
      env.allowRemoteModels = false;
      env.localModelPath = dirname(model.id) + "/";
      id = basename(model.id);
      if (!existsSync(join(model.id, "onnx", onnxFile(dtype)))) {
        throw new Error(`${model.id} has no onnx/${onnxFile(dtype)}. Export the model to ONNX first (see README).`);
      }
    } else if (process.env.AULVERO_OFFLINE === "1") {
      // Offline: read the downloaded copy, which the cache keeps as <models>/<org>/<name>/.
      env.allowLocalModels = true;
      env.allowRemoteModels = false;
      env.localModelPath = paths.models + "/";
    } else {
      env.allowLocalModels = false;
      env.allowRemoteModels = true;
    }

    const files = new Map<string, { loaded: number; total: number }>();
    const progress_callback = (e: any) => {
      if (!onProgress || !e?.file) return;
      if (e.status === "progress" || e.status === "done") {
        const prev = files.get(e.file) ?? { loaded: 0, total: 0 };
        const total = e.total ?? prev.total;
        files.set(e.file, { loaded: e.status === "done" ? total || prev.loaded : (e.loaded ?? prev.loaded), total });
        let loaded = 0;
        let sum = 0;
        for (const f of files.values()) {
          loaded += f.loaded;
          sum += f.total;
        }
        onProgress({ loaded, total: sum, file: e.file });
      }
    };

    const tokenizer = await AutoTokenizer.from_pretrained(id, { progress_callback });
    const config: any = await AutoConfig.from_pretrained(id, { progress_callback });
    const llm = await AutoModelForCausalLM.from_pretrained(id, { dtype: dtype as any, device: "cpu", progress_callback });

    const stopIds = new Set<number>();
    const eos = config.eos_token_id ?? [];
    for (const i of Array.isArray(eos) ? eos : [eos]) if (typeof i === "number") stopIds.add(i);
    for (const t of ["<|im_end|>", "<eos>", "<|endoftext|>"]) {
      const ids = tokenizer.encode(t, { add_special_tokens: false });
      if (ids.length === 1) stopIds.add(ids[0]);
    }
    const contextLength = Number(config.max_position_embeddings) || 2048;
    return new Engine(tokenizer, llm, model.name, dtype, contextLength, [...stopIds], lib);
  }

  countTokens(text: string): number {
    return this.tokenizer.encode(text, { add_special_tokens: false }).length;
  }

  countMessages(messages: Message[]): number {
    return this.encode(messages).input_ids.dims[1];
  }

  private encode(messages: Message[], prefix?: string): any {
    if (prefix) {
      // The prompt as text, then the start of the answer, tokenized together.
      const head = this.tokenizer.chat_template
        ? this.tokenizer.apply_chat_template(messages, { add_generation_prompt: true, tokenize: false })
        : messages.map((m) => `<|im_start|>${m.role}\n${m.content}<|im_end|>\n`).join("") + "<|im_start|>assistant\n";
      return this.tokenizer(String(head) + prefix, { add_special_tokens: false });
    }
    if (this.tokenizer.chat_template) {
      return this.tokenizer.apply_chat_template(messages, { add_generation_prompt: true, return_dict: true });
    }
    // ChatML, the format Aulvero models are trained on.
    const text = messages.map((m) => `<|im_start|>${m.role}\n${m.content}<|im_end|>\n`).join("") + "<|im_start|>assistant\n";
    return this.tokenizer(text, { add_special_tokens: false });
  }

  async generate(messages: Message[], options: GenerateOptions): Promise<string> {
    const { TextStreamer, InterruptableStoppingCriteria } = this.lib;
    const inputs = this.encode(messages, options.prefix);
    const promptLength = inputs.input_ids.dims[1];
    const maxNewTokens = Math.max(16, Math.min(options.maxNewTokens, this.contextLength - promptLength));
    const stopper = new InterruptableStoppingCriteria();
    const onAbort = () => stopper.interrupt();
    options.signal?.addEventListener("abort", onAbort);
    let streamed = "";
    const streamer = new TextStreamer(this.tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      callback_function: (text: string) => {
        streamed += text;
        options.onText?.(text);
      },
    } as any);
    try {
      const sample = options.temperature > 0;
      const output: any = await this.model.generate({
        ...inputs,
        max_new_tokens: maxNewTokens,
        do_sample: sample,
        ...(sample ? { temperature: options.temperature, top_p: 0.9 } : {}),
        repetition_penalty: options.repetitionPenalty ?? 1.1,
        eos_token_id: this.stopIds,
        streamer,
        stopping_criteria: [stopper],
      });
      const tokens = output.slice ? output.slice(null, [promptLength, null]) : output;
      const text = this.tokenizer.batch_decode(tokens, { skip_special_tokens: true })[0] ?? streamed;
      // A continuation keeps its leading space ("= 24" + " apples").
      return options.prefix ? text.trimEnd() : text.trim();
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async dispose(): Promise<void> {
    try {
      await this.model?.dispose?.();
    } catch {
      // ignore
    }
  }
}
