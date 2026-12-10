// Wikidata: exact, structured facts (population, height, dates, CEO, capital...) for the item
// behind a Wikipedia article. Numbers come with their date and unit, straight from the database.

import { httpJson, type Source } from "./types.js";

type Lang = "en" | "fr";

// Property id -> label (en, fr). Order is the order facts are listed in.
const PROPS: [string, string, string][] = [
  ["P31", "Instance of", "Nature"],
  ["P17", "Country", "Pays"],
  ["P131", "Located in", "Situé dans"],
  ["P1376", "Capital of", "Capitale de"],
  ["P36", "Capital", "Capitale"],
  ["P1082", "Population", "Population"],
  ["P2046", "Area", "Superficie"],
  ["P2044", "Elevation", "Altitude"],
  ["P2048", "Height", "Hauteur"],
  ["P2043", "Length", "Longueur"],
  ["P2067", "Mass", "Masse"],
  ["P571", "Inception", "Date de création"],
  ["P1619", "Opened", "Date d'ouverture"],
  ["P576", "Dissolved", "Date de dissolution"],
  ["P569", "Date of birth", "Date de naissance"],
  ["P19", "Place of birth", "Lieu de naissance"],
  ["P570", "Date of death", "Date de décès"],
  ["P20", "Place of death", "Lieu de décès"],
  ["P27", "Citizenship", "Nationalité"],
  ["P106", "Occupation", "Profession"],
  ["P69", "Educated at", "Études"],
  ["P26", "Spouse", "Conjoint"],
  ["P800", "Notable work", "Œuvre notable"],
  ["P166", "Award received", "Distinction"],
  ["P112", "Founded by", "Fondateur"],
  ["P169", "Chief executive officer", "Directeur général"],
  ["P35", "Head of state", "Chef d'État"],
  ["P6", "Head of government", "Chef du gouvernement"],
  ["P159", "Headquarters", "Siège"],
  ["P452", "Industry", "Secteur"],
  ["P1128", "Employees", "Employés"],
  ["P50", "Author", "Auteur"],
  ["P57", "Director", "Réalisateur"],
  ["P170", "Creator", "Créateur"],
  ["P84", "Architect", "Architecte"],
  ["P61", "Discoverer or inventor", "Découvreur ou inventeur"],
  ["P575", "Discovered", "Date de découverte"],
  ["P577", "Publication date", "Date de publication"],
  ["P37", "Official language", "Langue officielle"],
  ["P38", "Currency", "Monnaie"],
  ["P856", "Official website", "Site officiel"],
];
const MAX_VALUES = 5;

// Common units, so most quantities need no extra lookup.
const UNITS: Record<string, string> = {
  Q11573: "m", Q828224: "km", Q174728: "cm", Q712226: "km²", Q25343: "m²", Q35852: "ha", Q3710: "ft",
  Q253276: "mi", Q11570: "kg", Q191118: "t", Q41803: "g", Q11574: "s", Q25235: "h", Q7727: "min",
  Q577: "years", Q1811: "AU", Q531: "light-years", Q4917: "US$", Q4916: "€", Q25224: "£",
};

const api = (params: Record<string, string>, signal?: AbortSignal) =>
  httpJson("https://www.wikidata.org/w/api.php?" + new URLSearchParams({ format: "json", ...params }), { signal });

/** The Wikidata item id (Q...) of a Wikipedia article. */
export async function itemFor(title: string, lang: Lang, signal?: AbortSignal): Promise<string | null> {
  const data = await httpJson(
    `https://${lang}.wikipedia.org/w/api.php?` +
      new URLSearchParams({ action: "query", prop: "pageprops", ppprop: "wikibase_item", redirects: "1", titles: title, format: "json", formatversion: "2" }),
    { signal },
  );
  return data?.query?.pages?.[0]?.pageprops?.wikibase_item ?? null;
}

interface Claim {
  rank: string;
  mainsnak: { snaktype: string; datavalue?: { type: string; value: any } };
  qualifiers?: Record<string, { datavalue?: { value: any } }[]>;
}

function formatTime(value: { time: string; precision: number }, lang: Lang): string {
  const m = /^([+-])(\d+)-(\d\d)-(\d\d)/.exec(value.time);
  if (!m) return value.time;
  const [, sign, y, mo, d] = m;
  const year = `${Number(y)}${sign === "-" ? (lang === "fr" ? " av. J.-C." : " BC") : ""}`;
  if (value.precision <= 9 || mo === "00") return year;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, d === "00" ? 1 : Number(d)));
  const opts: Intl.DateTimeFormatOptions = value.precision === 10 || d === "00"
    ? { month: "long", year: "numeric", timeZone: "UTC" }
    : { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" };
  return date.toLocaleDateString(lang === "fr" ? "fr-FR" : "en-GB", opts).replace(/\d{4}$/, year);
}

function formatAmount(amount: string, lang: Lang): string {
  const n = Number(amount);
  return Number.isFinite(n) ? n.toLocaleString(lang === "fr" ? "fr-FR" : "en-US", { maximumFractionDigits: 3 }) : amount;
}

/** Label in the user's language, then "mul" (names shared by all languages), then English. */
function pickLabel(labels: Record<string, { value: string }> | undefined, lang: Lang): string | undefined {
  return labels?.[lang]?.value ?? labels?.mul?.value ?? labels?.en?.value;
}

/** Facts about one item, as text, with labels in the user's language. */
export async function facts(qid: string, lang: Lang, signal?: AbortSignal): Promise<Source | null> {
  const data = await api({ action: "wbgetentities", ids: qid, props: "labels|descriptions|claims", languages: `${lang}|mul|en` }, signal);
  const entity = data?.entities?.[qid];
  if (!entity?.claims) return null;
  const label = pickLabel(entity.labels, lang) ?? qid;
  const description = entity.descriptions?.[lang]?.value ?? entity.descriptions?.en?.value ?? "";

  // Pick claims per property: preferred rank if any, else normal; population: the latest.
  const picked: [string, Claim[]][] = [];
  const needLabels = new Set<string>();
  for (const [pid] of PROPS) {
    let claims: Claim[] = (entity.claims[pid] ?? []).filter((c: Claim) => c.rank !== "deprecated" && c.mainsnak.snaktype === "value");
    if (!claims.length) continue;
    const preferred = claims.filter((c) => c.rank === "preferred");
    if (preferred.length) claims = preferred;
    if (pid === "P1082" && claims.length > 1) {
      const when = (c: Claim) => String(c.qualifiers?.P585?.[0]?.datavalue?.value?.time ?? "");
      claims = [claims.sort((a, b) => when(b).localeCompare(when(a)))[0]];
    }
    claims = claims.slice(0, MAX_VALUES);
    picked.push([pid, claims]);
    for (const c of claims) {
      const v = c.mainsnak.datavalue;
      if (v?.type === "wikibase-entityid") needLabels.add(v.value.id);
      if (v?.type === "quantity") {
        const unit = String(v.value.unit).split("/").pop()!;
        if (unit !== "1" && !UNITS[unit]) needLabels.add(unit);
      }
    }
  }
  if (!picked.length) return null;

  const labels: Record<string, string> = {};
  const ids = [...needLabels];
  for (let i = 0; i < ids.length; i += 50) {
    const batch = await api({ action: "wbgetentities", ids: ids.slice(i, i + 50).join("|"), props: "labels", languages: `${lang}|mul|en` }, signal);
    for (const [id, e] of Object.entries<any>(batch?.entities ?? {})) {
      labels[id] = pickLabel(e.labels, lang) ?? id;
    }
  }

  const lines = [`${label}${description ? ` (${description})` : ""}`];
  for (const [pid, claims] of picked) {
    const name = PROPS.find((p) => p[0] === pid)![lang === "fr" ? 2 : 1];
    const values = claims
      .map((c) => {
        const v = c.mainsnak.datavalue!;
        let text: string;
        switch (v.type) {
          case "wikibase-entityid": text = labels[v.value.id] ?? v.value.id; break;
          case "time": text = formatTime(v.value, lang); break;
          case "quantity": {
            const unit = String(v.value.unit).split("/").pop()!;
            const u = unit === "1" ? "" : ` ${UNITS[unit] ?? labels[unit] ?? ""}`;
            text = `${formatAmount(v.value.amount, lang)}${u}`.trim();
            break;
          }
          case "monolingualtext": text = v.value.text; break;
          case "string": text = String(v.value); break;
          default: return null;
        }
        const date = c.qualifiers?.P585?.[0]?.datavalue?.value;
        if (date?.time) text += ` (${formatTime(date, lang)})`;
        return text;
      })
      .filter(Boolean);
    if (values.length) lines.push(`${name}: ${values.join("; ")}`);
  }
  return { title: label, text: lines.join("\n"), url: `https://www.wikidata.org/wiki/${qid}`, kind: "wikidata" };
}
