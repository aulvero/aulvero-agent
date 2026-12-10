// The interactive screen. Finished items go to <Static> (printed once, scroll like a normal
// terminal); the turn in progress, the spinner and the prompt are redrawn below them.

import { Box, Static, Text, useApp, useInput } from "ink";
import { useCallback, useEffect, useRef, useState } from "react";

import type { Answer } from "../agent.js";
import { COMMANDS, runCommand } from "../commands.js";
import { NeedsModelError } from "../agent.js";
import { NoModelError, type Runtime } from "../runtime.js";
import { appendHistory, loadHistory, newSession, saveSession, type Session } from "../session.js";
import { sourceLabel } from "../tools/types.js";
import { agentNotice, modelNotices } from "../updates.js";
import { AnswerView, Banner, Notice, ProgressBar, Spinner, StreamingText, Tips, ToolLine, UserLine } from "./components.js";
import { Input } from "./Input.js";

type Item =
  | { kind: "banner"; id: number }
  | { kind: "user"; id: number; text: string }
  | { kind: "tool"; id: number; call: string; summary: string; ok: boolean }
  | { kind: "answer"; id: number; answer: Answer }
  | { kind: "notice"; id: number; text: string; color?: string };

type NewItem = Item extends infer T ? (T extends Item ? Omit<T, "id"> : never) : never;

interface ActiveTool {
  id: number;
  call: string;
}

interface Props {
  runtime: Runtime;
  modelSpec: string;
  initialPrompt?: string;
  resume?: Session | null;
  /** Called when the app exits (for the self-update). */
  onExit: (session: Session) => void;
}

let nextId = 0;

export function App(props: Props) {
  const { exit } = useApp();
  const rt = props.runtime;
  const [items, setItems] = useState<Item[]>([]);
  const [screen, setScreen] = useState(0); // bumps on /clear
  const [ready, setReady] = useState(false);
  const [progress, setProgress] = useState<{ model: string; loaded: number; total: number } | null>(null);
  const [busy, setBusy] = useState<{ label: string; started: number } | null>(null);
  const [tools, setTools] = useState<ActiveTool[]>([]);
  const [streamed, setStreamed] = useState("");
  const [permission, setPermission] = useState<{ question: string; resolve: (ok: boolean) => void } | null>(null);
  const [history, setHistory] = useState<string[]>(() => loadHistory());
  const abort = useRef<AbortController | null>(null);
  const lastAnswer = useRef<Answer | null>(null);
  const session = useRef<Session>(props.resume ?? newSession(process.cwd(), props.modelSpec));

  const add = useCallback((...news: NewItem[]) => {
    setItems((prev) => [...prev, ...news.map((n) => ({ ...n, id: ++nextId }) as Item)]);
  }, []);

  const quit = useCallback(() => {
    abort.current?.abort();
    saveSession(session.current);
    props.onExit(session.current);
    exit();
  }, [exit, props]);

  const loadModel = useCallback(
    async (spec: string) => {
      setProgress({ model: spec, loaded: 0, total: 0 });
      try {
        await rt.load(spec, (p) => setProgress({ model: p.model, loaded: p.loaded, total: p.total }));
      } finally {
        setProgress(null);
      }
    },
    [rt],
  );

  // Start: load the model, show the banner, check for updates in the background.
  useEffect(() => {
    (async () => {
      // Without a model Aulvero still opens: it says so, and the commands keep working.
      let problem: Error | null = null;
      try {
        await loadModel(props.modelSpec);
      } catch (err) {
        problem = err as Error;
      }
      add({ kind: "banner" });
      if (problem) {
        add({ kind: "notice", text: `${problem instanceof NoModelError ? "!" : "✗"} ${problem.message}`, color: problem instanceof NoModelError ? "yellow" : "red" });
      }
      if (props.resume?.turns.length) {
        rt.agent.restore(props.resume.turns);
        add({ kind: "notice", text: `Continuing your conversation (${props.resume.turns.length} messages).`, color: "gray" });
        const last = props.resume.turns[props.resume.turns.length - 1];
        add({ kind: "user", text: last.user }, { kind: "notice", text: last.assistant, color: "gray" });
      }
      setReady(true);
      const model = rt.hasModel ? rt.model : rt.wanted;
      if (rt.settings.checkUpdates && model) {
        Promise.all([agentNotice(rt.state), modelNotices(model, rt.state)])
          .then(([agent, models]) => {
            if (agent) {
              add({
                kind: "notice",
                text: `✦ ${agent.text} ${rt.settings.autoUpdate ? "It will install when you quit." : `Run ${agent.action}.`}`,
                color: "yellow",
              });
            }
            for (const n of models) add({ kind: "notice", text: `✦ ${n.text} Type ${n.action}`, color: "yellow" });
          })
          .catch(() => undefined);
      }
      if (props.initialPrompt) submit(props.initialPrompt);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Esc or Ctrl+C interrupts a running answer; y/n answers a permission question.
  useInput(
    (input, key) => {
      if (permission) {
        if (/^[yYoO]$/.test(input) || key.return) {
          permission.resolve(true);
          setPermission(null);
        } else if (/^[nN]$/.test(input) || key.escape) {
          permission.resolve(false);
          setPermission(null);
        }
        return;
      }
      if (key.escape || (key.ctrl && input === "c")) abort.current?.abort();
    },
    { isActive: Boolean(busy) },
  );

  const lastSources = () => {
    const a = lastAnswer.current;
    if (!a?.sources.length) return "";
    return a.sources
      .map((s) => `[${s.number ?? "·"}] ${s.title} · ${sourceLabel(s)}${s.url ? `\n    ${s.url}` : ""}\n    ${s.text.slice(0, 300).replace(/\s+/g, " ")}…`)
      .join("\n");
  };

  async function submit(text: string) {
    setHistory((h) => [...h.filter((x) => x !== text), text]);
    appendHistory(text);

    if (text.startsWith("/")) {
      add({ kind: "user", text });
      setBusy({ label: "Working", started: Date.now() });
      try {
        const out = await runCommand(text, {
          runtime: rt,
          switchModel: loadModel,
          clear: () => {
            process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
            session.current = newSession(process.cwd(), rt.settings.model);
            setItems([]);
            setScreen((s) => s + 1);
            add({ kind: "banner" });
          },
          exit: quit,
          lastSources,
        });
        for (const o of out) add({ kind: "notice", text: o.text, color: o.color });
      } catch (err) {
        add({ kind: "notice", text: `✗ ${(err as Error).message}`, color: "red" });
      } finally {
        setBusy(null);
      }
      return;
    }

    add({ kind: "user", text });
    const controller = new AbortController();
    abort.current = controller;
    setBusy({ label: "Thinking", started: Date.now() });
    setStreamed("");
    try {
      const answer = await rt.agent.respond(text, {
        signal: controller.signal,
        ask: (question) =>
          new Promise<boolean>((resolve) => {
            setPermission({ question, resolve });
          }),
        onEvent: (e) => {
          if (e.type === "tool-start") {
            setTools((t) => [...t, { id: e.id, call: e.call }]);
            setBusy((b) => (b ? { ...b, label: "Looking it up" } : b));
          } else if (e.type === "tool-end") {
            setTools((t) => t.filter((x) => x.id !== e.id));
            add({ kind: "tool", call: e.result.call, summary: e.result.summary, ok: e.result.ok });
          } else if (e.type === "status") {
            const labels: Record<string, string> = {
              thinking: "Thinking",
              writing: "Writing the answer",
              rechecking: "Rewriting closer to the sources",
              checking: "Checking against the sources",
            };
            setBusy((b) => (b ? { ...b, label: labels[e.text] ?? e.text } : b));
          } else if (e.type === "text") {
            setStreamed((s) => s + e.text);
          }
        },
      });
      lastAnswer.current = answer;
      session.current.turns.push({ user: text, assistant: answer.text });
      saveSession(session.current);
      add({ kind: "answer", answer });
    } catch (err) {
      const e = err as Error;
      if (e instanceof NeedsModelError) {
        add({ kind: "notice", text: e.message, color: "yellow" });
      } else if (controller.signal.aborted || e.name === "AbortError") {
        add({ kind: "notice", text: "⎿  Interrupted", color: "gray" });
      } else {
        add({ kind: "notice", text: `✗ ${e.message}`, color: "red" });
      }
    } finally {
      abort.current = null;
      setTools([]);
      setStreamed("");
      setBusy(null);
    }
  }

  return (
    <Box flexDirection="column">
      <Static key={screen} items={items}>
        {(item) => {
          switch (item.kind) {
            case "banner":
              return (
                <Box key={item.id} flexDirection="column">
                  <Banner model={rt.hasModel ? rt.model.name : ""} dtype={rt.dtype} web={rt.settings.web} cwd={process.cwd()} />
                  <Tips />
                </Box>
              );
            case "user":
              return <UserLine key={item.id} text={item.text} />;
            case "tool":
              return <ToolLine key={item.id} call={item.call} summary={item.summary} ok={item.ok} />;
            case "answer":
              return <AnswerView key={item.id} answer={item.answer} />;
            case "notice":
              return <Notice key={item.id} text={item.text} color={item.color} />;
          }
        }}
      </Static>

      {progress && (
        <Box marginY={1} flexDirection="column">
          <ProgressBar label={progress.total ? `Downloading ${progress.model}` : `Loading ${progress.model}`} loaded={progress.loaded} total={progress.total} />
          {progress.total > 0 && <Text dimColor>Only the first time: after this, the model is on your computer and works offline.</Text>}
        </Box>
      )}

      {tools.map((t) => (
        <ToolLine key={t.id} call={t.call} running />
      ))}
      {streamed && <StreamingText text={streamed} />}

      {permission && (
        <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" marginTop={1}>
          <Text>{permission.question}</Text>
          <Text dimColor>y = yes · n = no</Text>
        </Box>
      )}

      {busy && !permission && (
        <Box marginTop={1}>
          <Spinner label={busy.label} started={busy.started} />
        </Box>
      )}

      {ready && (
        <Box marginTop={1}>
          <Input
            active={!busy}
            history={history}
            commands={COMMANDS}
            placeholder={
              !rt.hasModel
                ? "No model yet: /models to see what's available, /model <name> to load one"
                : items.length <= 2
                  ? 'Try "Who discovered penicillin?" or "Quelle est la hauteur du mont Blanc ?"'
                  : ""
            }
            onSubmit={(t) => void submit(t)}
            onExit={quit}
          />
        </Box>
      )}
    </Box>
  );
}
