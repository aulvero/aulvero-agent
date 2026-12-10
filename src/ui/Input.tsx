// The prompt: a line editor with history, paste, word moves and slash-command suggestions.

import { Box, Text, useInput, usePaste } from "ink";
import { useRef, useState } from "react";

import { BRAND, BRAND_DIM } from "../logo.js";

export interface Command {
  name: string;
  args?: string;
  help: string;
}

interface Props {
  active: boolean;
  history: string[];
  commands: Command[];
  placeholder?: string;
  onSubmit: (text: string) => void;
  /** Ctrl+C on an empty prompt. */
  onExit: () => void;
}

function wordLeft(text: string, pos: number): number {
  let i = pos;
  while (i > 0 && /\s/.test(text[i - 1])) i--;
  while (i > 0 && !/\s/.test(text[i - 1])) i--;
  return i;
}

function wordRight(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && /\s/.test(text[i])) i++;
  while (i < text.length && !/\s/.test(text[i])) i++;
  return i;
}

export function Input(props: Props) {
  const [value, setValue] = useState("");
  const [cursor, setCursor] = useState(0);
  const [exitArmed, setExitArmed] = useState(false);
  const [selected, setSelected] = useState(0);
  const historyIndex = useRef<number | null>(null);
  const draft = useRef("");

  const set = (text: string, pos = text.length) => {
    setValue(text);
    setCursor(Math.max(0, Math.min(pos, text.length)));
    setSelected(0);
  };

  const suggestions =
    value.startsWith("/") && !value.includes(" ")
      ? props.commands.filter((c) => c.name.startsWith(value.slice(1).toLowerCase()))
      : [];

  usePaste(
    (text) => {
      const clean = text.replace(/\r\n?/g, "\n");
      set(value.slice(0, cursor) + clean + value.slice(cursor), cursor + clean.length);
    },
    { isActive: props.active },
  );

  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") {
        if (value) {
          set("");
          return;
        }
        if (exitArmed) props.onExit();
        else {
          setExitArmed(true);
          setTimeout(() => setExitArmed(false), 2000);
        }
        return;
      }
      if (key.ctrl && input === "d") {
        if (!value) props.onExit();
        return;
      }
      setExitArmed(false);

      // Enter can arrive in the same chunk as the last characters typed ("?\r"): still a submit.
      // (Real pastes come through usePaste, with their newlines.)
      if (!key.return && /[\r\n]/.test(input) && !key.ctrl && !key.meta) {
        const typed = input.split(/[\r\n]/)[0];
        const full = (value.slice(0, cursor) + typed + value.slice(cursor)).trim();
        historyIndex.current = null;
        set("");
        if (full) props.onSubmit(full);
        return;
      }

      if (key.return) {
        // a line ending in \ continues on the next line
        if (value.slice(0, cursor).endsWith("\\")) {
          set(value.slice(0, cursor - 1) + "\n" + value.slice(cursor), cursor);
          return;
        }
        if (suggestions.length && !value.slice(1).includes(" ") && suggestions[selected] && suggestions[selected].name !== value.slice(1)) {
          const cmd = suggestions[selected];
          if (cmd.args) {
            set(`/${cmd.name} `);
            return;
          }
          historyIndex.current = null;
          set("");
          props.onSubmit(`/${cmd.name}`);
          return;
        }
        const text = value.trim();
        if (!text) return;
        historyIndex.current = null;
        set("");
        props.onSubmit(text);
        return;
      }
      if (key.tab) {
        if (suggestions[selected]) set(`/${suggestions[selected].name}${suggestions[selected].args ? " " : ""}`);
        return;
      }
      if (key.upArrow) {
        if (suggestions.length > 1) {
          setSelected((s) => (s - 1 + suggestions.length) % suggestions.length);
          return;
        }
        const h = props.history;
        if (!h.length) return;
        if (historyIndex.current === null) {
          draft.current = value;
          historyIndex.current = h.length - 1;
        } else if (historyIndex.current > 0) historyIndex.current--;
        set(h[historyIndex.current]);
        return;
      }
      if (key.downArrow) {
        if (suggestions.length > 1) {
          setSelected((s) => (s + 1) % suggestions.length);
          return;
        }
        if (historyIndex.current === null) return;
        if (historyIndex.current < props.history.length - 1) {
          historyIndex.current++;
          set(props.history[historyIndex.current]);
        } else {
          historyIndex.current = null;
          set(draft.current);
        }
        return;
      }
      if (key.leftArrow) {
        setCursor(key.ctrl || key.meta ? wordLeft(value, cursor) : Math.max(0, cursor - 1));
        return;
      }
      if (key.rightArrow) {
        setCursor(key.ctrl || key.meta ? wordRight(value, cursor) : Math.min(value.length, cursor + 1));
        return;
      }
      if (key.home || (key.ctrl && input === "a")) return setCursor(0);
      if (key.end || (key.ctrl && input === "e")) return setCursor(value.length);
      if (key.ctrl && input === "u") return set(value.slice(cursor), 0);
      if (key.ctrl && input === "k") return set(value.slice(0, cursor), cursor);
      if (key.ctrl && input === "w") {
        const to = wordLeft(value, cursor);
        return set(value.slice(0, to) + value.slice(cursor), to);
      }
      if (key.backspace || key.delete) {
        // terminals send DEL (backspace) for the backspace key; ink reports it as delete on some
        if (cursor === 0) return;
        if (key.meta) {
          const to = wordLeft(value, cursor);
          return set(value.slice(0, to) + value.slice(cursor), to);
        }
        return set(value.slice(0, cursor - 1) + value.slice(cursor), cursor - 1);
      }
      if (key.escape) {
        if (value) set("");
        return;
      }
      if (key.ctrl || key.meta || !input) return;
      const text = input.replace(/\r\n?/g, "\n");
      set(value.slice(0, cursor) + text + value.slice(cursor), cursor + text.length);
    },
    { isActive: props.active },
  );

  // Render the text with a block cursor.
  const before = value.slice(0, cursor);
  const at = value[cursor] ?? " ";
  const after = value.slice(cursor + 1);
  const empty = !value;

  return (
    <Box flexDirection="column">
      <Box borderStyle="round" borderColor={props.active ? BRAND_DIM : "gray"} paddingX={1}>
        <Text color={BRAND}>{"> "}</Text>
        <Box flexShrink={1}>
          {empty ? (
            <Text>
              {props.active ? <Text inverse> </Text> : null}
              <Text dimColor>{props.placeholder ?? ""}</Text>
            </Text>
          ) : (
            <Text>
              {before}
              {props.active ? <Text inverse>{at === "\n" ? " " : at}</Text> : at}
              {at === "\n" ? "\n" : ""}
              {after}
            </Text>
          )}
        </Box>
      </Box>
      {suggestions.length > 0 ? (
        <Box flexDirection="column" paddingX={2}>
          {suggestions.slice(0, 8).map((c, i) => (
            <Text key={c.name} color={i === selected ? BRAND : undefined} dimColor={i !== selected}>
              {`/${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(22)}
              {c.help}
            </Text>
          ))}
        </Box>
      ) : (
        <Box paddingX={2}>
          <Text dimColor>{exitArmed ? "Press Ctrl+C again to exit" : "/ for commands · @ to attach a file · ↑ history · \\⏎ new line"}</Text>
        </Box>
      )}
    </Box>
  );
}
