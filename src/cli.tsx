#!/usr/bin/env node
// aulvero: the command.
//
//   aulvero                       interactive session
//   aulvero "question"            interactive session that starts with a question
//   aulvero -p "question"         print the answer and exit (also --json, or text piped in)
//   aulvero models [list|pull|rm] manage downloaded models
//   aulvero update                install the newest Aulvero
//   aulvero config [get|set]      settings
//   aulvero doctor                check the installation
//   aulvero delete                remove Aulvero from this computer
//   aulvero live                  practise for CAM (the Continuous Autonomous Model)
//   aulvero bench                 answer a file of tasks through the harness (for CAM)
//   aulvero harness               show, check or create a harness folder

import { existsSync, fstatSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { render } from "ink";

import { HOME, loadSettings, paths, saveSettings, setSetting, SETTING_HELP, State, type Settings } from "./config.js";
import { logoAnsi } from "./logo.js";
import { cacheFolder, folderSize, installed, listRemote, newestChat, removeModel, resolveModel } from "./models.js";
import { chooseDtype, Engine } from "./engine.js";
import { Agent } from "./agent.js";
import { readTasks, runBench } from "./bench.js";
import { builtinHarness, camHarness, inspectHarness, loadHarness, writeHarness, type Harness } from "./harness.js";
import { runLive } from "./live.js";
import { printAnswer } from "./print.js";
import { route } from "./router.js";
import { NoModelError, resolveHarness, Runtime } from "./runtime.js";
import { lastSession, type Session } from "./session.js";
import { App } from "./ui/App.js";
import { planDelete, runDelete, tilde } from "./uninstall.js";
import { agentNotice, autoUpdateDisabled, checkAgent, installedGlobally, pendingUpdate, scriptInstall, selfUpdate, versionLabel } from "./updates.js";
import { VERSION } from "./version.js";

const HELP = `Aulvero ${VERSION}: a small AI assistant that runs on your computer and checks its answers.

Usage
  aulvero                        start a conversation
  aulvero "question"             start with a question
  aulvero -p "question"          print the answer and exit
  cat notes.txt | aulvero -p "what are the deadlines?"

Options
  -p, --print           answer and exit (no interactive screen)
      --json            with -p: the answer, its verdict and sources as JSON
  -m, --model <name>    heron, kestrel, a Hugging Face repo id or a folder
  -c, --continue        continue the last conversation in this folder
      --no-web          don't look anything up (answers are marked as not checked)
      --lang <auto|en|fr>
      --dtype <auto|fp32|q8|q4>  model precision (q8: 4x smaller download)
  -v, --version
  -h, --help

Commands
  aulvero models                 models on this computer and on Hugging Face
  aulvero models pull <name>     download a model
  aulvero models rm <name>       delete a downloaded model
  aulvero update                 install the newest Aulvero
  aulvero config                 show settings   (config set <key> <value>)
  aulvero doctor                 check the installation
  aulvero delete                 remove Aulvero from this computer (asks about your files)
  aulvero live [--once]          practise for CAM, the self-improving Aulvero (see aulvero-cam)
  aulvero harness [check|init]   the harness in use: prompts, skills and middleware (see --help)
  aulvero bench                  answer a file of tasks through the harness (used by CAM)

Files: ${HOME}   ·   https://aulvero.github.io`;

interface Args {
  print: boolean;
  json: boolean;
  model?: string;
  continue: boolean;
  web?: boolean;
  lang?: string;
  dtype?: string;
  rest: string[];
}

function fail(message: string): never {
  process.stderr.write(`aulvero: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const a: Args = { print: false, json: false, continue: false, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    const value = () => argv[++i] ?? fail(`${x} needs a value`);
    if (x === "--") {
      a.rest.push(...argv.slice(i + 1));
      break;
    } else if (x === "-p" || x === "--print") a.print = true;
    else if (x === "--json") a.json = a.print = true;
    else if (x === "-m" || x === "--model") a.model = value();
    else if (x.startsWith("--model=")) a.model = x.slice(8);
    else if (x === "-c" || x === "--continue") a.continue = true;
    else if (x === "--no-web" || x === "--offline") a.web = false;
    else if (x === "--web") a.web = true;
    else if (x === "--lang") a.lang = value();
    else if (x === "--dtype") a.dtype = value();
    else if (x === "-v" || x === "--version") {
      process.stdout.write(`${versionLabel()}\n`);
      process.exit(0);
    } else if (x === "-h" || x === "--help") {
      process.stdout.write(`${process.stdout.isTTY ? logoAnsi() + "\n\n" : ""}${HELP}\n`);
      process.exit(0);
    } else if (x.startsWith("-") && x.length > 1) fail(`unknown option ${x} (aulvero --help)`);
    else a.rest.push(x);
  }
  if (a.lang && !/^(auto|en|fr)$/.test(a.lang)) fail("--lang must be auto, en or fr");
  if (a.dtype && !/^(auto|fp32|fp16|q8|q4)$/.test(a.dtype)) fail("--dtype must be auto, fp32, fp16, q8 or q4");
  return a;
}

/** Text piped or redirected in (cat notes.txt | aulvero ...). Other stdins (a terminal, a socket
 *  left open by a parent program) are not waited for. */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  try {
    const st = fstatSync(0);
    if (!st.isFIFO() && !st.isFile()) return "";
  } catch {
    return "";
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function bytes(n: number): string {
  return n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`;
}

/** Progress for commands without the interactive screen. */
function progressLine() {
  let last = 0;
  return (p: { loaded: number; total: number; model: string }) => {
    if (!process.stderr.isTTY || !p.total || Date.now() - last < 100) return;
    last = Date.now();
    const width = 28;
    const full = Math.round(Math.min(1, p.loaded / p.total) * width);
    process.stderr.write(`\r\x1b[2mDownloading ${p.model} ${"█".repeat(full)}${"░".repeat(width - full)} ${bytes(p.loaded)}/${bytes(p.total)}\x1b[0m`);
  };
}

function clearLine() {
  if (process.stderr.isTTY) process.stderr.write("\r\x1b[2K");
}

// ------------------------------------------------------------------ subcommands

async function modelsCommand(args: string[]): Promise<number> {
  const [sub = "list", name] = args;
  const state = new State();
  if (sub === "list" || sub === "ls") {
    const local = Object.values(installed(state));
    console.log("On this computer:");
    if (!local.length) console.log("  (none yet: aulvero models pull heron)");
    for (const m of local) console.log(`  ${m.repo.padEnd(32)} ${m.dtype.padEnd(5)} ${bytes(folderSize(cacheFolder(m.repo)))}`);
    try {
      const remote = await listRemote();
      const newest = newestChat(remote);
      console.log("\nOn Hugging Face (huggingface.co/Aulvero):");
      if (!remote.length) console.log("  (none published yet)");
      for (const m of remote.sort((a, b) => a.repo.localeCompare(b.repo))) {
        const isNewest = [...newest.values()].some((n) => n.repo === m.repo);
        console.log(`  ${m.repo.padEnd(32)}${m.private ? " private" : ""}${isNewest ? " latest" : ""}`);
      }
    } catch {
      console.log("\nHugging Face: offline");
    }
    return 0;
  }
  if (sub === "pull" || sub === "download") {
    if (!name) fail("which model? aulvero models pull heron");
    const rt = new Runtime();
    try {
      await rt.load(name, progressLine());
    } catch (err) {
      clearLine();
      fail((err as Error).message);
    }
    clearLine();
    console.log(`✓ ${rt.model.name} (${rt.dtype}) is ready: ${rt.model.local ? rt.model.id : cacheFolder(rt.model.id)}`);
    await rt.engine.dispose();
    return 0;
  }
  if (sub === "rm" || sub === "remove" || sub === "delete") {
    if (!name) fail("which model? aulvero models rm heron");
    const model = resolveModel(name, state);
    if (model.local) fail("that is a folder of yours: Aulvero only deletes models it downloaded");
    const size = folderSize(cacheFolder(model.id));
    if (removeModel(model.id, state)) console.log(`Deleted ${model.id} (${bytes(size)}).`);
    else console.log(`${model.id} wasn't downloaded.`);
    return 0;
  }
  fail(`unknown: aulvero models ${sub} (list, pull, rm)`);
}

async function updateCommand(): Promise<number> {
  const install = scriptInstall();
  const { target, checked } = await checkAgent(new State(), true);
  if (!checked) fail(install ? "couldn't reach GitHub" : "couldn't reach the npm registry");
  if (!target) {
    console.log(`Aulvero ${versionLabel(install)} is up to date.`);
    return 0;
  }
  console.log(install?.channel === "source" ? `Updating Aulvero from GitHub (${install.ref}@${target.slice(0, 7)})…` : `Updating Aulvero ${VERSION} → ${target}…`);
  const r = selfUpdate(target);
  console.log(r.message);
  return r.ok ? 0 : 1;
}

function configCommand(args: string[]): number {
  const [sub, key, ...value] = args;
  let settings = loadSettings();
  const show = (k: string, v: unknown) => (k.toLowerCase().includes("key") && v ? "••••" : JSON.stringify(v));
  if (!sub || sub === "list") {
    for (const [k, v] of Object.entries(settings)) console.log(`${k.padEnd(14)} ${show(k, v).padEnd(12)} ${SETTING_HELP[k as keyof Settings] ?? ""}`);
    console.log(`\n${paths.settings}`);
    return 0;
  }
  if (sub === "get") {
    if (!key || !(key in settings)) fail(`unknown setting "${key ?? ""}"`);
    console.log(show(key, (settings as any)[key]));
    return 0;
  }
  if (sub === "set") {
    if (!key) fail("aulvero config set <key> <value>");
    try {
      settings = setSetting(settings, key, value.join(" "));
    } catch (err) {
      fail((err as Error).message);
    }
    saveSettings(settings);
    console.log(`${key} = ${show(key, (settings as any)[key])}`);
    return 0;
  }
  fail(`unknown: aulvero config ${sub} (list, get, set)`);
}

async function doctorCommand(): Promise<number> {
  const ok = (s: string) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
  const bad = (s: string) => console.log(`  \x1b[31m✗\x1b[0m ${s}`);
  const warn = (s: string) => console.log(`  \x1b[33m!\x1b[0m ${s}`);
  const install = scriptInstall();
  const from = install?.channel === "release" ? "a GitHub release" : `the source (${install?.ref})`;
  console.log(`Aulvero ${versionLabel(install)}${install ? ` · installed from ${from} in ${install.dir}` : ""}`);
  const major = Number(process.versions.node.split(".")[0]);
  (major >= 22 ? ok : bad)(`Node.js ${process.versions.node}${major >= 22 ? "" : " (needs 22 or newer)"}`);
  ok(`Files in ${HOME}`);
  const settings = loadSettings();
  const state = new State();
  const local = Object.values(installed(state));
  local.length ? ok(`Models: ${local.map((m) => `${m.repo} (${m.dtype})`).join(", ")}`) : warn("No model downloaded yet (it downloads on first start)");
  const check = async (name: string, url: string) => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000), method: "HEAD" });
      r.status < 500 ? ok(`${name} reachable`) : warn(`${name}: HTTP ${r.status}`);
    } catch {
      warn(`${name} unreachable (offline?)`);
    }
  };
  await Promise.all([
    check("huggingface.co", "https://huggingface.co/api/models?author=Aulvero&limit=1"),
    check("Wikipedia", "https://en.wikipedia.org/w/api.php"),
    check("Wikidata", "https://www.wikidata.org/w/api.php"),
    install ? check("GitHub", "https://api.github.com/") : check("npm registry", "https://registry.npmjs.org/aulvero/latest"),
  ]);
  const h = resolveHarness(settings);
  if (h.problem) bad(`Harness ${h.problem} (the built-in one is used)`);
  else ok(`Harness: ${h.dir ? `${h.harness.version} from ${tilde(h.dir)}` : "built-in"}`);
  settings.web ? ok("Lookups on: answers are checked") : warn("Lookups off: answers are not checked (aulvero config set web on)");
  settings.braveApiKey || settings.searxngUrl ? ok("Web search configured") : console.log("  · Web search: Wikipedia and Wikidata (add braveApiKey or searxngUrl for the whole web)");
  const notice = await agentNotice(state, true);
  notice ? warn(`${notice.text} Run: aulvero update`) : ok("Aulvero is up to date");
  return 0;
}

async function liveCommand(args: string[]): Promise<number> {
  let exchange = process.env.CAM_EXCHANGE ?? join(homedir(), ".aulvero-cam", "exchange");
  let once = false;
  let dtype = "auto";
  let mode: "harness" | "bare" | "auto" = "auto";
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if (x === "--exchange") exchange = args[++i] ?? fail("--exchange needs a folder");
    else if (x === "--once") once = true;
    else if (x === "--harness") mode = "harness";
    else if (x === "--bare") mode = "bare";
    else if (x === "--dtype") dtype = args[++i] ?? fail("--dtype needs a value");
    else if (x === "-h" || x === "--help") {
      console.log(`aulvero live [--exchange DIR] [--once] [--harness | --bare] [--dtype auto|fp32|q8|q4]

Answers the practice tasks CAM hands out in its exchange folder (default
~/.aulvero-cam/exchange, or $CAM_EXCHANGE) with the live model, and asks CAM for more
practice where it is weakest. Only CAM's tasks are answered: never your conversations.
--once     stop when no task is waiting
--harness  answer through the whole agent with CAM's live harness (what people get)
--bare     the model alone, greedy (what the weights' gate measures)
           Without either, CAM decides (exchange/harness.json "practise").`);
      return 0;
    } else fail(`unknown option ${x} (aulvero live --help)`);
  }
  const controller = new AbortController();
  let interrupts = 0;
  process.on("SIGINT", () => {
    interrupts += 1;
    if (interrupts > 1) process.exit(130);
    console.log("\nStopping after the current answer… (Ctrl+C again to quit now)");
    controller.abort();
  });
  process.on("SIGTERM", () => controller.abort());
  console.log(`${logoAnsi()}\n  Aulvero live — practising for CAM\n  exchange: ${exchange}\n`);
  const stamp = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return runLive({
    exchange,
    stateDir: join(HOME, "live"),
    once,
    signal: controller.signal,
    log: (line) => console.log(`  ${stamp()}  ${line}`),
    load: async (live) => {
      const model = resolveModel(live.export!);
      const engine = await Engine.load(model, await chooseDtype(model, dtype));
      const pointer = (() => {
        try {
          return JSON.parse(readFileSync(join(exchange, "harness.json"), "utf8"));
        } catch {
          return {};
        }
      })();
      if (mode === "harness" || (mode === "auto" && pointer.practise === "harness")) {
        // The harness is re-read for every task: a harness CAM promotes mid-batch is used at once.
        const settings = { ...loadSettings(), web: false, temperature: 0 };
        const agent = new Agent(engine, settings, process.cwd(), builtinHarness());
        let loadedFrom = "";
        const current = (): Harness => {
          const dir = camHarness(exchange);
          if (dir && dir !== loadedFrom) {
            try {
              agent.setHarness(loadHarness(dir));
              loadedFrom = dir;
            } catch (err) {
              console.error(`  harness ${dir} is not valid: ${(err as Error).message}`);
            }
          }
          return agent.harness;
        };
        console.log(`  answering through the harness (${current().version})`);
        return {
          answer: async (messages, signal) => {
            const h = current();
            settings.maxNewTokens = h.knobs.taskMaxNewTokens;
            agent.update(settings);
            const a = await agent.solve(messages, { signal });
            return { response: a.text, harness: h.version, trace: a.trace ?? { mode: a.plan.mode, verdict: a.verdict } };
          },
          dispose: () => engine.dispose(),
        };
      }
      return {
        // Greedy, no repetition penalty, the same length budget as CAM's gate: the
        // answers CAM scores are the answers the model really gives.
        answer: (messages, signal) =>
          engine.generate(messages, { maxNewTokens: 384, temperature: 0, repetitionPenalty: 1.0, signal }),
        dispose: () => engine.dispose(),
      };
    },
  });
}

async function benchCommand(args: string[]): Promise<number> {
  let model = "";
  let tasksPath = "";
  let out = "";
  let harnessArg = "";
  let dtype = "auto";
  let maxNewTokens = 0;
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    const value = () => args[++i] ?? fail(`${x} needs a value`);
    if (x === "--model" || x === "-m") model = value();
    else if (x === "--tasks") tasksPath = value();
    else if (x === "--out") out = value();
    else if (x === "--harness") harnessArg = value();
    else if (x === "--dtype") dtype = value();
    else if (x === "--max-new-tokens") maxNewTokens = Number(value());
    else if (x === "-h" || x === "--help") {
      console.log(`aulvero bench --model M --tasks tasks.jsonl --out answers.jsonl [--harness DIR|builtin]
               [--dtype auto|fp32|q8|q4] [--max-new-tokens N]

Answers every task through the whole agent: router, harness (prompts, skills, middleware)
and model, offline and greedy. tasks.jsonl rows are {"id", "messages"}; each answer is
appended to answers.jsonl as {"id", "response", "verdict", "trace", "ms"}, so a stopped run
resumes. The answer length is the harness's taskMaxNewTokens unless --max-new-tokens.`);
      return 0;
    } else fail(`unknown option ${x} (aulvero bench --help)`);
  }
  if (!model || !tasksPath || !out) fail("bench needs --model, --tasks and --out (aulvero bench --help)");
  let harness: Harness;
  try {
    harness = !harnessArg || harnessArg === "builtin" ? builtinHarness() : loadHarness(harnessArg);
  } catch (err) {
    fail((err as Error).message);
  }
  const tasks = readTasks(tasksPath);
  const resolved = resolveModel(model);
  const engine = await Engine.load(resolved, await chooseDtype(resolved, dtype));
  const settings: Settings = { ...loadSettings(), web: false, temperature: 0, maxNewTokens: maxNewTokens || harness.knobs.taskMaxNewTokens };
  const agent = new Agent(engine, settings, process.cwd(), harness);
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort());
  process.on("SIGINT", () => controller.abort());
  console.error(`bench: ${tasks.length} tasks, model ${resolved.name}, harness ${harness.version}`);
  try {
    const r = await runBench({
      tasks,
      out,
      signal: controller.signal,
      log: (l) => console.error(`  ${l}`),
      solve: async (messages, signal) => {
        const a = await agent.solve(messages, { signal });
        return { response: a.text, verdict: a.verdict, trace: a.trace ?? { harness: harness.version, mode: a.plan.mode } };
      },
    });
    console.error(`bench: ${r.answered} answered, ${r.skipped} already done, ${r.failed} failed`);
    return controller.signal.aborted ? 130 : 0;
  } finally {
    await engine.dispose();
  }
}

async function harnessCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? "show";
  if (sub === "-h" || sub === "--help" || sub === "help") {
    console.log(`aulvero harness                 the harness in use and where it comes from
aulvero harness check DIR [--json]   validate a harness folder (exit 1 if invalid)
aulvero harness init DIR        write the built-in harness to DIR, to edit or to give to CAM

A harness is what surrounds the model: the system prompt (prompts/), skills loaded only
when a message calls for them (skills/<name>/SKILL.md), knobs and middleware switches
(harness.json). Which one is used: $AULVERO_HARNESS, the harness setting, ~/.aulvero/harness,
then the one CAM made live, else the built-in one.`);
    return 0;
  }
  if (sub === "check") {
    const dir = args[1] ?? fail("harness check needs a folder");
    const { check } = inspectHarness(dir);
    if (args.includes("--json")) console.log(JSON.stringify(check));
    else {
      for (const e of check.errors) console.log(`  \x1b[31m✗\x1b[0m ${e}`);
      for (const w of check.warnings) console.log(`  \x1b[33m!\x1b[0m ${w}`);
      if (check.ok) console.log(`  \x1b[32m✓\x1b[0m valid · ~${check.alwaysOnTokens} always-on tokens · skills: ${check.skills.join(", ") || "none"}`);
    }
    return check.ok ? 0 : 1;
  }
  if (sub === "init") {
    const dir = args[1] ?? fail("harness init needs a folder");
    if (existsSync(join(dir, "harness.json"))) fail(`${dir} already has a harness`);
    writeHarness(dir);
    console.log(`Wrote the built-in harness to ${dir}`);
    return 0;
  }
  if (sub === "show") {
    const h = resolveHarness(loadSettings());
    if (h.problem) console.log(`Configured harness is invalid, using the built-in one: ${h.problem}`);
    const hv = h.harness;
    console.log(`Harness ${hv.version}${h.dir ? ` from ${h.dir}` : " (built-in)"}`);
    console.log(`  middleware: ${Object.entries(hv.middleware).filter(([, on]) => on).map(([k]) => k).join(", ") || "none"}`);
    console.log(`  skills: ${hv.skills.map((sk) => `${sk.name}${sk.examples.length ? ` (${sk.examples.length} examples)` : ""}`).join(", ") || "none"}`);
    console.log(`  knobs: ${Object.entries(hv.knobs).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    return 0;
  }
  fail(`unknown harness command ${sub} (aulvero harness --help)`);
}

async function deleteCommand(args: string[]): Promise<number> {
  let withData: boolean | null = null;
  for (const x of args) {
    if (x === "--all" || x === "--purge") withData = true;
    else if (x === "--keep-data") withData = false;
    else if (x === "-h" || x === "--help") {
      console.log(`aulvero delete [--all | --keep-data]

Removes Aulvero from this computer: the program (installed with install.sh or npm) and the
aulvero command. Then asks whether to delete your settings, conversations and downloaded
models in ${tilde(HOME)} too.
  --all         delete them too, without asking
  --keep-data   keep them, without asking`);
      return 0;
    } else fail(`unknown option ${x} (aulvero delete --help)`);
  }
  const install = scriptInstall();
  const plan = planDelete({ install, npmGlobal: !install && installedGlobally(), dataDir: HOME });
  if (plan.how === "none") {
    console.log("This Aulvero wasn't installed with install.sh or npm (a copy of the source code?): there is no program to remove.");
  }
  if (withData === null) {
    if (plan.data && process.stdin.isTTY && process.stdout.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(
        `Also delete your settings, conversations and downloaded models in ${tilde(plan.data)} (${bytes(folderSize(plan.data))})? [y/N] `,
      );
      rl.close();
      withData = /^y(es)?$/i.test(answer.trim());
    } else withData = false;
  }
  const result = runDelete(plan, install, withData);
  for (const p of result.removed) console.log(`  removed ${tilde(p)}`);
  if (!result.ok) {
    process.stderr.write(`aulvero: ${result.message}\n`);
    return 1;
  }
  if (plan.how !== "none") console.log("\x1b[32m✓\x1b[0m Aulvero is deleted.");
  if (plan.data && !withData) console.log(`  Your settings, conversations and models are still in ${tilde(plan.data)} (to delete them: rm -rf ${tilde(plan.data)}).`);
  return 0;
}

// ------------------------------------------------------------------ main

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  if (sub === "models") return modelsCommand(argv.slice(1));
  if (sub === "update" || sub === "upgrade") return updateCommand();
  if (sub === "config") return configCommand(argv.slice(1));
  if (sub === "doctor") return doctorCommand();
  if (sub === "live") return liveCommand(argv.slice(1));
  if (sub === "bench") return benchCommand(argv.slice(1));
  if (sub === "harness") return harnessCommand(argv.slice(1));
  if (sub === "delete" || sub === "uninstall") return deleteCommand(argv.slice(1));

  const args = parseArgs(argv);
  const question = args.rest.join(" ").trim();
  const stdin = await readStdin();
  const runtime = new Runtime({ web: args.web, language: args.lang, dtype: args.dtype });
  const modelSpec = args.model ?? process.env.AULVERO_MODEL ?? runtime.settings.model;

  // One-shot: -p, --json, piped input, or no terminal to draw on.
  if (args.print || stdin || !process.stdout.isTTY || !process.stdin.isTTY) {
    if (!question && !stdin) fail('nothing to answer: aulvero -p "your question"');
    try {
      await runtime.load(modelSpec, progressLine());
    } catch (err) {
      clearLine();
      // Maths and the date need no model: answer those anyway.
      const plan = route(question || stdin.trim(), { web: false, language: runtime.settings.language });
      if (!(err instanceof NoModelError && plan.mode === "direct" && !stdin)) fail((err as Error).message);
    }
    clearLine();
    const prompt = question || (stdin.length < 600 ? stdin.trim() : "Summarise this text.");
    const code = await printAnswer(runtime, prompt, { json: args.json, stdin: question ? stdin : stdin.length >= 600 ? stdin : undefined });
    await runtime.engine?.dispose();
    return code;
  }

  let resume: Session | null = null;
  if (args.continue) {
    resume = lastSession(process.cwd());
    if (!resume) process.stderr.write("No earlier conversation in this folder: starting a new one.\n");
  }

  let ended: Session | null = null;
  const app = render(
    <App runtime={runtime} modelSpec={modelSpec} initialPrompt={question || undefined} resume={resume} onExit={(s) => (ended = s)} />,
    { exitOnCtrlC: false },
  );
  await app.waitUntilExit();
  await runtime.engine?.dispose();
  if (ended && (ended as Session).turns.length) {
    process.stdout.write(`\x1b[2mResume this conversation with: aulvero --continue\x1b[0m\n`);
  }

  // Update when the session ends, like Claude Code.
  const state = new State();
  const target = pendingUpdate(state);
  if (target && runtime.settings.autoUpdate && !autoUpdateDisabled()) {
    process.stdout.write(`Updating Aulvero…\n`);
    const r = selfUpdate(target);
    process.stdout.write(`${r.message}\n`);
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`aulvero: ${(err as Error)?.stack ?? err}\n`);
    process.exit(1);
  },
);
