// Slash commands of the interactive screen.

import { saveSettings, setSetting, SETTING_HELP, type Settings } from "./config.js";
import { FAMILIES, installed, listRemote, newestChat, parseName } from "./models.js";
import type { Command } from "./ui/Input.js";
import { agentNotice, modelNotices } from "./updates.js";
import type { Runtime } from "./runtime.js";
import { VERSION } from "./version.js";

export const COMMANDS: Command[] = [
  { name: "help", help: "Show commands and tips" },
  { name: "clear", help: "Start a new conversation" },
  { name: "model", args: "[name]", help: "Show or switch the model (heron, kestrel, a repo or a folder)" },
  { name: "models", help: "Models on this computer and on Hugging Face" },
  { name: "sources", help: "Full sources of the last answer" },
  { name: "web", args: "[on|off]", help: "Look up facts to check answers" },
  { name: "lang", args: "[auto|en|fr]", help: "Answer language" },
  { name: "config", args: "[key value]", help: "Show or change a setting" },
  { name: "update", help: "Check for a new Aulvero and new models" },
  { name: "version", help: "Show the version" },
  { name: "exit", help: "Quit (Ctrl+C twice)" },
];

export type Output = { text: string; color?: string };

export interface CommandContext {
  runtime: Runtime;
  /** Reload the model (with progress on screen). */
  switchModel: (spec: string) => Promise<void>;
  clear: () => void;
  exit: () => void;
  lastSources: () => string;
}

const ON = /^(on|true|yes|1|oui)$/i;
const OFF = /^(off|false|no|0|non)$/i;

export async function runCommand(line: string, ctx: CommandContext): Promise<Output[]> {
  const [raw, ...rest] = line.slice(1).trim().split(/\s+/);
  const name = (raw ?? "").toLowerCase();
  const arg = rest.join(" ").trim();
  const rt = ctx.runtime;
  const save = (s: Settings) => {
    saveSettings(s);
    rt.update(s);
  };

  switch (name) {
    case "help":
    case "?":
      return [
        {
          text: [
            "Commands",
            ...COMMANDS.map((c) => `  /${`${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(20)} ${c.help}`),
            "",
            "How Aulvero answers",
            "  · Facts are looked up (Wikipedia, Wikidata) and every name and number is checked.",
            "  · If the model's answer doesn't match the sources, you get the sources' own words.",
            "  · If nothing answers the question, Aulvero says so instead of guessing.",
            "  · Maths is computed exactly; the date comes from your computer's clock.",
            "",
            "Tips",
            "  @notes.md what are the deadlines?     read a file and answer from it",
            "  https://… summarise this page          read a web page",
            "  cat report.txt | aulvero -p \"summary\"  answer from piped text",
            "  Esc interrupts an answer · ↑ previous prompts · \\ + Enter for a new line",
          ].join("\n"),
        },
      ];
    case "clear":
    case "reset":
    case "new":
      rt.agent?.reset();
      ctx.clear();
      return [];
    case "exit":
    case "quit":
    case "q":
      ctx.exit();
      return [];
    case "version":
      return [{ text: `Aulvero ${VERSION} · model ${rt.hasModel ? `${rt.model.name} (${rt.dtype})` : "none loaded"}` }];
    case "model": {
      if (!arg) {
        const fams = Object.entries(FAMILIES)
          .map(([f, i]) => `  ${f.padEnd(8)} ${i.size.padEnd(5)} ${i.about}`)
          .join("\n");
        const now = rt.hasModel ? `Model: ${rt.model.name} (${rt.dtype})` : "No model loaded yet.";
        return [{ text: `${now}\n\n${rt.hasModel ? "Switch" : "Load one"} with /model <name>:\n${fams}\n  or a Hugging Face repo id, or a folder with an ONNX model` }];
      }
      const hadModel = rt.hasModel;
      await ctx.switchModel(arg);
      if (!hadModel) {
        // The default (e.g. Heron) isn't available yet: keep it, so Aulvero switches to it by
        // itself once it is published.
        return [{ text: `Now using ${rt.model.name} (${rt.dtype}) for this session. Your default stays ${rt.settings.model}: it loads by itself once it is available.`, color: "green" }];
      }
      save({ ...rt.settings, model: arg });
      return [{ text: `Now using ${rt.model.name} (${rt.dtype}). Saved as your default.`, color: "green" }];
    }
    case "models": {
      const local = Object.values(installed(rt.state));
      const lines = ["On this computer:"];
      if (!local.length) lines.push("  (none yet)");
      for (const m of local) lines.push(`  ${m.repo}  ${m.dtype}${rt.hasModel && m.repo === rt.model.id ? "  ← in use" : ""}`);
      try {
        const remote = await listRemote();
        const newest = newestChat(remote);
        lines.push("", "On Hugging Face (Aulvero):");
        if (!remote.length) lines.push("  (none published yet)");
        for (const m of remote.sort((a, b) => a.repo.localeCompare(b.repo))) {
          const n = parseName(m.repo);
          const latest = n && newest.get(n.family)?.repo === m.repo ? "  latest" : "";
          lines.push(`  ${m.repo}${m.private ? "  (private)" : ""}${latest}`);
        }
      } catch {
        lines.push("", "Hugging Face: offline");
      }
      return [{ text: lines.join("\n") }];
    }
    case "sources":
      return [{ text: ctx.lastSources() || "No sources yet: ask a factual question first." }];
    case "web": {
      const on = arg ? (ON.test(arg) ? true : OFF.test(arg) ? false : null) : !rt.settings.web;
      if (on === null) return [{ text: "Use /web on or /web off", color: "yellow" }];
      save({ ...rt.settings, web: on });
      return [
        on
          ? { text: "Lookups on: facts are checked against Wikipedia and Wikidata.", color: "green" }
          : { text: "Lookups off: answers come from the model alone and are marked as not checked.", color: "yellow" },
      ];
    }
    case "lang":
    case "language": {
      if (!/^(auto|en|fr)$/.test(arg)) return [{ text: `Language: ${rt.settings.language}. Use /lang auto, /lang en or /lang fr.` }];
      save({ ...rt.settings, language: arg });
      return [{ text: `Language: ${arg}`, color: "green" }];
    }
    case "config":
    case "settings": {
      if (!arg) {
        return [
          {
            text: Object.entries(rt.settings)
              .map(([k, v]) => `  ${k.padEnd(14)} ${k.toLowerCase().includes("key") && v ? "••••" : JSON.stringify(v)}  — ${SETTING_HELP[k as keyof Settings] ?? ""}`)
              .join("\n"),
          },
        ];
      }
      const [key, ...value] = arg.split(/\s+/);
      try {
        save(setSetting(rt.settings, key, value.join(" ")));
        return [{ text: `${key} = ${JSON.stringify((rt.settings as any)[key])}`, color: "green" }];
      } catch (err) {
        return [{ text: (err as Error).message, color: "red" }];
      }
    }
    case "update": {
      const out: Output[] = [];
      const agent = await agentNotice(rt.state, true);
      out.push(
        agent
          ? { text: `${agent.text} It installs when you quit${rt.settings.autoUpdate ? "" : " (autoUpdate is off: run aulvero update)"}.`, color: "yellow" }
          : { text: `Aulvero ${VERSION} is up to date.`, color: "green" },
      );
      const current = rt.hasModel ? rt.model : rt.wanted;
      if (!current) return out;
      const models = await modelNotices(current, rt.state, true);
      for (const n of models) out.push({ text: `${n.text} → ${n.action}`, color: "yellow" });
      if (!models.length) out.push({ text: rt.hasModel ? `${rt.model.name} is up to date.` : "No model is available to download yet.", color: rt.hasModel ? "green" : "yellow" });
      return out;
    }
    default:
      return [{ text: `Unknown command /${name}. Type /help.`, color: "yellow" }];
  }
}
