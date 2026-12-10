import { Box, Text } from "ink";
import { useEffect, useState } from "react";

import type { Answer } from "../agent.js";
import { BRAND, BRAND_DIM, LOGO, logoColor } from "../logo.js";
import { sourceLabel, type Source } from "../tools/types.js";
import { VERSION } from "../version.js";

export function Banner(props: { model: string; dtype: string; web: boolean; cwd: string }) {
  const home = process.env.HOME ?? "";
  const cwd = home && props.cwd.startsWith(home) ? "~" + props.cwd.slice(home.length) : props.cwd;
  return (
    <Box flexDirection="row" borderStyle="round" borderColor={BRAND_DIM} paddingX={1} marginBottom={1} gap={2}>
      <Box flexDirection="column">
        {LOGO.map((line, i) => (
          <Text key={i} color={logoColor(i)}>
            {line}
          </Text>
        ))}
      </Box>
      <Box flexDirection="column" justifyContent="center">
        <Text>
          <Text bold color={BRAND}>
            Aulvero
          </Text>
          <Text dimColor> v{VERSION}</Text>
        </Text>
        <Text dimColor>A small assistant that runs on your computer</Text>
        <Text dimColor>and checks its answers against sources.</Text>
        <Text> </Text>
        <Text>
          <Text dimColor>model </Text>
          {props.model ? (
            <>
              {props.model}
              <Text dimColor> · {props.dtype} · on this computer</Text>
            </>
          ) : (
            <Text color="yellow">none available yet</Text>
          )}
        </Text>
        <Text>
          <Text dimColor>sources </Text>
          {props.web ? "Wikipedia, Wikidata" : <Text color="yellow">off (answers are not checked)</Text>}
        </Text>
        <Text dimColor>{cwd}</Text>
      </Box>
    </Box>
  );
}

export function Tips() {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text dimColor>Ask anything. Facts are looked up and checked; when they can't be, Aulvero says so.</Text>
      <Text dimColor>
        <Text color={BRAND}>@file</Text> to read a file · paste a link to read a page · <Text color={BRAND}>/help</Text> for commands
      </Text>
    </Box>
  );
}

const FRAMES = ["✶", "✸", "✹", "✺", "✹", "✸"];

export function Spinner(props: { label: string; started: number }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setFrame((f) => (f + 1) % FRAMES.length), 120);
    return () => clearInterval(t);
  }, []);
  const seconds = Math.floor((Date.now() - props.started) / 1000);
  return (
    <Text>
      <Text color={BRAND}>{FRAMES[frame]} </Text>
      <Text color={BRAND}>{props.label}…</Text>
      <Text dimColor>
        {" "}
        ({seconds}s · esc to interrupt)
      </Text>
    </Text>
  );
}

export function ProgressBar(props: { label: string; loaded: number; total: number; width?: number }) {
  const width = props.width ?? 30;
  const ratio = props.total > 0 ? Math.min(1, props.loaded / props.total) : 0;
  const full = Math.round(ratio * width);
  const mb = (n: number) => (n / 1e6).toFixed(0);
  return (
    <Text>
      <Text color={BRAND}>{props.label} </Text>
      <Text color={BRAND}>{"█".repeat(full)}</Text>
      <Text dimColor>{"░".repeat(width - full)}</Text>
      <Text dimColor>
        {" "}
        {props.total > 0 ? `${mb(props.loaded)}/${mb(props.total)} MB` : "starting"}
      </Text>
    </Text>
  );
}

export function UserLine(props: { text: string }) {
  return (
    <Box marginTop={1}>
      <Text dimColor>{"> "}</Text>
      <Text>{props.text}</Text>
    </Box>
  );
}

export function ToolLine(props: { call: string; summary?: string; ok?: boolean; running?: boolean }) {
  const dot = props.running ? <Text dimColor>⏺ </Text> : <Text color={props.ok === false ? "red" : "green"}>⏺ </Text>;
  const m = /^(\w+(?:\.\w+)?)\((.*)\)$/s.exec(props.call);
  return (
    <Box flexDirection="column">
      <Text>
        {dot}
        {m ? (
          <>
            <Text bold>{m[1]}</Text>
            <Text dimColor>({m[2]})</Text>
          </>
        ) : (
          <Text bold>{props.call}</Text>
        )}
      </Text>
      {props.summary !== undefined && (
        <Text dimColor>
          {"  ⎿  "}
          {props.summary}
        </Text>
      )}
    </Box>
  );
}

/** Text with [n] citations highlighted and **bold** spans. */
export function RichText(props: { text: string; color?: string }) {
  const parts = props.text.split(/(\[\d+(?:\s*,\s*\d+)*\]|\*\*[^*]+\*\*)/g);
  return (
    <Text color={props.color}>
      {parts.map((p, i) =>
        /^\[\d/.test(p) ? (
          <Text key={i} color={BRAND}>
            {p}
          </Text>
        ) : /^\*\*/.test(p) ? (
          <Text key={i} bold>
            {p.slice(2, -2)}
          </Text>
        ) : (
          <Text key={i}>{p}</Text>
        ),
      )}
    </Text>
  );
}

function sourceCount(n: number): string {
  return `${n} source${n === 1 ? "" : "s"}`;
}

export function Badge(props: { answer: Answer }) {
  const a = props.answer;
  const n = a.sources.length;
  switch (a.verdict) {
    case "verified":
      return <Text color="green">✓ Checked against {sourceCount(n)}</Text>;
    case "quoted":
      return (
        <Text color="yellow">
          ❝ Quoted word for word from the sources{a.unsupported.length ? " (the model's own answer didn't match them)" : ""}
        </Text>
      );
    case "exact":
      return <Text color="green">✓ Exact</Text>;
    case "unverified":
      return <Text color="yellow">⚠ Not checked: lookups are off (/web on). This may contain mistakes.</Text>;
    case "abstained":
      return n ? <Text dimColor>Looked in {sourceCount(n)}.</Text> : null;
    default:
      return null;
  }
}

export function SourceList(props: { sources: Source[]; max?: number }) {
  const shown = dedupe(props.sources).slice(0, props.max ?? 5);
  if (!shown.length) return null;
  return (
    <Box flexDirection="column">
      {shown.map((s) => (
        <Text key={`${s.number}-${s.title}-${s.kind}`} dimColor>
          {"  "}
          <Text color={BRAND_DIM}>[{s.number ?? "·"}]</Text> {s.title} <Text dimColor>· {sourceLabel(s)}</Text>
          {s.url ? <Text dimColor> {s.url}</Text> : null}
        </Text>
      ))}
    </Box>
  );
}

function dedupe(sources: Source[]): Source[] {
  const seen = new Set<string>();
  return sources.filter((s) => {
    const key = `${s.title}|${s.kind}|${s.url ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function AnswerView(props: { answer: Answer }) {
  const a = props.answer;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Text color={BRAND}>⏺ </Text>
        <Box flexShrink={1}>
          <RichText text={a.text} />
        </Box>
      </Box>
      <Box flexDirection="column" marginLeft={2}>
        <Badge answer={a} />
        {(a.verdict === "verified" || a.verdict === "quoted") && <SourceList sources={a.sources} />}
      </Box>
    </Box>
  );
}

export function StreamingText(props: { text: string }) {
  return (
    <Box marginTop={1}>
      <Text color={BRAND}>⏺ </Text>
      <Box flexShrink={1}>
        <RichText text={props.text} />
      </Box>
    </Box>
  );
}

export function Notice(props: { text: string; color?: string }) {
  return (
    <Box marginTop={1}>
      <Text color={props.color ?? BRAND}>{props.text}</Text>
    </Box>
  );
}
