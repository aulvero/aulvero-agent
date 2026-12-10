// Text helpers shared by the router, the tools and the fact checker (English and French).

const WORD_RE = /[\p{L}\p{N}_'’-]+/gu;

const STOP_EN = `a about above after again against all am an and any are as at be because been before being below
between both but by can could did do does doing down during each few for from further had has have having he her
here hers herself him himself his how i if in into is it its itself just me more most my myself no nor not now of
off on once only or other our ours ourselves out over own same she should so some such than that the their theirs
them themselves then there these they this those through to too under until up very was we were what when where
which while who whom why will with would you your yours yourself yourselves tell explain describe give show please
know want find something anything whats what's who's many much does did is are was were long me`.split(/\s+/);

const STOP_FR = `a à au aux avec ce ces c' cette d' dans de des du elle elles en est et être eu il ils je j' la le les
leur leurs l' lui ma mais me même mes moi mon n' ne nos notre nous on ou où par pas pour qu' que qui sa se ses son
sont sur ta te tes toi ton tu un une vos votre vous y quel quelle quels quelles quoi comment combien pourquoi quand
est-ce qu'est-ce était été fait faire peux peut veux dis-moi explique moi parle s'il plaît svp`.split(/\s+/);

export const STOPWORDS = new Set([...STOP_EN, ...STOP_FR].map(fold));

const FR_HINTS = new Set(`le la les des du de un une est et que qui pour dans pas avec sur ce cette il elle je tu nous
vous ils au aux quel quelle quels quelles comment combien pourquoi quand où qu'est-ce bonjour merci salut oui non été
était sont fait très plus moins aussi mais donc car être avoir explique dis-moi écris traduis résume`.split(/\s+/));
const EN_HINTS = new Set(`the a an is are was were and that which who what when where why how for with on in of to it
this these those be been have has had do does did hello hi thanks yes no very more less also but so can could would
should explain tell write translate summarize`.split(/\s+/));

/** Lowercase, strip accents and normalise quotes. */
export function fold(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[’‘]/g, "'")
    .replace(/[“”«»]/g, '"')
    .toLowerCase();
}

export function words(text: string): string[] {
  return text.match(WORD_RE) ?? [];
}

/** Content words (folded, no stop words). */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (let w of words(fold(text))) {
    w = w.replace(/^['-]+|['-]+$/g, "").replace(/^(?:l|qu|j|n|s|c|d)'/, "");
    if (w.length > 1 && !STOPWORDS.has(w)) out.push(w);
  }
  return out;
}

/** Tiny English/French stemmer: enough to match plurals and common endings. */
export function stem(word: string): string {
  word = word.replace(/([^aeiou])re(s?)$/, "$1er$2"); // metres/meters, centre/center
  for (const suffix of ["ements", "ement", "ations", "ation", "ings", "ing", "ies", "es", "s", "e"]) {
    if (word.length > suffix.length + 3 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

export function stems(text: string): string[] {
  return terms(text).map(stem);
}

// Words a question uses vs words the sources use ("population" vs "habitants").
// Keys and values are plain words; they are folded and stemmed when used.
const RELATED: Record<string, string[]> = {
  population: ["inhabitants", "habitants", "residents", "people", "peuplée", "census", "recensement"],
  habitants: ["population", "inhabitants"],
  tall: ["height", "metres", "meters", "feet", "high", "altitude"],
  height: ["tall", "metres", "meters", "feet", "high", "altitude", "elevation"],
  high: ["height", "altitude", "elevation", "metres", "meters"],
  hauteur: ["altitude", "mètres", "culmine", "haute", "height"],
  altitude: ["hauteur", "mètres", "culmine", "elevation"],
  built: ["constructed", "completed", "construction", "erected", "opened"],
  construit: ["construction", "achevé", "édifié", "inauguré", "built"],
  construite: ["construction", "achevée", "édifiée", "inaugurée", "built"],
  born: ["birth", "née", "naissance"],
  née: ["naissance", "born"],
  died: ["death", "mort", "décès"],
  mort: ["décès", "died", "death"],
  founded: ["established", "founder", "fondée", "foundation", "created"],
  fondée: ["fondation", "fondateur", "créée", "founded"],
  fondé: ["fondation", "fondateur", "créé", "founded"],
  ceo: ["chief", "executive", "pdg", "directeur"],
  pdg: ["directeur", "ceo", "président"],
  capital: ["capitale", "seat"],
  wrote: ["author", "writer", "written", "novel", "auteur"],
  written: ["author", "writer", "wrote", "novel", "auteur"],
  écrit: ["auteur", "écrivain", "roman", "author", "wrote"],
  painted: ["painter", "painting", "artist", "peintre", "peint"],
  peint: ["peintre", "peinture", "artiste", "painted"],
  die: ["died", "death", "mort", "décès"],
  end: ["ended", "ending", "surrender", "fin"],
  moons: ["satellites", "moon", "lunes"],
  tallest: ["highest", "height", "elevation", "altitude"],
  highest: ["tallest", "height", "elevation", "altitude"],
  capitale: ["capital"],
  area: ["superficie", "km2", "km²", "square"],
  superficie: ["area", "km2", "km²"],
  invented: ["inventor", "invention", "inventé"],
  inventé: ["inventeur", "invention", "invented"],
  discovered: ["discovery", "discoverer", "découvert"],
  découvert: ["découverte", "discovered"],
  long: ["length", "longueur", "km"],
  length: ["long", "longueur", "km"],
  longueur: ["length", "long", "km"],
  old: ["age", "born", "âge"],
  president: ["président", "head of state"],
  président: ["president", "chef de l'état"],
};
const RELATED_STEMS = new Map<string, string[]>();
for (const [key, values] of Object.entries(RELATED)) {
  const k = stem(fold(key));
  RELATED_STEMS.set(k, [...(RELATED_STEMS.get(k) ?? []), ...values.flatMap((v) => stems(v))]);
}

/** Query stems with weights: 1 for the question's own words, 0.5 for related words. */
export function queryWeights(text: string): Map<string, number> {
  const weights = new Map<string, number>();
  for (const s of stems(text)) weights.set(s, 1);
  for (const s of [...weights.keys()]) {
    for (const r of RELATED_STEMS.get(s) ?? []) if (!weights.has(r)) weights.set(r, 0.5);
  }
  return weights;
}

/** A search-engine query: the content words of the text, original case, in order. */
export function keywords(text: string, limit = 10): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of words(text)) {
    const bare = w.replace(/^['’-]+|['’-]+$/g, "").replace(/^(?:l|qu|j|n|s|c)['’]/i, "");
    const key = fold(bare);
    if (bare.length > 1 && !STOPWORDS.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push(bare);
    }
  }
  return out.slice(0, limit).join(" ") || text.trim();
}

/** "fr" or "en" from function words and accents; ties keep the default. */
export function detectLanguage(text: string, fallback: "en" | "fr" = "en"): "en" | "fr" {
  const tokens = words(text.toLowerCase());
  // Accents count only outside proper names ("Who wrote Les Misérables?" is English).
  const common = text.replace(/(?<![.!?]\s|^)\b\p{Lu}[\p{L}'’-]*/gu, " ").toLowerCase();
  const fr = tokens.filter((t) => FR_HINTS.has(t)).length + 0.5 * (common.match(/[éèêàùçôîœ]/g)?.length ?? 0);
  const en = tokens.filter((t) => EN_HINTS.has(t)).length;
  if (fr > en) return "fr";
  if (en > fr) return "en";
  return fallback;
}

const SENTENCE_SPLIT = /(?<=[.!?…])\s+(?=["“«(\[]?[\p{Lu}\p{N}])/u;

export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const block of text.split(/\n\s*\n|\n(?=[-*•]\s)/)) {
    const flat = block.split(/\s+/).join(" ").trim();
    if (!flat) continue;
    for (const s of flat.split(SENTENCE_SPLIT)) if (s.trim()) out.push(s.trim());
  }
  return out;
}

export function clip(text: string, limit: number): string {
  const flat = text.split(/\s+/).join(" ").trim();
  return flat.length <= limit ? flat : flat.slice(0, limit - 1).trimEnd() + "…";
}

/** The main proper name of a question ("When was the Eiffel Tower built?" -> "Eiffel Tower"). */
export function mainName(text: string): string {
  const tokens = text.replace(/[?!.,;:«»"“”()]/g, " ").split(/\s+/).filter(Boolean);
  const runs: string[][] = [];
  let run: string[] = [];
  for (const t of tokens) {
    const bare = t.replace(/^[ldjmnst]['’]/i, "");
    const capital = /^\p{Lu}/u.test(bare) && !STOPWORDS.has(fold(bare));
    const joiner = run.length > 0 && /^(?:de|du|des|of|the|la|le|von|van|di|da)$/i.test(t);
    if (capital || joiner) run.push(capital ? bare : t);
    else {
      if (run.length) runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);
  const clean = runs.map((r) => {
    while (r.length && /^(?:de|du|des|of|the|la|le|von|van|di|da)$/i.test(r[r.length - 1])) r.pop();
    return r.join(" ");
  });
  return clean.filter(Boolean).reduce((best, r) => (r.split(" ").length >= best.split(" ").length ? r : best), "");
}
