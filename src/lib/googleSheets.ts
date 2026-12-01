/**
 * Google Sheets data layer for the team's product sheet: every tab is a product group ("Launched products", "Nuts", ...),
 * one row per product, laid out for people (see productSheet.ts for how a row is read).
 *
 * Env vars required:
 *   GOOGLE_SHEETS_SPREADSHEET_ID        — the id in the sheet's URL
 *
 * Plus service account credentials, either of:
 *   GOOGLE_SERVICE_ACCOUNT_KEY_BASE64    — (recommended) the whole downloaded
 *                                          service account JSON file,
 *                                          base64-encoded into one line —
 *                                          avoids PEM newline-mangling
 *                                          issues in dashboard env-var UIs
 *   or the pair:
 *   GOOGLE_SERVICE_ACCOUNT_EMAIL         — service account client_email
 *   GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY   — service account private_key
 *                                          (real "\n" line breaks, or
 *                                          "\\n" escaped — both handled)
 *
 * A product's identity is the (tab, name) pair. The app writes only three things back: a product's Status, its edited
 * nutrition (as JSON in a "Nutrition JSON" column, which then replaces the free-text nutrition), and new product rows.
 */
import { google, sheets_v4 } from "googleapis";
import { Product, NutritionBlock, RDABlock, ProductStatus } from "./types";
import { Field, SheetRow, columnsOf, nutritionToText, productName, productsFromTab, rdaToText } from "./productSheet";

export type NutritionOverride = { nutrition: NutritionBlock[]; rda: RDABlock[] };

export type NewProduct = {
  sheet: string;
  name: string;
  brand_usp: string[];
  ingredients: string;
  nutrition: NutritionBlock[];
  rda: RDABlock[];
  serving_size_g: number;
  allergens: string;
  shelf_life: string;
  small_pack_g: number | null;
  large_pack_g: number | null;
  manufacturer: string;
  mrp: string;
};

// the header a new tab gets (the "Launched products" layout)
const STANDARD_HEADER = [
  "Products", "Brand USP", "Ingredients", "Nutritional info", "Serving Size", "RDA Value %", "Allergen Info",
  "Preservative Disclaimer", "Shelf Life", "Packaging Info", "Small packet", "Large packet", "Long Description",
  "Manufacturing name & address", "MRP", "", "", "PKD & MKD by", "Status", "Nutrition JSON",
];

function requiredEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not configured`);
  return v;
}

let cachedClient: sheets_v4.Sheets | null = null;
function getClient(): sheets_v4.Sheets {
  if (cachedClient) return cachedClient;
  const { email, key } = getCredentials();
  const auth = new google.auth.JWT({
    email,
    key,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  cachedClient = google.sheets({ version: "v4", auth });
  return cachedClient;
}

function normalizePrivateKey(raw: string): string {
  let key = raw.trim();
  // Some env-var UIs preserve literal surrounding quotes if they were pasted in.
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  // A JSON key file escapes newlines as literal "\n" — convert those to real line breaks.
  // (A no-op if the value already has real newlines.)
  key = key.replace(/\\n/g, "\n");
  return key;
}

/**
 * Prefers GOOGLE_SERVICE_ACCOUNT_KEY_BASE64 (the whole downloaded service
 * account JSON file, base64-encoded into one line) when set — this avoids
 * the newline-mangling that's a common source of PEM decode errors when
 * pasting a multi-line private key into a dashboard env-var field. Falls
 * back to the separate email/key pair otherwise.
 */
function getCredentials(): { email: string; key: string } {
  const b64 = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_BASE64;
  if (b64) {
    let parsed: { client_email?: string; private_key?: string };
    try {
      parsed = JSON.parse(Buffer.from(b64.trim(), "base64").toString("utf-8"));
    } catch {
      throw new Error(
        "GOOGLE_SERVICE_ACCOUNT_KEY_BASE64 is not valid base64-encoded JSON — " +
        "it should be the full service account JSON key file, base64-encoded."
      );
    }
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error("GOOGLE_SERVICE_ACCOUNT_KEY_BASE64 JSON is missing client_email or private_key.");
    }
    return { email: parsed.client_email, key: parsed.private_key };
  }

  const email = requiredEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const key = normalizePrivateKey(requiredEnv("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY"));
  if (!key.includes("BEGIN PRIVATE KEY")) {
    throw new Error(
      "GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY doesn't look like a valid PEM key " +
      "(missing 'BEGIN PRIVATE KEY' header) — it was likely truncated or mangled " +
      "when pasted. Consider using GOOGLE_SERVICE_ACCOUNT_KEY_BASE64 instead: " +
      "base64-encode the entire downloaded service account JSON file and set that " +
      "as one env var — it sidesteps newline/quoting issues entirely."
    );
  }
  return { email, key };
}

function a1Quote(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

function columnLetter(index: number): string {
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

type Tab = { title: string; header: string[]; rows: SheetRow[] };

async function tabTitles(): Promise<string[]> {
  const meta = await getClient().spreadsheets.get({
    spreadsheetId: requiredEnv("GOOGLE_SHEETS_SPREADSHEET_ID"),
    fields: "sheets.properties(title,hidden)",
  });
  return (meta.data.sheets ?? []).filter((s) => !s.properties?.hidden).map((s) => s.properties?.title ?? "").filter(Boolean);
}

async function readTabs(titles?: string[]): Promise<Tab[]> {
  const names = titles ?? (await tabTitles());
  if (!names.length) return [];
  const res = await getClient().spreadsheets.values.batchGet({
    spreadsheetId: requiredEnv("GOOGLE_SHEETS_SPREADSHEET_ID"),
    ranges: names.map(a1Quote),
  });
  return (res.data.valueRanges ?? []).map((vr, i) => {
    const [header = [], ...data] = (vr.values ?? []) as string[][];
    return { title: names[i], header, rows: data.map((values, k) => ({ rowNumber: k + 2, values })) };
  });
}

/** A tab with no ingredients column isn't a product list (a notes or summary tab). */
function isProductTab(t: Tab): boolean {
  return columnsOf(t.header).ingredients !== undefined;
}

export async function fetchProductsFromSheet(): Promise<Product[]> {
  const tabs = (await readTabs()).filter(isProductTab);
  return tabs.flatMap((t) => productsFromTab(t.title, t.header, t.rows));
}

async function readTab(title: string): Promise<Tab> {
  const [tab] = await readTabs([title]);
  if (!tab) throw new Error(`No tab named "${title}" in the product sheet`);
  return tab;
}

/** The column for a field, adding its header after the last used column if the tab doesn't have it yet. */
async function ensureColumn(tab: Tab, field: Field, label: string): Promise<number> {
  const existing = columnsOf(tab.header)[field];
  if (existing !== undefined) return existing;
  const index = tab.header.length;
  await getClient().spreadsheets.values.update({
    spreadsheetId: requiredEnv("GOOGLE_SHEETS_SPREADSHEET_ID"),
    range: `${a1Quote(tab.title)}!${columnLetter(index)}1`,
    valueInputOption: "RAW",
    requestBody: { values: [[label]] },
  });
  tab.header[index] = label;
  return index;
}

function productRows(tab: Tab, name: string): SheetRow[] {
  const rows = tab.rows.filter((r) => productName(r.values[0] ?? "") === name);
  if (!rows.length) throw new Error(`Product not found: ${tab.title} / ${name}`);
  return rows;
}

async function writeCells(tab: Tab, col: number, rows: SheetRow[], value: string): Promise<void> {
  await getClient().spreadsheets.values.batchUpdate({
    spreadsheetId: requiredEnv("GOOGLE_SHEETS_SPREADSHEET_ID"),
    requestBody: {
      valueInputOption: "RAW",
      data: rows.map((r) => ({ range: `${a1Quote(tab.title)}!${columnLetter(col)}${r.rowNumber}`, values: [[value]] })),
    },
  });
}

export async function updateProductStatusInSheet(sheetName: string, name: string, status: ProductStatus): Promise<void> {
  const tab = await readTab(sheetName);
  const rows = productRows(tab, name);
  const col = await ensureColumn(tab, "status", "Status");
  await writeCells(tab, col, rows, status);
}

/** Saves edited nutrition as JSON, which then replaces the free-text table; null clears it, going back to the text. */
export async function updateProductNutritionInSheet(sheetName: string, name: string, override: NutritionOverride | null): Promise<void> {
  const tab = await readTab(sheetName);
  const rows = productRows(tab, name);
  const col = await ensureColumn(tab, "json", "Nutrition JSON");
  // only the first row of a product spanning rows holds it, so a stale copy can't linger on another row
  await writeCells(tab, col, rows, "");
  if (override) await writeCells(tab, col, rows.slice(0, 1), JSON.stringify(override));
}

export async function addProductToSheet(product: NewProduct): Promise<void> {
  const spreadsheetId = requiredEnv("GOOGLE_SHEETS_SPREADSHEET_ID");
  const sheets = getClient();
  if (!(await tabTitles()).includes(product.sheet)) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ addSheet: { properties: { title: product.sheet } } }] } });
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${a1Quote(product.sheet)}!A1`,
      valueInputOption: "RAW",
      requestBody: { values: [STANDARD_HEADER] },
    });
  }
  const tab = await readTab(product.sheet);
  if (tab.rows.some((r) => productName(r.values[0] ?? "") === product.name.trim())) {
    throw new Error(`"${product.name}" is already in ${product.sheet}`);
  }
  const statusCol = await ensureColumn(tab, "status", "Status");
  const jsonCol = await ensureColumn(tab, "json", "Nutrition JSON");
  const cols = columnsOf(tab.header);

  const cells: Partial<Record<Field, string>> = {
    usp: product.brand_usp.join("\n"),
    ingredients: product.ingredients,
    nutrition: nutritionToText(product.nutrition),
    serving: product.serving_size_g ? `${product.serving_size_g}g` : "",
    rda: rdaToText(product.rda),
    allergens: product.allergens,
    shelf: product.shelf_life,
    small: product.small_pack_g ? `${product.small_pack_g}g` : "",
    large: product.large_pack_g ? `${product.large_pack_g}g` : "",
    manufacturer: product.manufacturer,
    mrp: product.mrp,
  };
  const row: string[] = new Array(tab.header.length).fill("");
  row[0] = product.name.trim();
  for (const [field, value] of Object.entries(cells) as [Field, string][]) {
    const c = cols[field];
    if (c !== undefined) row[c] = value;
  }
  row[statusCol] = "not_launched";
  // the text columns are for people; the JSON keeps the exact numbers the app was given
  row[jsonCol] = JSON.stringify({ nutrition: product.nutrition, rda: product.rda });

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: a1Quote(product.sheet),
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: [row] },
  });
}
