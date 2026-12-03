/**
 * Browser OCR with PaddleOCR's PP-OCR models (text detection + English recognition) run through ONNX Runtime Web: free, no
 * key, and far better than Tesseract on photos (curved or tilted packs, glare, light text on colour). The detector finds
 * text boxes (rotated rectangles, so sloping lines are fine), the recognizer reads each box, and every word keeps its own
 * position, so the rules engine can match a nutrient's name to its value even when the rows slope.
 *
 * Models are served from /ocr (Apache-2.0 PP-OCR models, converted to ONNX); the ONNX Runtime script and wasm come from a CDN.
 */

import { MIN_SPACING_TEXT_PX } from "./types";

export type PaddleWord = { text: string; dot?: boolean; wideGap?: boolean; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } };
export type PaddleProgress = { stage: "loading" | "reading"; pct: number };

const ORT_VERSION = "1.22.0";
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const MODEL_BASE = "/ocr/";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ort = any;
type Models = { ort: Ort; det: Ort; rec: Ort; dict: string[] };

let modelsPromise: Promise<Models> | null = null;

function loadOrtScript(): Promise<Ort> {
  const w = window as unknown as { ort?: Ort };
  if (w.ort) return Promise.resolve(w.ort);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = `${ORT_BASE}ort.min.js`;
    s.onload = () => (w.ort ? resolve(w.ort) : reject(new Error("ONNX Runtime did not load")));
    s.onerror = () => reject(new Error("Could not load ONNX Runtime"));
    document.head.appendChild(s);
  });
}

async function fetchBytes(url: string, onProgress?: (frac: number) => void): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url}`);
  const total = Number(res.headers.get("content-length")) || 0;
  if (!res.body || !total || !onProgress) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(got / total);
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// a scan can start while a preload is still downloading, so progress goes to whoever is waiting, not only the first caller
const loadListeners = new Set<(p: PaddleProgress) => void>();
let loadPct = 0;

function loadModels(onProgress?: (p: PaddleProgress) => void): Promise<Models> {
  if (onProgress) {
    loadListeners.add(onProgress);
    if (modelsPromise) onProgress({ stage: "loading", pct: loadPct });
  }
  if (!modelsPromise) {
    modelsPromise = (async () => {
      const ort = await loadOrtScript();
      ort.env.wasm.wasmPaths = ORT_BASE;
      ort.env.wasm.numThreads = 1; // threads need cross-origin isolation, which the site does not set
      let det = 0;
      let rec = 0;
      const report = () => {
        loadPct = ((det + rec) / 2) * 100;
        loadListeners.forEach((l) => l({ stage: "loading", pct: loadPct }));
      };
      const [detBytes, recBytes, dictText] = await Promise.all([
        fetchBytes(`${MODEL_BASE}det.onnx`, (f) => ((det = f), report())),
        fetchBytes(`${MODEL_BASE}rec.onnx`, (f) => ((rec = f), report())),
        fetch(`${MODEL_BASE}dict.txt`).then((r) => r.text()),
      ]);
      const [detSession, recSession] = await Promise.all([
        ort.InferenceSession.create(detBytes, { executionProviders: ["wasm"] }),
        ort.InferenceSession.create(recBytes, { executionProviders: ["wasm"] }),
      ]);
      const dict = dictText.replace(/\r/g, "").replace(/\n+$/, "").split("\n");
      dict.push(" ");
      return { ort, det: detSession, rec: recSession, dict };
    })().catch((e) => {
      modelsPromise = null; // allow a retry
      loadPct = 0;
      throw e;
    });
  }
  const p = modelsPromise;
  if (onProgress) p.then(() => loadListeners.delete(onProgress), () => loadListeners.delete(onProgress));
  return p;
}

/** Starts downloading and setting up the OCR engine in the background, so the first scan doesn't wait for it. */
export function preloadPaddleOcr(): void {
  loadModels().catch(() => {}); // a failed preload is retried by the real scan, which reports the error
}

type Box = { tl: [number, number]; tr: [number, number]; bl: [number, number] };

function findComponents(mask: Uint8Array, w: number, h: number): number[][] {
  const seen = new Uint8Array(w * h);
  const comps: number[][] = [];
  const stack: number[] = [];
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || seen[s]) continue;
    const pts: number[] = [];
    stack.push(s);
    seen[s] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      pts.push(p);
      const x = p % w;
      const y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const q = ny * w + nx;
          if (mask[q] && !seen[q]) {
            seen[q] = 1;
            stack.push(q);
          }
        }
      }
    }
    comps.push(pts);
  }
  return comps;
}

const DET_MAX_SIDE = 1600;
const DET_THRESH = 0.3;
const BOX_THRESH = 0.5;
const UNCLIP = 1.5;

async function detectBoxes(m: Models, canvas: HTMLCanvasElement): Promise<Box[]> {
  const W = canvas.width;
  const H = canvas.height;
  const s = Math.min(1, DET_MAX_SIDE / Math.max(W, H));
  const dw = Math.max(32, Math.ceil((W * s) / 32) * 32);
  const dh = Math.max(32, Math.ceil((H * s) / 32) * 32);
  const small = document.createElement("canvas");
  small.width = dw;
  small.height = dh;
  const sctx = small.getContext("2d")!;
  sctx.drawImage(canvas, 0, 0, dw, dh);
  const d = sctx.getImageData(0, 0, dw, dh).data;

  const mean = [0.485, 0.456, 0.406];
  const std = [0.229, 0.224, 0.225];
  const plane = dw * dh;
  const input = new Float32Array(3 * plane);
  for (let p = 0; p < plane; p++) {
    for (let ch = 0; ch < 3; ch++) input[(2 - ch) * plane + p] = (d[p * 4 + ch] / 255 - mean[ch]) / std[ch]; // BGR order
  }
  const out = await m.det.run({ [m.det.inputNames[0]]: new m.ort.Tensor("float32", input, [1, 3, dh, dw]) });
  const prob = out[m.det.outputNames[0]].data as Float32Array;
  const mask = new Uint8Array(plane);
  for (let p = 0; p < plane; p++) mask[p] = prob[p] > DET_THRESH ? 1 : 0;

  const fx = W / dw;
  const fy = H / dh;
  const boxes: Box[] = [];
  for (const pts of findComponents(mask, dw, dh)) {
    if (pts.length < 12) continue;
    let sx = 0;
    let sy = 0;
    let sp = 0;
    for (const p of pts) {
      sx += p % dw;
      sy += Math.floor(p / dw);
      sp += prob[p];
    }
    const n = pts.length;
    if (sp / n < BOX_THRESH) continue;
    const mx = sx / n;
    const my = sy / n;
    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (const p of pts) {
      const x = (p % dw) - mx;
      const y = Math.floor(p / dw) - my;
      sxx += x * x;
      sxy += x * y;
      syy += y * y;
    }
    let ux = Math.cos(0.5 * Math.atan2(2 * sxy, sxx - syy));
    let uy = Math.sin(0.5 * Math.atan2(2 * sxy, sxx - syy));
    let umin = 0;
    let umax = 0;
    let vmin = 0;
    let vmax = 0;
    const project = () => {
      umin = vmin = Infinity;
      umax = vmax = -Infinity;
      for (const p of pts) {
        const x = (p % dw) - mx;
        const y = Math.floor(p / dw) - my;
        const u = x * ux + y * uy;
        const v = -x * uy + y * ux;
        if (u < umin) umin = u;
        if (u > umax) umax = u;
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
      }
    };
    project();
    // a lone digit in a table cell ("2", "6") is taller than wide: read along its height it comes out sideways ("N", "9"),
    // so only a long upright blob counts as vertical text
    if (umax - umin < (Math.abs(uy) > Math.abs(ux) ? 3 : 1.5) * (vmax - vmin)) {
      ux = 1; // a roundish or short upright blob (a short word, a single digit): assume it is horizontal
      uy = 0;
      project();
    }
    const L = umax - umin + 1;
    const Hh = vmax - vmin + 1;
    if (Math.min(L, Hh) < 3) continue;
    const dd = (L * Hh * UNCLIP) / (2 * (L + Hh));
    const Lx = L + 2 * dd;
    const Hx = Hh + 2 * dd;
    const vx = -uy;
    const vy = ux;
    const cu = (umin + umax) / 2;
    const cv = (vmin + vmax) / 2;
    const cx = mx + cu * ux + cv * vx;
    const cy = my + cu * uy + cv * vy;
    const corner = (su: number, sv: number): [number, number] => [
      (cx + su * (Lx / 2) * ux + sv * (Hx / 2) * vx) * fx,
      (cy + su * (Lx / 2) * uy + sv * (Hx / 2) * vy) * fy,
    ];
    boxes.push({ tl: corner(-1, -1), tr: corner(1, -1), bl: corner(-1, 1) });
  }
  return boxes;
}

const REC_HEIGHT = 48;

function cropStrip(img: Uint8ClampedArray, W: number, H: number, box: Box) {
  const ux = box.tr[0] - box.tl[0];
  const uy = box.tr[1] - box.tl[1];
  const vx = box.bl[0] - box.tl[0];
  const vy = box.bl[1] - box.tl[1];
  const L = Math.hypot(ux, uy);
  const Hh = Math.hypot(vx, vy);
  const cw = Math.max(16, Math.min(3200, Math.round((L * REC_HEIGHT) / Hh)));
  const out = new Float32Array(3 * REC_HEIGHT * cw);
  const plane = REC_HEIGHT * cw;
  const px = (x: number, y: number, ch: number) => img[(Math.min(H - 1, Math.max(0, y)) * W + Math.min(W - 1, Math.max(0, x))) * 4 + ch];
  for (let j = 0; j < REC_HEIGHT; j++) {
    for (let i = 0; i < cw; i++) {
      const a = (i + 0.5) / cw;
      const b = (j + 0.5) / REC_HEIGHT;
      const x = box.tl[0] + ux * a + vx * b;
      const y = box.tl[1] + uy * a + vy * b;
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const fxr = x - x0;
      const fyr = y - y0;
      for (let ch = 0; ch < 3; ch++) {
        const v = px(x0, y0, ch) * (1 - fxr) * (1 - fyr) + px(x0 + 1, y0, ch) * fxr * (1 - fyr) + px(x0, y0 + 1, ch) * (1 - fxr) * fyr + px(x0 + 1, y0 + 1, ch) * fxr * fyr;
        out[(2 - ch) * plane + j * cw + i] = (v / 255 - 0.5) / 0.5; // BGR order
      }
    }
  }
  return { data: out, w: cw };
}

/**
 * Whether a line's last mark is a full stop, judged from the pixels: the recognizer often drops a small dot after ")" or
 * reads it as a comma. Looks for a small blob standing alone on the baseline. At small text sizes a comma can look the
 * same, so the answer is only used where a list should end, never to rewrite the text.
 */
function endsWithDot(img: Uint8ClampedArray, W: number, H: number, box: Box): boolean {
  const ux = box.tr[0] - box.tl[0];
  const uy = box.tr[1] - box.tl[1];
  const k = (Math.hypot(box.bl[0] - box.tl[0], box.bl[1] - box.tl[1]) * 0.4) / Math.hypot(ux, uy); // a little room past the box
  const strip = cropStrip(img, W, H, { tl: box.tl, bl: box.bl, tr: [box.tr[0] + ux * k, box.tr[1] + uy * k] });
  const w = strip.w;
  const h = REC_HEIGHT;
  const grey = strip.data.subarray(0, w * h);
  let lo = 1;
  let hi = -1;
  for (const v of Array.from(grey)) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (hi - lo < 0.4) return false; // too faint to judge
  const cut = (lo + hi) / 2;
  let darkCount = 0;
  for (let p = 0; p < w * h; p++) if (grey[p] < cut) darkCount++;
  const darkInk = darkCount < (w * h) / 2; // ink is whichever shade there is less of
  const mask = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) mask[p] = grey[p] < cut === darkInk ? 1 : 0;

  const marks = findComponents(mask, w, h)
    .filter((pts) => pts.length >= 4)
    .map((pts) => {
      let x0 = w;
      let x1 = 0;
      let y0 = h;
      let y1 = 0;
      for (const p of pts) {
        const x = p % w;
        const y = (p - x) / w;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
      return { x0, x1, y0, y1 };
    })
    .filter((c) => c.y0 > 0 && c.y1 < h - 1); // table rules and neighbouring lines touch the edges
  const letters = marks.filter((c) => c.y1 - c.y0 >= h * 0.25);
  if (letters.length < 2) return false;
  const median = (v: number[]) => v.sort((a, b) => a - b)[Math.floor(v.length / 2)];
  const baseline = median(letters.map((c) => c.y1));
  const textH = baseline - median(letters.map((c) => c.y0));
  const last = marks.reduce((a, b) => (b.x1 > a.x1 ? b : a));
  const small = last.x1 - last.x0 + 1 <= textH * 0.35 && last.y1 - last.y0 + 1 <= textH * 0.3;
  const onBaseline = Math.abs(last.y1 - baseline) <= textH * 0.15;
  const alone = !marks.some((c) => c !== last && c.x1 >= last.x0 && c.x0 <= last.x1); // not the lower half of ":" or "!"
  return small && onBaseline && alone;
}

// a normal space is about a third of the text height; this much more than the label's usual space reads as two spaces
const DOUBLE_SPACE = 1.55;

/** The longest blank stretch between the middles of two neighbouring words, as a share of the text height. */
function blankBetween(img: Uint8ClampedArray, W: number, H: number, a: PaddleWord["bbox"], b: PaddleWord["bbox"]): number {
  const ax = (a.x0 + a.x1) / 2;
  const bx = (b.x0 + b.x1) / 2;
  const ay = (a.y0 + a.y1) / 2;
  const by = (b.y0 + b.y1) / 2;
  const h = (a.y1 - a.y0 + b.y1 - b.y0) / 2;
  const tall = h / 0.7; // the same padded height as a detector box
  const strip = cropStrip(img, W, H, { tl: [ax, ay - tall / 2], tr: [bx, by - tall / 2], bl: [ax, ay + tall / 2] });
  const w = strip.w;
  const grey = strip.data.subarray(0, w * REC_HEIGHT);
  let lo = 1;
  let hi = -1;
  for (const v of Array.from(grey)) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const cut = (lo + hi) / 2;
  let darkCount = 0;
  for (const v of Array.from(grey)) if (v < cut) darkCount++;
  const darkInk = darkCount < grey.length / 2;
  let run = 0;
  let best = 0;
  // the top and bottom edges are skipped: neighbouring lines and table rules intrude there
  for (let x = 0; x < w; x++) {
    let ink = false;
    for (let y = 6; y < REC_HEIGHT - 6 && !ink; y++) ink = grey[y * w + x] < cut === darkInk;
    run = ink ? 0 : run + 1;
    best = Math.max(best, run);
  }
  return best / (REC_HEIGHT * 0.7);
}

/**
 * Flags words followed by about two spaces. Gaps are measured in the pixels between neighbouring words, because a double
 * space often makes the detector split the line into two boxes. Each is compared with the usual space across the label and
 * on its own line, so wide fonts and justified lines don't count; much wider gaps are separate columns.
 */
function markWideGaps(img: Uint8ClampedArray, W: number, H: number, words: PaddleWord[], scale: number) {
  const mid = (w: PaddleWord) => (w.bbox.y0 + w.bbox.y1) / 2;
  const tall = (w: PaddleWord) => w.bbox.y1 - w.bbox.y0;
  const pairs: { word: PaddleWord; next: PaddleWord; gap: number }[] = [];
  for (const a of words) {
    const h = tall(a);
    let next: PaddleWord | null = null;
    for (const b of words) {
      if (b === a || b.bbox.x0 + b.bbox.x1 <= a.bbox.x0 + a.bbox.x1) continue;
      if (Math.abs(mid(b) - mid(a)) > h * 0.4 || Math.max(h, tall(b)) > 1.6 * Math.min(h, tall(b))) continue;
      if (/^[a-z]$/.test(b.text)) continue; // a stray blob read as one letter
      if (!next || b.bbox.x0 < next.bbox.x0) next = b;
    }
    if (!next || next.bbox.x0 - a.bbox.x1 > h * 2.5) continue;
    pairs.push({ word: a, next, gap: blankBetween(img, W, H, a.bbox, next.bbox) });
  }
  if (pairs.length < 8) return;
  if (words.map(tall).sort((a, b) => a - b)[Math.floor(words.length / 2)] / scale < MIN_SPACING_TEXT_PX) return;
  const median = (v: number[]) => v.sort((x, y) => x - y)[Math.floor(v.length / 2)];
  const usual = median(pairs.map((p) => p.gap));
  for (const p of pairs) {
    const line = pairs.filter((o) => o !== p && Math.abs(mid(o.word) - mid(p.word)) <= tall(p.word) * 0.4).map((o) => o.gap);
    const base = line.length ? Math.max(usual, median(line)) : usual;
    const text = /[a-zà-ÿ),.]$/.test(p.word.text) && /^[A-Za-z(]/.test(p.next.text);
    if (text && p.gap >= base * DOUBLE_SPACE && p.gap >= 0.55 && p.gap <= 1.6) p.word.wideGap = true;
  }
}

async function recognizeBoxes(m: Models, canvas: HTMLCanvasElement, boxes: Box[], onProgress?: (p: PaddleProgress) => void): Promise<PaddleWord[]> {
  const W = canvas.width;
  const H = canvas.height;
  const img = canvas.getContext("2d")!.getImageData(0, 0, W, H).data;
  const words: PaddleWord[] = [];
  for (let b = 0; b < boxes.length; b++) {
    const box = boxes[b];
    const strip = cropStrip(img, W, H, box);
    const out = await m.rec.run({ [m.rec.inputNames[0]]: new m.ort.Tensor("float32", strip.data, [1, 3, REC_HEIGHT, strip.w]) });
    const o = out[m.rec.outputNames[0]];
    const T = o.dims[1] as number;
    const C = o.dims[2] as number;
    const data = o.data as Float32Array;

    type Ch = { ch: string; t0: number; t1: number; p: number };
    const chars: Ch[] = [];
    let prev = -1;
    for (let t = 0; t < T; t++) {
      let best = 0;
      let bp = -Infinity;
      for (let c = 0; c < C; c++) {
        const v = data[t * C + c];
        if (v > bp) {
          bp = v;
          best = c;
        }
      }
      if (best !== 0 && best !== prev) chars.push({ ch: m.dict[best - 1] ?? "", t0: t, t1: t, p: bp });
      else if (best !== 0 && best === prev && chars.length) chars[chars.length - 1].t1 = t;
      prev = best;
    }

    const ux = box.tr[0] - box.tl[0];
    const uy = box.tr[1] - box.tl[1];
    const vx = box.bl[0] - box.tl[0];
    const vy = box.bl[1] - box.tl[1];
    const lineW = Math.hypot(ux, uy);
    // the box is padded by the detector's unclip, so use a fraction of its height as the text height
    const wordH = Math.hypot(vx, vy) * 0.7;
    let cur: Ch[] = [];
    const flush = () => {
      if (!cur.length) return;
      const text = cur.map((c) => c.ch).join("");
      const a0 = cur[0].t0 / T;
      const a1 = (cur[cur.length - 1].t1 + 1) / T;
      const am = (a0 + a1) / 2;
      const cx = box.tl[0] + ux * am + vx * 0.5;
      const cy = box.tl[1] + uy * am + vy * 0.5;
      const ww = lineW * (a1 - a0);
      words.push({
        text,
        confidence: (cur.reduce((n, c) => n + c.p, 0) / cur.length) * 100,
        bbox: { x0: cx - ww / 2, x1: cx + ww / 2, y0: cy - wordH / 2, y1: cy + wordH / 2 },
      });
      cur = [];
    };
    const before = words.length;
    for (const c of chars) {
      if (c.ch === " ") flush();
      else cur.push(c);
    }
    flush();
    const last = words.length > before ? words[words.length - 1] : null;
    if (last && /[A-Za-z0-9)\]],?$/.test(last.text) && endsWithDot(img, W, H, box)) last.dot = true;
    if (b % 4 === 0) onProgress?.({ stage: "reading", pct: ((b + 1) / boxes.length) * 100 });
  }
  markWideGaps(img, W, H, words, Number(canvas.dataset.scale) || 1);
  return words;
}

/** Reads one canvas with PaddleOCR. Rejects if the models or the runtime can't be loaded, so the caller can fall back. */
export async function paddleWords(canvas: HTMLCanvasElement, onProgress?: (p: PaddleProgress) => void): Promise<PaddleWord[]> {
  const m = await loadModels(onProgress);
  onProgress?.({ stage: "reading", pct: 0 });
  const boxes = await detectBoxes(m, canvas);
  return recognizeBoxes(m, canvas, boxes, onProgress);
}
