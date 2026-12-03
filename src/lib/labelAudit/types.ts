export type CheckStatus = "pass" | "fail" | "warn" | "skip";

export type AuditCheck = {
  label: string;
  status: CheckStatus;
  expected?: string;
  found?: string;
  note?: string;
  sop_rule?: boolean;
};

export type AuditStep = { step: number; name: string; checks: AuditCheck[] };

export type AuditReport = {
  product: string;
  pack_size: string;
  overall: CheckStatus;
  steps: AuditStep[];
  mode: "rules" | "ai";
  notes: string[];
};

/** Text shorter than this (in the uploaded image's own pixels) is too small to tell one space from two. */
export const MIN_SPACING_TEXT_PX = 11;

export type LabelItem = {
  s: string;
  x: number;
  y: number;
  w: number;
  h: number;
  page: number;
  rotated: boolean;
  /** OCR only: the pixels show a full stop right after this word, whether or not the recognizer read it */
  dot?: boolean;
  /** OCR only: the pixels show a gap about twice a normal space after this word */
  wideGap?: boolean;
};

export type ExtractedLabel = {
  items: LabelItem[];
  pageCount: number;
  charCount: number;
  /** where the text came from: the PDF's own text layer, or OCR of the rendered image */
  source: "pdf" | "ocr";
  /** for OCR of a photo: the median height of its text in the photo's own pixels (too small means likely misreads) */
  photoTextPx?: number;
};

export const STEP_NAMES: Record<number, string> = {
  2: "Product Name",
  3: "USPs",
  4: "Grammage",
  5: "Long Description",
  6: "Ingredients",
  7: "Nutritional Values",
  8: "Serving Size",
  9: "MRP",
  10: "Addresses",
};

/** What was uploaded: only the ingredients + nutrition panel, or the whole sticker. */
export type LabelPreset = "ni" | "sticker";

// ingredients, nutrition and serving size are all an NI panel carries
const NI_STEPS = [6, 7, 8];

/** Drops the steps (and their findings) that a preset's upload can't contain. */
export function applyPreset(report: AuditReport, preset: LabelPreset): AuditReport {
  if (preset === "sticker") return report;
  const steps = report.steps.filter((s) => NI_STEPS.includes(s.step));
  return {
    ...report,
    steps,
    overall: combineStatus(steps.flatMap((s) => s.checks.map((c) => c.status))),
    notes: [...report.notes, "NI preset: only ingredients, nutritional values and serving size are checked. Use the Sticker preset to check name, claims, net weight, MRP and addresses."],
  };
}

export function combineStatus(statuses: CheckStatus[]): CheckStatus {
  if (statuses.includes("fail")) return "fail";
  if (statuses.includes("warn")) return "warn";
  if (statuses.includes("pass")) return "pass";
  return "skip";
}

export function stepStatus(step: AuditStep): CheckStatus {
  return combineStatus(step.checks.map((c) => c.status));
}
