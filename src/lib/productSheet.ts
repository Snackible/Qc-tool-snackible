/**
 * Reads the team's product sheet ("Revised Product sheet"): one tab per product group, one row per product, laid out for
 * people. Columns are found by their header (tabs differ: Spreads has no serving-size column, Exports says "Serve size"),
 * and the nutrition and RDA cells are free text such as
 *
 *   Nutritional Value- Per 100 g        Nutritional Value- 17g
 *   Energy- 512.3 kcal                  Biscuit Sticks
 *   Protein: 8.2 g                      Energy: 76.22kcal ...
 *   Trans Fat- ND<0.1 g                 Caramel Dip (Per 17 g)
 *                                       Energy: 99.11kcal ...
 *
 * A "Nutrition JSON" cell, when filled (by editing nutrition in the app), replaces the parsed text.
 * Pure functions only, so it can be tested without Google credentials.
 */
import { NutritionBlock, Product, ProductStatus, RDABlock } from "./types";

export const VALID_STATUSES: ProductStatus[] = ["not_launched", "under_review", "needs_verification", "launched"];

export type Field =
  | "usp" | "ingredients" | "nutrition" | "serving" | "rda" | "allergens" | "shelf" | "small" | "large"
  | "manufacturer" | "packer" | "mrp" | "status" | "json";

const HEADERS: [Field, RegExp][] = [
  ["usp", /^brand usp/],
  ["ingredients", /^ingredients?/],
  ["nutrition", /^nutritional info/],
  ["serving", /^serv(ing|e) size/],
  ["rda", /^(rda|% ?daily value)/],
  ["allergens", /^allergen/],
  ["shelf", /^shelf life/],
  ["small", /^small pac/],
  ["large", /^large pac/],
  ["manufacturer", /^manufactur/],
  ["packer", /^pkd/],
  ["mrp", /^mrp/],
  ["status", /^status$/],
  ["json", /^nutrition json/],
];

export type Columns = Partial<Record<Field, number>>;

export function columnsOf(header: string[]): Columns {
  const cols: Columns = {};
  header.forEach((h, i) => {
    const t = (h ?? "").trim().toLowerCase();
    const hit = HEADERS.find(([f, re]) => re.test(t) && cols[f] === undefined);
    if (hit) cols[hit[0]] = i;
  });
  return cols;
}

/** The product cell can carry notes on extra lines ("Not QC By bhargavi"); the name is the rest, on one line. */
export function productName(cell: string): string {
  return (cell ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && l !== "." && !/\bqc\b/i.test(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The weight in a cell: "57g\nBARCODE\n890615123" is 57, "3 oz (90g)" is 90, "34 g per packet" is 34, "NA" is null. */
export function firstGrams(cell: string): number | null {
  const m = (cell ?? "").match(/(\d+(?:\.\d+)?)\s*(?:g|gm|gms|gs|grams?)\b/i) ?? (cell ?? "").match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return isNaN(n) || n <= 0 ? null : n;
}

// ── nutrition / RDA text ─────────────────────────────────────────────────────

type NKey = Exclude<keyof NutritionBlock, "grammage" | "component">;
type RKey = Exclude<keyof RDABlock, "grammage" | "component">;

// order matters: the more specific name first ("unsaturated" contains "saturated", "added sugar" contains "sugar")
const NUTRIENT_NAMES: [NKey, RegExp, "g" | "mg" | "kcal"][] = [
  ["energy_kcal", /^(energy|calories)/, "kcal"],
  ["protein_g", /^protein/, "g"],
  ["carbohydrate_g", /^(total ?)?carb/, "g"],
  ["added_sugar_g", /^added ?sugar/, "g"],
  ["total_sugar_g", /^(t?otal ?)?sugars?\b/, "g"], // "otal sugar" is in the sheet
  ["dietary_fibre_g", /^(diet[ae]ry ?)?fib(re|er)/, "g"],
  ["trans_fat_g", /^trans ?fat/, "g"],
  ["unsaturated_fat_g", /^unsatura/, "g"],
  ["saturated_fat_g", /^saturated/, "g"],
  ["total_fat_g", /^(t?otal ?)?fats?\b/, "g"],
  ["cholesterol_mg", /^choleste?rol/, "mg"],
  ["sodium_mg", /^sodium/, "mg"],
  ["calcium_mg", /^calcium/, "mg"],
];

const RDA_KEY: Partial<Record<NKey, RKey>> = {
  energy_kcal: "energy_pct",
  protein_g: "protein_pct",
  added_sugar_g: "added_sugar_pct",
  dietary_fibre_g: "dietary_fibre_pct",
  total_fat_g: "total_fat_pct",
  saturated_fat_g: "saturated_fat_pct",
  trans_fat_g: "trans_fat_pct",
  sodium_mg: "sodium_pct",
  calcium_mg: "calcium_pct",
};

// nutrients the app doesn't track: their lines are skipped, not mistaken for a section heading ("Monounsaturated Fat: <1g")
const UNTRACKED = /^(mono|poly|iron|potassium|vitamin|magnesium|zinc|phosphorus|omega|lactose|caffeine|polyol|starch|salt|glucose|fructose|sucrose|maltose|folic|niacin)/;

/** "Saturated Fat (g)- 0.99g" -> name "saturated fat", rest "0.99g". "skip" for a nutrient the app doesn't track. */
function nutrientLine(line: string): { key: NKey; unit: "g" | "mg" | "kcal"; rest: string } | "skip" | null {
  // with a separator the name may hold a stray digit ("Carbohydrat0es- 17.52 g"); without one ("Protein12g") it can't
  const m =
    line.match(/^\s*([A-Za-z][A-Za-z0-9 ]*?)\s*(?:\((?:g|mg|kcal|%)\))?\s*[:\-–=]+\s*(.*)$/i) ??
    line.match(/^\s*([A-Za-z][A-Za-z ]*?)\s*(?:\((?:g|mg|kcal|%)\))?\s*(?:(?=[<≤]?\s*\d)|(?=nd\b|blq\b|nil\b))\s*(.*)$/i);
  if (!m) return null;
  const name = m[1].toLowerCase().replace(/\s+/g, " ").trim();
  const hit = NUTRIENT_NAMES.find(([, re]) => re.test(name));
  if (!hit) return UNTRACKED.test(name) && /^([<≤]?\s*\d|nd|blq|nil)/i.test(m[2].trim()) ? "skip" : null;
  return { key: hit[0], unit: hit[2], rest: m[2].trim() };
}

/** A nutrient value: "ND<0.1 g", "BLQ", "Nil" and "-" mean none (0); units are converted to the field's (g <-> mg). */
function nutrientValue(rest: string, unit: "g" | "mg" | "kcal"): number | null | undefined {
  const r = rest.toLowerCase().trim();
  if (!r) return undefined;
  if (/^(nd|blq|bql|nil|trace|not detected|-+|–)\b/.test(r) || /^(-|–)$/.test(r)) return 0;
  if (unit === "kcal") {
    const k = r.match(/(\d+(?:\.\d+)?)\s*k?cal/);
    if (k) return parseFloat(k[1]);
  }
  const m = r.match(/^[<≤]?\s*(\d+(?:\.\d+)?)\s*(mcg|µg|mg|g|kcal|kj|%)?/); // "<1 g" is printed as "<1", compared as 1
  if (!m) return undefined;
  let v = parseFloat(m[1]);
  const u = m[2];
  // "Sodium- 0.42 g" is 420 mg, but "Sodium- 18.14g" in a 20 g serving is a slip for mg
  if (unit === "mg" && u === "g" && v < 1) v *= 1000;
  if (unit === "g" && u === "mg") v /= 1000;
  if (unit !== "kcal" && (u === "mcg" || u === "µg")) v /= unit === "mg" ? 1000 : 1_000_000;
  return Math.round(v * 10000) / 10000;
}

/** Weight named on a section heading: "Nutritional Value- Per 100 g", "Caramel Dip (Per 17 g)-", "Per 17g - Biscuits". */
function headingGrams(line: string): number | null {
  if (/k?cal|kj|box of/i.test(line)) return null;
  const m = line.match(/(\d+(?:\.\d+)?)\s*(?:g|gm|gms|gs|grams?)\b/i);
  return m ? parseFloat(m[1]) : null;
}

/** The component a heading names ("Biscuit Sticks", "Caramel Dip", "For Soya Chips"), or null for a generic heading. */
function headingComponent(line: string): string | null {
  const t = line
    .replace(/\([^)]*\)/g, " ")
    .replace(/\d+(?:\.\d+)?\s*(?:g|gm|gms|gs|grams?)\b/gi, " ")
    .replace(/\b(nutritional|nutritonal|nutrition|information|info|value|values|facts?|per|as|for|serving|revised|ni|new|rda|%|daily)\b/gi, " ")
    .replace(/[^A-Za-z&' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length >= 3 ? t : null;
}

const HEADING_CUE = /nutri|value|info|\bper\b|\bfor\b|serving|\(|dip|chips|sticks|spread/i;

type Section<K extends string> = { grams: number | null; component: string | null; values: Partial<Record<K, number | null>> };

/** Splits a nutrition or RDA cell into sections (one per heading) and reads each nutrient line. */
function sections(text: string, rda: boolean): Section<NKey>[] {
  const out: Section<NKey>[] = [];
  let cur: Section<NKey> | null = null;
  let pendingComponent: string | null = null;
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim().replace(/,$/, "");
    if (!line) continue;
    const n = nutrientLine(line);
    if (n === "skip") continue;
    if (n) {
      const v = rda ? pctValue(n.rest) : nutrientValue(n.rest, n.unit);
      if (v === undefined) continue;
      if (!cur) {
        cur = { grams: null, component: pendingComponent, values: {} };
        out.push(cur);
      }
      if (!(n.key in cur.values)) cur.values[n.key] = v;
      continue;
    }
    const grams = headingGrams(line);
    // a misspelt nutrient ("Unsaturaed Fat- 6.99g") looks like a heading; real headings name a whole weight or say what they are
    if (grams !== null && !Number.isInteger(grams) && !HEADING_CUE.test(line)) continue;
    const component = headingComponent(line);
    if (grams !== null) {
      cur = { grams, component: component ?? pendingComponent, values: {} };
      out.push(cur);
      if (component) pendingComponent = component;
    } else if (component) {
      // a component name on its own line names the section it sits in, if that section has no values yet, else the next ones
      if (cur && Object.keys(cur.values).length === 0) cur.component = component;
      pendingComponent = component;
    }
  }
  return out.filter((s) => Object.keys(s.values).length > 0);
}

function pctValue(rest: string): number | null | undefined {
  const r = rest.toLowerCase().trim();
  if (!r) return null;
  if (/^(nd|blq|nil|-|–)/.test(r)) return null;
  const m = r.match(/^(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : undefined;
}

/** Same component and weight twice ("REVISED NI" below the old table): the later one is the current one. */
function latestPerKey<T extends { grams: number | null; component: string | null }>(list: T[]): T[] {
  const byKey = new Map<string, T>();
  // values before any heading ("Sodium- 1140.9mg/100g" above the tables) count as per 100 g, so the real 100 g table replaces them
  for (const s of list) byKey.set(`${(s.component ?? "").toLowerCase()}|${s.grams ?? 100}`, s);
  return Array.from(byKey.values());
}

/** A product made of two things (sticks and a dip) has a section per component; a single product has none named. */
function componentLabel(s: { component: string | null }, all: { component: string | null }[]): string | undefined {
  const named = new Set(all.map((x) => x.component).filter(Boolean));
  return named.size > 1 && s.component ? s.component : undefined;
}

export function parseNutritionText(text: string): NutritionBlock[] {
  const secs = latestPerKey(sections(text, false));
  // a table with no weight heading at all is per 100 g
  return secs.map((s) => {
    const v = s.values;
    const block: NutritionBlock = {
      grammage: s.grams ?? 100,
      energy_kcal: v.energy_kcal ?? 0,
      protein_g: v.protein_g ?? 0,
      carbohydrate_g: v.carbohydrate_g ?? 0,
      total_sugar_g: v.total_sugar_g ?? 0,
      added_sugar_g: v.added_sugar_g ?? null,
      dietary_fibre_g: v.dietary_fibre_g ?? null,
      total_fat_g: v.total_fat_g ?? 0,
      saturated_fat_g: v.saturated_fat_g ?? null,
      unsaturated_fat_g: v.unsaturated_fat_g ?? null,
      trans_fat_g: v.trans_fat_g ?? null,
      cholesterol_mg: v.cholesterol_mg ?? null,
      sodium_mg: v.sodium_mg ?? null,
      calcium_mg: v.calcium_mg ?? null,
    };
    const component = componentLabel(s, secs);
    if (component) block.component = component;
    return block;
  });
}

export function parseRdaText(text: string): RDABlock[] {
  const secs = latestPerKey(sections(text, true));
  return secs.map((s) => {
    const block: RDABlock = {
      grammage: s.grams ?? 100,
      energy_pct: null, protein_pct: null, added_sugar_pct: null, dietary_fibre_pct: null, total_fat_pct: null,
      saturated_fat_pct: null, trans_fat_pct: null, sodium_pct: null, calcium_pct: null,
    };
    for (const [k, v] of Object.entries(s.values) as [NKey, number | null][]) {
      const rk = RDA_KEY[k];
      if (rk && v !== null) block[rk] = v;
    }
    const component = componentLabel(s, secs);
    if (component) block.component = component;
    return block;
  });
}

// ── writing back ─────────────────────────────────────────────────────────────

const NUTRIENT_LABELS: [NKey, string, string][] = [
  ["energy_kcal", "Energy", "kcal"], ["protein_g", "Protein", "g"], ["carbohydrate_g", "Carbohydrate", "g"],
  ["total_sugar_g", "Total Sugar", "g"], ["added_sugar_g", "Added Sugar", "g"], ["dietary_fibre_g", "Dietary Fibre", "g"],
  ["total_fat_g", "Total Fat", "g"], ["saturated_fat_g", "Saturated Fat", "g"], ["unsaturated_fat_g", "Unsaturated Fat", "g"],
  ["trans_fat_g", "Trans Fat", "g"], ["cholesterol_mg", "Cholesterol", "mg"], ["sodium_mg", "Sodium", "mg"], ["calcium_mg", "Calcium", "mg"],
];

/** Nutrition as the sheet writes it by hand, so a product added from the app reads like the rest. */
export function nutritionToText(blocks: NutritionBlock[]): string {
  return blocks
    .map((b) => {
      const head = `${b.component ? `${b.component} ` : ""}Nutritional Value- Per ${b.grammage} g`;
      const lines = NUTRIENT_LABELS.filter(([k]) => b[k] !== null && b[k] !== undefined).map(([k, label, unit]) => `${label}- ${b[k]} ${unit}`);
      return [head, ...lines].join("\n");
    })
    .join("\n\n");
}

export function rdaToText(blocks: RDABlock[]): string {
  const labels: [RKey, string][] = [
    ["energy_pct", "Energy"], ["protein_pct", "Protein"], ["added_sugar_pct", "Added sugar"], ["dietary_fibre_pct", "Dietary fibre"],
    ["total_fat_pct", "Total fat"], ["saturated_fat_pct", "Saturated fat"], ["trans_fat_pct", "Trans fat"], ["sodium_pct", "Sodium"], ["calcium_pct", "Calcium"],
  ];
  return blocks
    .map((b) => [`Per ${b.grammage} g${b.component ? ` - ${b.component}` : ""}`, ...labels.filter(([k]) => b[k] !== null).map(([k, l]) => `${l} - ${b[k]}`)].join("\n"))
    .join("\n\n");
}

// ── rows -> products ─────────────────────────────────────────────────────────

export type SheetRow = { rowNumber: number; values: string[] };

/** Rows of one tab grouped by product (a product can span rows, e.g. a repeated name): name -> its row numbers. */
export function rowsByProduct(rows: SheetRow[]): Map<string, SheetRow[]> {
  const out = new Map<string, SheetRow[]>();
  for (const r of rows) {
    const name = productName(r.values[0] ?? "");
    if (!name) continue;
    const list = out.get(name) ?? [];
    list.push(r);
    out.set(name, list);
  }
  return out;
}

function parseJson(cell: string): { nutrition: NutritionBlock[]; rda: RDABlock[] } | null {
  if (!cell?.trim()) return null;
  try {
    const j = JSON.parse(cell);
    if (Array.isArray(j?.nutrition)) return { nutrition: j.nutrition, rda: Array.isArray(j.rda) ? j.rda : [] };
  } catch {
    // a hand-edited cell that isn't valid JSON: fall back to the text
  }
  return null;
}

export function productsFromTab(tab: string, header: string[], rows: SheetRow[], startIndex = 0): Product[] {
  const cols = columnsOf(header);
  const products: Product[] = [];
  let i = startIndex;
  rowsByProduct(rows).forEach((group, name) => {
    // a product split over several rows: take each field from the first row that has it
    const cell = (f: Field) => {
      const c = cols[f];
      if (c === undefined) return "";
      for (const r of group) if ((r.values[c] ?? "").trim()) return r.values[c];
      return "";
    };
    const json = parseJson(cell("json"));
    const nutrition = json?.nutrition ?? parseNutritionText(cell("nutrition"));
    const rda = json?.rda ?? parseRdaText(cell("rda"));
    const small = firstGrams(cell("small"));
    const status = cell("status").trim();
    const manufacturer = [cell("manufacturer").trim(), cell("packer").trim()].filter(Boolean).join("\n\n");
    products.push({
      id: `${tab}-${i++}-${name.slice(0, 20).replace(/\s+/g, "-").toLowerCase()}`,
      name,
      sheet: tab,
      brand_usp: cell("usp").split(/\r?\n|•|\|/).map((s) => s.trim()).filter(Boolean),
      ingredients: cell("ingredients").trim(),
      nutrition: nutrition.sort((a, b) => a.grammage - b.grammage),
      rda: rda.sort((a, b) => a.grammage - b.grammage),
      // no serving column (Spreads): the RDA table is per serve, so its weight is the serving
      serving_size_g: firstGrams(cell("serving")) ?? rda.find((r) => r.grammage !== 100)?.grammage ?? small ?? nutrition.find((n) => n.grammage !== 100)?.grammage ?? 0,
      allergens: cell("allergens").trim(),
      shelf_life: cell("shelf").trim(),
      small_pack_g: small,
      large_pack_g: firstGrams(cell("large")),
      manufacturer,
      mrp: cell("mrp").trim(),
      status: (VALID_STATUSES as string[]).includes(status) ? (status as ProductStatus) : "not_launched",
      hasCustomNutrition: !!json,
    });
  });
  return products;
}
