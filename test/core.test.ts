import { describe, it } from "node:test";

import { expect } from "./expect.js";

import { buildContext, extractiveAnswer, numbersIn, verify } from "../src/grounding.js";
import { compareVersions, parseName, repoFor, resolveModel } from "../src/models.js";
import { route } from "../src/router.js";
import { detectLanguage, keywords, mainName } from "../src/text.js";
import { evaluate, formatNumber, run as calc } from "../src/tools/calculator.js";
import type { Source } from "../src/tools/types.js";
import { cleanup } from "../src/tools/wikipedia.js";
import { newer } from "../src/updates.js";

const count = (s: string) => Math.ceil(s.length / 4);
const opts = { web: true, language: "auto" };

const eiffel: Source = {
  title: "Eiffel Tower",
  kind: "wikipedia",
  url: "https://en.wikipedia.org/wiki/Eiffel_Tower",
  text:
    "The Eiffel Tower is a wrought-iron lattice tower on the Champ de Mars in Paris, France. It is named after the engineer Gustave Eiffel, whose company designed and built the tower from 1887 to 1889. " +
    "The tower is 330 metres (1,083 ft) tall, about the same height as an 81-storey building.\n\nLater history. In 1944 the lifts were disabled.",
};
const eiffelFacts: Source = {
  title: "Eiffel Tower",
  kind: "wikidata",
  text: "Eiffel Tower (tower in Paris)\nHeight: 330 m\nInception: 28 January 1887\nArchitect: Stephen Sauvestre",
};

describe("router", () => {
  it("answers arithmetic exactly", () => {
    const p = route("what is 17 * 23?", opts);
    expect(p.mode).toBe("direct");
    expect(calc(p.calculations[0]).facts[0]).toContain("391");
  });
  it("answers the time from the clock", () => {
    expect(route("what time is it?", opts).clock).toBe(true);
    expect(route("quelle heure est-il ?", opts).clock).toBe(true);
  });
  it("looks up factual questions, in both languages", () => {
    expect(route("When was the Eiffel Tower built?", opts).mode).toBe("grounded");
    const fr = route("Quelle est la population de Lyon ?", opts);
    expect(fr.mode).toBe("grounded");
    expect(fr.lang).toBe("fr");
  });
  it("lets the model talk and write alone", () => {
    expect(route("Hello! Who are you?", opts).mode).toBe("chat");
    expect(route("Write a haiku about autumn", opts).mode).toBe("chat");
  });
  it("marks facts as unverifiable when lookups are off", () => {
    const p = route("Who discovered penicillin?", { ...opts, web: false });
    expect(p.mode).toBe("chat");
    expect(p.unverifiable).toBe(true);
  });
  it("resolves pronouns in follow-ups", () => {
    const p = route("When did he die?", {
      ...opts,
      previous: { query: "Who discovered penicillin?", grounded: true, lang: "en", subject: "Alexander Fleming" },
    });
    expect(p.query).toBe("When did Alexander Fleming die?");
    expect(p.followUp).toBe(true);
  });
  it("reads files and links", () => {
    expect(route("@notes.md what are the deadlines?", opts).files).toEqual(["notes.md"]);
    expect(route("summarise https://example.com/a", opts).urls).toEqual(["https://example.com/a"]);
  });
});

describe("text", () => {
  it("finds the main name", () => {
    expect(mainName("When was the Eiffel Tower built?")).toBe("Eiffel Tower");
    expect(mainName("Quelle est la population de Lyon ?")).toBe("Lyon");
    expect(mainName("why is the sky blue?")).toBe("");
  });
  it("keeps names out of language detection", () => {
    expect(detectLanguage("Who wrote Les Misérables?")).toBe("en");
    expect(detectLanguage("Qui a écrit Les Misérables ?")).toBe("fr");
  });
  it("keeps the content words for search", () => {
    expect(keywords("When was the Eiffel Tower built?")).toBe("Eiffel Tower built");
  });
  it("removes pronunciation leftovers", () => {
    expect(cleanup("Paris (French pronunciation: [paʁi] ) is the capital.")).toBe("Paris is the capital.");
  });
});

describe("calculator", () => {
  it("is exact and safe", () => {
    expect(evaluate("2^10")).toBe(1024);
    expect(evaluate("(1+2)*3")).toBe(9);
    expect(formatNumber(0.1 + 0.2)).toBe("0.3");
    expect(() => evaluate("process.exit()")).toThrow();
  });
  it("reads percentages and French decimals", () => {
    expect(calc(route("17% of 2,340", opts).calculations[0]).facts[0]).toContain("397.8");
    expect(evaluate("3,5 * 2")).toBe(7);
  });
});

describe("checking answers", () => {
  const sources = [eiffelFacts, eiffel];
  it("accepts an answer the sources support", () => {
    const v = verify("The Eiffel Tower was built from 1887 to 1889 and is 330 metres tall [1].", sources, "When was the Eiffel Tower built?");
    expect(v.unsupported).toEqual([]);
    expect(v.kept).toContain("330");
  });
  it("rejects a wrong number", () => {
    const v = verify("The Eiffel Tower is 324 metres tall.", sources, "How tall is the Eiffel Tower?");
    expect(v.unsupported).toContain("324");
  });
  it("rejects a name the sources don't have", () => {
    const v = verify("The Eiffel Tower was designed by Le Corbusier.", sources, "Who designed the Eiffel Tower?");
    expect(v.unsupported.join(" ")).toMatch(/Corbusier/);
  });
  it("rejects a true number in the wrong place", () => {
    // 1944 is in the article, but not about the height
    const v = verify("The Eiffel Tower is 1944 metres tall.", sources, "How tall is the Eiffel Tower?");
    expect(v.unsupported).toContain("1944");
  });
  it("drops invented details without facts", () => {
    const v = verify("It was painted bright green by sailors for good luck.", sources, "What colour is the Eiffel Tower?");
    expect(v.kept).toBe("");
  });
  it("reads numbers written in different ways", () => {
    expect([...numbersIn("519 127 habitants")]).toEqual(["519127"]);
    expect([...numbersIn("1,083 ft")]).toEqual(["1083"]);
  });
});

describe("quoting the sources", () => {
  it("quotes the sentence that answers", () => {
    const ctx = buildContext("How tall is the Eiffel Tower?", [eiffelFacts, eiffel], 800, count);
    const q = extractiveAnswer("How tall is the Eiffel Tower?", ctx);
    expect(q.text).toMatch(/330/);
    expect(q.typed).toBe(true);
  });
  it("knows when nothing answers", () => {
    const ctx = buildContext("What did Napoleon eat for breakfast?", [eiffel], 800, count);
    const q = extractiveAnswer("What did Napoleon eat for breakfast?", ctx);
    expect(q.coverage).toBeLessThan(0.5);
  });
});

describe("models and versions", () => {
  it("names models like the releases", () => {
    expect(repoFor("heron", "1")).toBe("Aulvero/Heron-1-500M");
    expect(repoFor("kestrel", "2", true)).toBe("Aulvero/Kestrel-2-250M-Base");
    expect(parseName("Aulvero/Heron-1.5-500M")).toMatchObject({ family: "heron", version: "1.5", base: false });
  });
  it("resolves families and repos", () => {
    expect(resolveModel("Aulvero/Kestrel-1-250M").family).toBe("kestrel");
    expect(() => resolveModel("gpt5")).toThrow(/Unknown model/);
  });
  it("compares versions", () => {
    expect(compareVersions("1.10", "1.9")).toBeGreaterThan(0);
    expect(newer("0.2.0", "0.1.9")).toBe(true);
    expect(newer("0.2.0-beta.1", "0.2.0")).toBe(false);
    expect(newer("0.1.0", "0.1.0")).toBe(false);
  });
});

describe("spoken arithmetic", () => {
  const plan = (q: string) => route(q, { web: true, language: "auto" } as any);
  it("turns words into exact calculations", () => {
    for (const [q, expr] of [
      ["What is 12 times 12?", "12 * 12"],
      ["combien font 12 fois 12 ?", "12 * 12"],
      ["100 divided by 8", "100 / 8"],
      ["2 to the power of 10", "2 ^ 10"],
      ["square root of 144", "sqrt(144)"],
      ["what is 9 squared?", "9^2"],
      ["What is 20 percent of 50?", "20% * 50"],
    ]) {
      const p = plan(q);
      expect(p.mode).toBe("direct");
      expect(p.calculations).toEqual([expr]);
    }
  });
  it("leaves ordinary sentences alone", () => {
    for (const q of ["Who won the 2018 World Cup?", "Napoleon and 2 friends", "Is 7 times a week too much running?"]) {
      expect(plan(q).calculations).toEqual([]);
    }
  });
});

describe("no model available", () => {
  it("says plainly that no model is available yet, and what to do", async () => {
    const { explainLoadError } = await import("../src/runtime.js");
    const msg = explainLoadError(resolveModel("heron"), new Error("answered 404"));
    expect(msg).toMatch(/^No model available yet: Heron-1-500M isn't on Hugging Face/);
    expect(msg).toMatch(/\/model </);
  });
});
