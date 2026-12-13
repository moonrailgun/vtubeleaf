import { computeOpaqueBounds, type DetectedFacialLandmarks } from './matting.ts';
import type { Leaf2DLayerRole, Vec2 } from './types.ts';

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export type ExtractedRgbaLayer = {
  id: string;
  name: string;
  role: Leaf2DLayerRole;
  rgba: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
};

export type FacialDecompositionResult = {
  /** Extracted facial layers (eyeL/R, irisL/R, eyelidL/R, eyeClosedL/R, browL/R, mouth, mouthOpen). */
  layers: ExtractedRgbaLayer[];
  /** Pixel-exact facial landmarks measured directly from the extracted feature masks. */
  landmarks: DetectedFacialLandmarks;
  /** Aligned & exposure-normalized blank head matching `headFull`'s coordinate frame. */
  alignedHeadBlank?: Uint8ClampedArray<ArrayBuffer>;
  /** True if 3-layer eyes (sclera + iris + lashes) were cleanly extracted. */
  hasLayeredEyes: boolean;
  /** True if artist-drawn closed-eye eyelash arcs were cleanly extracted. */
  hasClosedEyeLayers: boolean;
  /** True if a real AI-drawn open mouth layer was cleanly extracted. */
  hasOpenMouthLayer: boolean;
};

function erodeMask(mask: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  let cur = new Uint8Array(mask);
  let next = new Uint8Array(w * h);
  for (let iter = 0; iter < radius; iter++) {
    next.fill(0);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const p = row + x;
        if (cur[p] && cur[p - 1] && cur[p + 1] && cur[p - w] && cur[p + w]) {
          next[p] = 1;
        }
      }
    }
    const tmp = cur;
    cur = next;
    next = tmp;
  }
  return cur;
}

function dilateMask(mask: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  let cur = new Uint8Array(mask);
  let next = new Uint8Array(w * h);
  for (let iter = 0; iter < radius; iter++) {
    next.set(cur);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        if (!cur[p]) continue;
        if (x > 0) next[p - 1] = 1;
        if (x + 1 < w) next[p + 1] = 1;
        if (y > 0) next[p - w] = 1;
        if (y + 1 < h) next[p + w] = 1;
      }
    }
    const tmp = cur;
    cur = next;
    next = tmp;
  }
  return cur;
}

/** Fills interior 0-holes inside a binary mask using border flood-fill. */
function fillMaskHoles(mask: Uint8Array, w: number, h: number): Uint8Array {
  const outside = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let qh = 0;
  let qt = 0;
  const seed = (p: number) => {
    if (!mask[p] && !outside[p]) {
      outside[p] = 1;
      queue[qt++] = p;
    }
  };
  for (let x = 0; x < w; x++) {
    seed(x);
    seed((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    seed(y * w);
    seed(y * w + (w - 1));
  }
  while (qh < qt) {
    const p = queue[qh++];
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0) seed(p - 1);
    if (x + 1 < w) seed(p + 1);
    if (y > 0) seed(p - w);
    if (y + 1 < h) seed(p + w);
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = outside[i] ? 0 : 1;
  return out;
}

type MaskComponent = {
  id: number;
  count: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cx: number;
  cy: number;
};

function findComponents(
  mask: Uint8Array,
  w: number,
  h: number,
  minPixels = 20,
): { labels: Int32Array; components: MaskComponent[] } {
  const labels = new Int32Array(w * h);
  const queue = new Int32Array(w * h);
  const components: MaskComponent[] = [];
  let cid = 0;

  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start] !== 0) continue;
    cid++;
    let qh = 0;
    let qt = 0;
    labels[start] = cid;
    queue[qt++] = start;
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;
    let sx = 0;
    let sy = 0;
    while (qh < qt) {
      const p = queue[qh++];
      const x = p % w;
      const y = (p - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      sx += x;
      sy += y;
      if (x > 0 && mask[p - 1] && labels[p - 1] === 0) {
        labels[p - 1] = cid;
        queue[qt++] = p - 1;
      }
      if (x + 1 < w && mask[p + 1] && labels[p + 1] === 0) {
        labels[p + 1] = cid;
        queue[qt++] = p + 1;
      }
      if (y > 0 && mask[p - w] && labels[p - w] === 0) {
        labels[p - w] = cid;
        queue[qt++] = p - w;
      }
      if (y + 1 < h && mask[p + w] && labels[p + w] === 0) {
        labels[p + w] = cid;
        queue[qt++] = p + w;
      }
    }
    if (qt >= minPixels) {
      components.push({
        id: cid,
        count: qt,
        x0,
        y0,
        x1,
        y1,
        cx: sx / qt,
        cy: sy / qt,
      });
    }
  }
  components.sort((a, b) => b.count - a.count);
  return { labels, components };
}

/**
 * Finds the exact neck narrowing & chin bottom on an isolated head+neck(+optional collarbone) layer.
 * Uses the FIRST local width minimum below the cheek/ear band so a rounded collarbone/vignette bottom
 * never fools the detector into placing the chin/mouth down on the neck!
 */
export function findHeadChinAndNeck(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  eyeYHint?: number,
): {
  bx0: number;
  by0: number;
  bx1: number;
  by1: number;
  headLeft: number;
  headRight: number;
  chinY: number;
  neckY: number;
} {
  const [bx0, by0, bx1, by1] = computeOpaqueBounds(rgba, width, height, 24);
  const bh = Math.max(16, by1 - by0);

  // Measure horizontal opaque span per row (smoothed with a 5-row window to ignore tiny ear notches).
  const spans = new Float32Array(height);
  const lefts = new Float32Array(height);
  const rights = new Float32Array(height);
  for (let y = by0; y < by1; y++) {
    const row = y * width;
    let lx = width;
    let rx = -1;
    for (let x = bx0; x < bx1; x++) {
      if (rgba[(row + x) * 4 + 3] > 90) {
        if (x < lx) lx = x;
        if (x > rx) rx = x;
      }
    }
    if (rx > lx) {
      spans[y] = rx - lx + 1;
      lefts[y] = lx;
      rights[y] = rx;
    }
  }

  // Find the widest cheek/head row in the upper-middle head region (avoiding shoulders at the bottom).
  const headScanTop = Math.floor(by0 + bh * 0.14);
  const headScanBot = Math.min(
    by1 - 1,
    Math.floor(eyeYHint ? Math.max(eyeYHint + bh * 0.12, by0 + bh * 0.52) : by0 + bh * 0.56),
  );
  let maxHeadSpan = 0;
  let maxHeadY = Math.round(by0 + bh * 0.36);
  let headLeft = bx0;
  let headRight = bx1;
  for (let y = headScanTop; y <= headScanBot; y++) {
    if (spans[y] > maxHeadSpan) {
      maxHeadSpan = spans[y];
      maxHeadY = y;
      headLeft = lefts[y];
      headRight = rights[y];
    }
  }

  // Scan downward from `maxHeadY` for the FIRST neck narrowing minimum (stopping as soon as the
  // silhouette widens back out into the collarbone/shoulders!).
  const startY = Math.max(maxHeadY + 4, eyeYHint ? Math.round(eyeYHint + 8) : maxHeadY + 4);
  const endY = Math.min(by1 - 2, Math.floor(by0 + bh * 0.88));
  let neckY = Math.round(by0 + bh * 0.78);
  let minNeckSpan = Infinity;
  let enteredNeck = false;

  for (let y = startY; y <= endY; y++) {
    // 5-row median/average span for stability
    let avg = 0;
    let cnt = 0;
    for (let dy = -2; dy <= 2; dy++) {
      const yy = clamp(y + dy, by0, by1 - 1);
      if (spans[yy] > 0) {
        avg += spans[yy];
        cnt++;
      }
    }
    if (cnt === 0) continue;
    const w = avg / cnt;
    if (w < minNeckSpan) {
      minNeckSpan = w;
      neckY = y;
      if (maxHeadSpan > 24 && w < maxHeadSpan * 0.55) {
        enteredNeck = true;
      }
    } else if (enteredNeck && w > minNeckSpan * 1.14 + 6) {
      // Silhouette has widened into shoulders/collarbone -> we already passed the exact neck!
      break;
    }
  }

  // Chin sits just above where the jawline narrows into the neck (~8% of head height above neckY).
  const headHGuess = Math.max(32, neckY - by0);
  let chinY = enteredNeck ? Math.max(by0 + bh * 0.45, neckY - headHGuess * 0.09) : by0 + bh * 0.74;

  // Cross-check with eyeYHint if provided: anime chin is typically 0.55..0.95 * headWidth below eyeY.
  if (eyeYHint && maxHeadSpan > 24) {
    chinY = clamp(chinY, eyeYHint + maxHeadSpan * 0.34, eyeYHint + maxHeadSpan * 0.78);
    neckY = clamp(neckY, chinY + 4, chinY + maxHeadSpan * 0.38);
  }

  return { bx0, by0, bx1, by1, headLeft, headRight, chinY, neckY };
}

// Antialiased strokes carry skin color well past the edge of the dark ink.
function strokeAlpha(diff: number): number {
  return clamp((diff - 10) / 220, 0, 1);
}

/**
 * Extracts a clean transparent RGBA layer inside a local bounding box using pixel diff + optional
 * solid interior hole fill (so white sclera / teeth stay 100% opaque) + RGB background decontamination.
 */
function buildCleanDiffRgba(options: {
  width: number;
  height: number;
  srcRgba: Uint8ClampedArray;
  bgRgba: Uint8ClampedArray;
  diffField: Float32Array;
  regionMask: Uint8Array;
  bbox: [number, number, number, number];
  fillSolid: boolean;
  coreThreshold?: number;
}): Uint8ClampedArray<ArrayBuffer> {
  const {
    width,
    height,
    srcRgba,
    bgRgba,
    diffField,
    regionMask,
    bbox,
    fillSolid,
    coreThreshold = 18,
  } = options;
  const out = new Uint8ClampedArray(width * height * 4);
  const pad = 6;
  const x0 = Math.max(0, bbox[0] - pad);
  const y0 = Math.max(0, bbox[1] - pad);
  const x1 = Math.min(width, bbox[2] + pad + 1);
  const y1 = Math.min(height, bbox[3] + pad + 1);
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 2 || rh <= 2) return out;

  const subReg = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const sy = y0 + y;
    for (let x = 0; x < rw; x++) {
      subReg[y * rw + x] = regionMask[sy * width + (x0 + x)];
    }
  }
  const regDil = dilateMask(subReg, rw, rh, 2);
  const core = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const sy = y0 + y;
    for (let x = 0; x < rw; x++) {
      const sp = y * rw + x;
      if (regDil[sp] && diffField[sy * width + (x0 + x)] > coreThreshold) {
        core[sp] = 1;
      }
    }
  }
  const solid = fillSolid ? fillMaskHoles(core, rw, rh) : core;
  const inner = fillSolid ? erodeMask(solid, rw, rh, 1) : new Uint8Array(rw * rh);
  const solidDil = dilateMask(solid, rw, rh, 2);

  for (let y = 0; y < rh; y++) {
    const sy = y0 + y;
    for (let x = 0; x < rw; x++) {
      const sp = y * rw + x;
      if (!solidDil[sp]) continue;
      const gp = sy * width + (x0 + x);
      const idx = gp * 4;
      const srcA = srcRgba[idx + 3];
      // Never materialize transparent source pixels (RGB 0,0,0,0) as solid black foreground!
      if (srcA < 128) continue;
      const d = diffField[gp];
      let a = fillSolid ? clamp((d - 8) / 22, 0, 1) : strokeAlpha(d);
      if (inner[sp]) {
        a = 1;
      } else if (fillSolid && solid[sp] && d > 8) {
        a = Math.max(0.92, clamp((d - 4) / 14, 0, 1));
      }
      a *= srcA / 255;
      if (a <= 0.02) continue;
      let r = srcRgba[idx];
      let g = srcRgba[idx + 1];
      let b = srcRgba[idx + 2];
      if (a > 0.06 && a < 0.96 && bgRgba[idx + 3] >= 128) {
        const inv = 1 - a;
        r = clamp(Math.round((r - inv * bgRgba[idx]) / a), 0, 255);
        g = clamp(Math.round((g - inv * bgRgba[idx + 1]) / a), 0, 255);
        b = clamp(Math.round((b - inv * bgRgba[idx + 2]) / a), 0, 255);
      }
      out[idx] = r;
      out[idx + 1] = g;
      out[idx + 2] = b;
      out[idx + 3] = Math.round(a * 255);
    }
  }
  return out;
}

/**
 * Estimates median per-channel RGB exposure offset `(src - ref)` over unchanged opaque skin pixels,
 * so minor ±10–15 level AI exposure shifts do not turn whole search windows into false diff blobs.
 */
function estimateSkinColorOffset(
  srcRgba: Uint8ClampedArray,
  refRgba: Uint8ClampedArray,
  interior: Uint8Array,
  excludeMask: Uint8Array,
  total: number,
): { dr: number; dg: number; db: number; samples: number } {
  const dRs: number[] = [];
  const dGs: number[] = [];
  const dBs: number[] = [];
  const stride = Math.max(1, Math.floor(Math.sqrt(total / 2500)));
  for (let i = 0; i < total; i += stride) {
    if (!interior[i] || excludeMask[i]) continue;
    const idx = i * 4;
    if (srcRgba[idx + 3] < 200 || refRgba[idx + 3] < 200) continue;
    dRs.push(srcRgba[idx] - refRgba[idx]);
    dGs.push(srcRgba[idx + 1] - refRgba[idx + 1]);
    dBs.push(srcRgba[idx + 2] - refRgba[idx + 2]);
  }
  if (dRs.length < 24) return { dr: 0, dg: 0, db: 0, samples: dRs.length };
  dRs.sort((a, b) => a - b);
  dGs.sort((a, b) => a - b);
  dBs.sort((a, b) => a - b);
  const mid = dRs.length >> 1;
  return { dr: dRs[mid], dg: dGs[mid], db: dBs[mid], samples: dRs.length };
}

/**
 * Finds integer translation `(dx, dy)` in `[-maxShift..maxShift]` that best aligns `srcRgba` onto
 * `refRgba` over unchanged anchor pixels (where `ignoreMask[p] === 0`, e.g. head silhouette, brows,
 * mouth, and skin), returning a shifted + exposure-normalized copy of `srcRgba`.
 */
function alignVariantToReference(
  srcRgba: Uint8ClampedArray,
  refRgba: Uint8ClampedArray,
  width: number,
  height: number,
  ignoreMask: Uint8Array,
  maxShift = 8,
): { aligned: Uint8ClampedArray<ArrayBuffer>; dx: number; dy: number } {
  const total = width * height;
  const stride = Math.max(2, Math.floor(Math.min(width, height) / 96));
  const samples: number[] = [];
  for (let y = maxShift; y < height - maxShift; y += stride) {
    const row = y * width;
    for (let x = maxShift; x < width - maxShift; x += stride) {
      const p = row + x;
      if (ignoreMask[p]) continue;
      // Prefer high-contrast anchor pixels (silhouette edges, outlines, brows/mouth) + interior skin.
      const idx = p * 4;
      const a = refRgba[idx + 3];
      const aL = refRgba[(p - 2) * 4 + 3];
      const aR = refRgba[(p + 2) * 4 + 3];
      const aU = refRgba[(p - 2 * width) * 4 + 3];
      const aD = refRgba[(p + 2 * width) * 4 + 3];
      const isAlphaEdge =
        Math.abs(a - aL) > 80 ||
        Math.abs(a - aR) > 80 ||
        Math.abs(a - aU) > 80 ||
        Math.abs(a - aD) > 80;
      const lum =
        a >= 180
          ? (refRgba[idx] * 0.299 + refRgba[idx + 1] * 0.587 + refRgba[idx + 2] * 0.114) / 255
          : 1;
      const isDarkAnchor = a >= 180 && lum < 0.62;
      if (isAlphaEdge || isDarkAnchor) {
        samples.push(p);
      }
    }
  }
  let bestDx = 0;
  let bestDy = 0;
  if (samples.length >= 16) {
    const scoreShift = (dx: number, dy: number): number => {
      let err = 0;
      for (let i = 0; i < samples.length; i++) {
        const p = samples[i];
        const x = (p % width) + dx;
        const y = (p - (p % width)) / width + dy;
        const sp = y * width + x;
        const rIdx = p * 4;
        const sIdx = sp * 4;
        err +=
          Math.abs(srcRgba[sIdx + 3] - refRgba[rIdx + 3]) * 1.6 +
          (srcRgba[sIdx + 3] >= 128 && refRgba[rIdx + 3] >= 128
            ? Math.abs(srcRgba[sIdx] - refRgba[rIdx]) +
              Math.abs(srcRgba[sIdx + 1] - refRgba[rIdx + 1]) +
              Math.abs(srcRgba[sIdx + 2] - refRgba[rIdx + 2])
            : 0);
      }
      return err / samples.length;
    };
    let bestErr = scoreShift(0, 0);
    // Coarse search (step 2) then fine refinement (±1) around best!
    for (let dy = -maxShift; dy <= maxShift; dy += 2) {
      for (let dx = -maxShift; dx <= maxShift; dx += 2) {
        if (dx === 0 && dy === 0) continue;
        const e = scoreShift(dx, dy);
        if (e < bestErr - 0.5) {
          bestErr = e;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
    const cDx = bestDx;
    const cDy = bestDy;
    for (let dy = Math.max(-maxShift, cDy - 1); dy <= Math.min(maxShift, cDy + 1); dy++) {
      for (let dx = Math.max(-maxShift, cDx - 1); dx <= Math.min(maxShift, cDx + 1); dx++) {
        const e = scoreShift(dx, dy);
        if (e < bestErr - 0.15) {
          bestErr = e;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
  }
  const aligned = new Uint8ClampedArray(total * 4);
  if (bestDx === 0 && bestDy === 0) {
    aligned.set(srcRgba);
    return { aligned, dx: 0, dy: 0 };
  }
  for (let y = 0; y < height; y++) {
    const sy = y + bestDy;
    if (sy < 0 || sy >= height) continue;
    const row = y * width;
    const srow = sy * width;
    for (let x = 0; x < width; x++) {
      const sx = x + bestDx;
      if (sx < 0 || sx >= width) continue;
      const dIdx = (row + x) * 4;
      const sIdx = (srow + sx) * 4;
      aligned[dIdx] = srcRgba[sIdx];
      aligned[dIdx + 1] = srcRgba[sIdx + 1];
      aligned[dIdx + 2] = srcRgba[sIdx + 2];
      aligned[dIdx + 3] = srcRgba[sIdx + 3];
    }
  }
  return { aligned, dx: bestDx, dy: bestDy };
}

/**
 * Extracts fine-grained, zero-drift facial layers (`eyeL/R`, `irisL/R`, `eyelidL/R`, `browL/R`,
 * `mouth`, `mouthOpen`) and pixel-exact `DetectedFacialLandmarks` from aligned head renders:
 *   - `headFull`: bald head with complete eyes, brows, closed smile
 *   - `headBlank`: identical bald head with eyes, brows, and mouth removed & skin-inpainted
 *   - `headNoIris` (optional): identical bald head with irises/pupils removed & sclera-inpainted
 *   - `headMouthOpen` (optional): identical bald head with ONLY the mouth opened ('Ah' smile)
 *
 * Returns `null` if the diff between `headFull` and `headBlank` does not cleanly isolate symmetric eyes
 * (e.g., if an AI model drifted framing), allowing the caller to fall back cleanly.
 */
export function extractFineFacialLayers(options: {
  width: number;
  height: number;
  headFull: Uint8ClampedArray;
  headBlank: Uint8ClampedArray;
  headNoIris?: Uint8ClampedArray;
  headEyesClosed?: Uint8ClampedArray;
  headMouthOpen?: Uint8ClampedArray;
}): FacialDecompositionResult | null {
  const { width, height, headFull, headNoIris, headEyesClosed, headMouthOpen } = options;
  const rawHeadBlank = options.headBlank;
  const total = width * height;
  if (headFull.length !== total * 4 || rawHeadBlank.length !== total * 4) return null;

  // 0. Register `headBlank` to `headFull`'s coordinate frame (correcting small integer shifts and
  //    global exposure offset on unchanged skin/silhouette regions) so `headFull` stays the canonical
  //    coordinate reference!
  const blankReg = alignVariantToReference(
    rawHeadBlank,
    headFull,
    width,
    height,
    new Uint8Array(total),
    8,
  );
  const alignedBlankRaw = blankReg.aligned;

  // 1. Erode `headFull`'s opaque silhouette as the authoritative interior reference so transparent
  //    holes in `headBlank` over opaque facial features (neutral mouth/brow) CANNOT hide missing art!
  const fullOpaque = new Uint8Array(total);
  const blankOpaque = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (headFull[i * 4 + 3] > 180) fullOpaque[i] = 1;
    if (alignedBlankRaw[i * 4 + 3] > 180) blankOpaque[i] = 1;
  }
  const erodeR = clamp(Math.round(Math.min(width, height) * 0.014), 6, 16);
  const fullInterior = erodeMask(fullOpaque, width, height, erodeR);
  const interior = erodeMask(blankOpaque, width, height, erodeR);

  // Reject `headBlank` if it contains a transparent cutout patch inside `headFull`'s face interior
  // (which would erase the neutral mouth/brow from both `head` and diff extraction!).
  let blankHolePx = 0;
  let fullInteriorCnt = 0;
  for (let i = 0; i < total; i++) {
    if (!fullInterior[i]) continue;
    fullInteriorCnt++;
    if (alignedBlankRaw[i * 4 + 3] < 128) blankHolePx++;
  }
  if (fullInteriorCnt < 400 || blankHolePx >= 12) {
    return null;
  }

  // Estimate global exposure shift `(dr, dg, db)` between `alignedBlankRaw` and `headFull` using
  // median RGB difference across the interior (unchanged skin covers >65% of the head interior!).
  const blankOff = { dr: 0, dg: 0, db: 0 };
  {
    const drs: number[] = [];
    const dgs: number[] = [];
    const dbs: number[] = [];
    for (let i = 0; i < total; i += 2) {
      if (!interior[i] || !fullInterior[i]) continue;
      const idx = i * 4;
      drs.push(alignedBlankRaw[idx] - headFull[idx]);
      dgs.push(alignedBlankRaw[idx + 1] - headFull[idx + 1]);
      dbs.push(alignedBlankRaw[idx + 2] - headFull[idx + 2]);
    }
    if (drs.length >= 64) {
      drs.sort((a, b) => a - b);
      dgs.sort((a, b) => a - b);
      dbs.sort((a, b) => a - b);
      const mid = drs.length >> 1;
      const candDr = drs[mid];
      const candDg = dgs[mid];
      const candDb = dbs[mid];
      if (Math.hypot(candDr, candDg, candDb) <= 36) {
        blankOff.dr = candDr;
        blankOff.dg = candDg;
        blankOff.db = candDb;
      }
    }
  }
  const headBlank = new Uint8ClampedArray(total * 4);
  for (let i = 0; i < total; i++) {
    const idx = i * 4;
    const a = alignedBlankRaw[idx + 3];
    if (a === 0) continue;
    headBlank[idx] = clamp(Math.round(alignedBlankRaw[idx] - blankOff.dr), 0, 255);
    headBlank[idx + 1] = clamp(Math.round(alignedBlankRaw[idx + 1] - blankOff.dg), 0, 255);
    headBlank[idx + 2] = clamp(Math.round(alignedBlankRaw[idx + 2] - blankOff.db), 0, 255);
    headBlank[idx + 3] = a;
  }

  // 2. Compute per-pixel RGB Euclidean diff between headFull & normalized headBlank.
  const diffHB = new Float32Array(total);
  const rawMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (!interior[i]) continue;
    const idx = i * 4;
    const dr = headFull[idx] - headBlank[idx];
    const dg = headFull[idx + 1] - headBlank[idx + 1];
    const db = headFull[idx + 2] - headBlank[idx + 2];
    const d = Math.sqrt(dr * dr + dg * dg + db * db);
    diffHB[i] = d;
    if (d > 20) rawMask[i] = 1;
  }

  // Quick sanity check: if > 32% of the head interior differs, framing drifted -> fall back safely!
  let interiorCount = 0;
  let diffCount = 0;
  for (let i = 0; i < total; i++) {
    if (interior[i]) {
      interiorCount++;
      if (rawMask[i]) diffCount++;
    }
  }
  if (interiorCount < 400 || diffCount < 120 || diffCount / interiorCount > 0.35) {
    return null;
  }

  const headGeoRough = findHeadChinAndNeck(headBlank, width, height);
  const headCenterX = (headGeoRough.headLeft + headGeoRough.headRight) * 0.5;
  const headSpanX = Math.max(32, headGeoRough.headRight - headGeoRough.headLeft);

  const dilMask = dilateMask(rawMask, width, height, 2);
  const minEyePx = Math.max(40, Math.round(interiorCount * 0.003));
  const minPartPx = Math.max(18, Math.round(interiorCount * 0.0005));
  const { labels, components } = findComponents(dilMask, width, height, minPartPx);
  if (components.length < 2) return null;

  // 3. Find the symmetric Left & Right Eye pair (with anatomical geometry & aspect validation so thin
  //    eyebrows cannot win when one eye was left unerased in `headBlank`!).
  const headHApprox = Math.max(40, headGeoRough.chinY - headGeoRough.by0);
  const eyeBandTop = headGeoRough.by0 + headHApprox * 0.25;
  const eyeBandBot = headGeoRough.by0 + headHApprox * 0.8;
  let eyeLComp: MaskComponent | undefined;
  let eyeRComp: MaskComponent | undefined;
  let bestPairScore = -1;
  const eyeCandidates = components.filter((c) => c.count >= minEyePx).slice(0, 10);
  for (let i = 0; i < eyeCandidates.length; i++) {
    for (let j = i + 1; j < eyeCandidates.length; j++) {
      const a = eyeCandidates[i];
      const b = eyeCandidates[j];
      const left = a.cx < b.cx ? a : b;
      const right = a.cx < b.cx ? b : a;
      const dx = right.cx - left.cx;
      const dy = Math.abs(right.cy - left.cy);
      if (dx < headSpanX * 0.22 || dx > headSpanX * 0.85) continue;
      if (dy > Math.max(24, dx * 0.22)) continue;
      const midErr = Math.abs((left.cx + right.cx) * 0.5 - headCenterX);
      if (midErr > headSpanX * 0.22) continue;
      const pairY = (left.cy + right.cy) * 0.5;
      if (pairY < eyeBandTop || pairY > eyeBandBot) continue;
      const sizeRatio = Math.min(left.count, right.count) / Math.max(left.count, right.count);
      if (sizeRatio < 0.45) continue;
      // Reject ultra-thin horizontal eyebrow pairs when evaluating eye candidates!
      const hL = left.y1 - left.y0 + 1;
      const wL = Math.max(1, left.x1 - left.x0 + 1);
      const hR = right.y1 - right.y0 + 1;
      const wR = Math.max(1, right.x1 - right.x0 + 1);
      if (Math.min(hL / wL, hR / wR) < 0.32 && Math.min(hL, hR) < 14) continue;
      const score = (left.count + right.count) * sizeRatio * (1 - dy / Math.max(40, dx));
      if (score > bestPairScore) {
        bestPairScore = score;
        eyeLComp = left;
        eyeRComp = right;
      }
    }
  }
  if (!eyeLComp || !eyeRComp) return null;

  // Guard against partially-erased `headBlank` (e.g. left eye left intact on `headBlank` so brows won
  // the symmetric pair while the erased right eye sits right underneath one brow!).
  for (const c of components) {
    if (c.id === eyeLComp.id || c.id === eyeRComp.id) continue;
    const belowL =
      c.cy > eyeLComp.y1 &&
      c.cy < eyeLComp.y1 + headSpanX * 0.35 &&
      Math.abs(c.cx - eyeLComp.cx) < Math.max(24, (eyeLComp.x1 - eyeLComp.x0) * 0.85);
    const belowR =
      c.cy > eyeRComp.y1 &&
      c.cy < eyeRComp.y1 + headSpanX * 0.35 &&
      Math.abs(c.cx - eyeRComp.cx) < Math.max(24, (eyeRComp.x1 - eyeRComp.x0) * 0.85);
    if ((belowL || belowR) && c.count >= Math.min(eyeLComp.count, eyeRComp.count) * 0.7) {
      return null;
    }
  }

  // Detach close eyebrows that merged into `eyeLComp` / `eyeRComp` during the 2px dilation pass
  // by inspecting pre-dilation connected components inside `rawMask`!
  const detachedBrows: { L?: MaskComponent; R?: MaskComponent } = {};
  const nextCustomId = { value: components.reduce((m, c) => Math.max(m, c.id), 0) + 1 };
  const detachMergedBrow = (side: 'L' | 'R', eyeComp: MaskComponent): MaskComponent => {
    const rw = eyeComp.x1 - eyeComp.x0 + 1;
    const rh = eyeComp.y1 - eyeComp.y0 + 1;
    if (rw < 10 || rh < 14) return eyeComp;
    const subRaw = new Uint8Array(rw * rh);
    for (let y = 0; y < rh; y++) {
      const gy = eyeComp.y0 + y;
      for (let x = 0; x < rw; x++) {
        const gp = gy * width + (eyeComp.x0 + x);
        if (labels[gp] === eyeComp.id && rawMask[gp]) subRaw[y * rw + x] = 1;
      }
    }
    const sub = findComponents(subRaw, rw, rh, Math.max(10, Math.floor(minPartPx * 0.7)));
    let topSubId = -1;
    let splitY = -1;
    if (sub.components.length >= 2) {
      const mainSub = sub.components[0];
      // Look for a distinct pre-dilation brow component cleanly ABOVE `mainSub` (separated by >= 1 skin row).
      const topSub = sub.components.find(
        (sc) =>
          sc.id !== mainSub.id &&
          sc.y1 < mainSub.y0 &&
          sc.x1 - sc.x0 + 1 >= (mainSub.x1 - mainSub.x0 + 1) * 0.42 &&
          sc.y1 - sc.y0 + 1 <= Math.max(10, (mainSub.y1 - mainSub.y0 + 1) * 0.55),
      );
      if (topSub) {
        topSubId = topSub.id;
        splitY = Math.floor(eyeComp.y0 + (topSub.y1 + mainSub.y0) * 0.5);
      }
    }
    if (splitY < 0 && rh >= 22) {
      // Fallback for a brow touching the upper lash at a 1–5px vertical pinch neck: find a clear
      // horizontal row-count valley in the upper 45% separating a wide brow peak above from the eye below!
      const rowCnt = new Int32Array(rh);
      for (let y = 0; y < rh; y++) {
        let c = 0;
        for (let x = 0; x < rw; x++) if (subRaw[y * rw + x]) c++;
        rowCnt[y] = c;
      }
      const upperLimit = Math.floor(rh * 0.45);
      let peakAbove = 0;
      let peakAboveY = -1;
      for (let y = 0; y <= upperLimit; y++) {
        if (rowCnt[y] > peakAbove) {
          peakAbove = rowCnt[y];
          peakAboveY = y;
        }
        if (
          peakAbove >= Math.max(12, rw * 0.45) &&
          y >= peakAboveY + 2 &&
          rowCnt[y] <= Math.max(4, peakAbove * 0.25)
        ) {
          let peakBelow = 0;
          for (let by = y + 2; by < rh; by++) {
            if (rowCnt[by] > peakBelow) peakBelow = rowCnt[by];
          }
          if (peakBelow >= Math.max(16, rw * 0.55) && rh - y >= 16) {
            splitY = eyeComp.y0 + y;
            break;
          }
        }
      }
    }
    if (splitY < 0) return eyeComp;

    const browId = nextCustomId.value++;
    let bx0 = width,
      by0 = height,
      bx1 = 0,
      by1 = 0,
      bSumX = 0,
      bSumY = 0,
      bCnt = 0;
    let ex0 = width,
      ey0 = height,
      ex1 = 0,
      ey1 = 0,
      eSumX = 0,
      eSumY = 0,
      eCnt = 0;
    for (let y = eyeComp.y0; y <= eyeComp.y1; y++) {
      const row = y * width;
      for (let x = eyeComp.x0; x <= eyeComp.x1; x++) {
        const gp = row + x;
        if (labels[gp] !== eyeComp.id) continue;
        const sp = (y - eyeComp.y0) * rw + (x - eyeComp.x0);
        const isBrowPx =
          topSubId >= 0
            ? sub.labels[sp] === topSubId || (rawMask[gp] === 0 && y <= splitY)
            : y <= splitY;
        if (isBrowPx) {
          labels[gp] = browId;
          if (rawMask[gp]) {
            if (x < bx0) bx0 = x;
            if (x > bx1) bx1 = x;
            if (y < by0) by0 = y;
            if (y > by1) by1 = y;
            bSumX += x;
            bSumY += y;
            bCnt++;
          }
        } else if (rawMask[gp]) {
          if (x < ex0) ex0 = x;
          if (x > ex1) ex1 = x;
          if (y < ey0) ey0 = y;
          if (y > ey1) ey1 = y;
          eSumX += x;
          eSumY += y;
          eCnt++;
        }
      }
    }
    if (bCnt < minPartPx || eCnt < minEyePx) return eyeComp;
    detachedBrows[side] = {
      id: browId,
      count: bCnt,
      x0: bx0,
      y0: by0,
      x1: bx1,
      y1: by1,
      cx: bSumX / bCnt,
      cy: bSumY / bCnt,
    };
    return {
      id: eyeComp.id,
      count: eCnt,
      x0: ex0,
      y0: ey0,
      x1: ex1,
      y1: ey1,
      cx: eSumX / eCnt,
      cy: eSumY / eCnt,
    };
  };
  eyeLComp = detachMergedBrow('L', eyeLComp);
  eyeRComp = detachMergedBrow('R', eyeRComp);

  const faceCx = (eyeLComp.cx + eyeRComp.cx) * 0.5;
  const eyeY = (eyeLComp.cy + eyeRComp.cy) * 0.5;
  const eyeSpan = eyeRComp.cx - eyeLComp.cx;
  const avgEyeH = (eyeLComp.y1 - eyeLComp.y0 + (eyeRComp.y1 - eyeRComp.y0)) * 0.5;
  const headGeo = findHeadChinAndNeck(headBlank, width, height, eyeY);

  // 4. Identify Left/Right Eyebrows (strictly above each eye) & Closed Mouth (strictly below eyes, centered).
  const isUsed = new Set<number>([eyeLComp.id, eyeRComp.id]);
  const pickBrow = (eye: MaskComponent): MaskComponent | undefined => {
    const ew = Math.max(16, eye.x1 - eye.x0);
    const eh = Math.max(12, eye.y1 - eye.y0);
    return components.find(
      (c) =>
        !isUsed.has(c.id) &&
        c.cy < eye.y0 + eh * 0.1 &&
        c.cy > eye.y0 - eh * 1.9 &&
        Math.abs(c.cx - eye.cx) < ew * 0.55 &&
        c.count >= minPartPx,
    );
  };
  const browLComp = detachedBrows.L ?? pickBrow(eyeLComp);
  if (browLComp) isUsed.add(browLComp.id);
  const browRComp = detachedBrows.R ?? pickBrow(eyeRComp);
  if (browRComp) isUsed.add(browRComp.id);

  // Mouth sits strictly between eyes and chin (allowing lower stylized smiles down to `chinY - 3`).
  const mouthMinY = eyeY + Math.max(avgEyeH * 0.65, eyeSpan * 0.34);
  const mouthMaxY = Math.min(headGeo.chinY - 3, eyeY + eyeSpan * 1.15);
  const mouthComp = components
    .filter(
      (c) =>
        !isUsed.has(c.id) &&
        c.cy >= mouthMinY &&
        c.cy <= mouthMaxY &&
        Math.abs(c.cx - faceCx) <= eyeSpan * 0.38,
    )
    .sort((a, b) => b.count - a.count)[0];
  if (mouthComp) isUsed.add(mouthComp.id);

  // Neutral reconstruction completeness guard: if a major facial feature (such as an unassigned mouth
  // stroke below the eyes or an erased eye) could not be assigned to any extracted layer, return `null`
  // so the caller retains the complete `headFull` instead of losing neutral facial artwork!
  for (const c of components) {
    if (isUsed.has(c.id)) continue;
    const inCentralFace =
      Math.abs(c.cx - faceCx) <= headSpanX * 0.42 &&
      c.cy >= eyeY - avgEyeH * 0.5 &&
      c.cy <= headGeo.chinY - 1;
    if (!inCentralFace) continue;
    const isUnassignedMouth = !mouthComp && c.cy >= eyeY + avgEyeH * 0.55 && c.count >= minPartPx;
    const isMajorUnassignedFeature = c.count >= Math.max(minEyePx * 0.75, 80);
    if (isUnassignedMouth || isMajorUnassignedFeature) {
      return null;
    }
  }

  const compMaskOf = (comp: MaskComponent) => {
    const m = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (labels[i] === comp.id && rawMask[i]) m[i] = 1;
    }
    return m;
  };

  const layers: ExtractedRgbaLayer[] = [];

  // Build a mask of the two eye boxes so global alignment ignores edited eye interiors.
  const eyeIgnoreMask = new Uint8Array(total);
  for (const ec of [eyeLComp, eyeRComp]) {
    const ex0 = Math.max(0, ec.x0 - 8);
    const ey0 = Math.max(0, ec.y0 - 8);
    const ex1 = Math.min(width - 1, ec.x1 + 8);
    const ey1 = Math.min(height - 1, ec.y1 + 8);
    for (let y = ey0; y <= ey1; y++) {
      const row = y * width;
      for (let x = ex0; x <= ex1; x++) eyeIgnoreMask[row + x] = 1;
    }
  }

  // Estimate baseline blank-skin luminance near the eyes for accurate lash vs skin distinction.
  let faceSkinLum = 0.85;
  {
    let lSum = 0;
    let lCnt = 0;
    for (let i = 0; i < total; i += 4) {
      if (!interior[i] || rawMask[i]) continue;
      const idx = i * 4;
      if (headBlank[idx + 3] < 200) continue;
      lSum +=
        (headBlank[idx] * 0.299 + headBlank[idx + 1] * 0.587 + headBlank[idx + 2] * 0.114) / 255;
      lCnt++;
    }
    if (lCnt >= 16) faceSkinLum = lSum / lCnt;
  }

  // 5. Extract Eyes: 3-Layer (Sclera + Iris + Eyelashes) when `headNoIris` is aligned, else 1-Layer Eye!
  let hasLayeredEyes = false;
  let alignedNoIris: Uint8ClampedArray<ArrayBuffer> | undefined;
  let noIrisOff = { dr: 0, dg: 0, db: 0 };
  if (headNoIris && headNoIris.length === total * 4) {
    const reg = alignVariantToReference(headNoIris, headFull, width, height, eyeIgnoreMask, 8);
    const off = estimateSkinColorOffset(reg.aligned, headBlank, interior, rawMask, total);
    if (Math.hypot(off.dr, off.dg, off.db) <= 42) {
      let hiChanged = 0;
      for (let i = 0; i < total; i++) {
        if (!interior[i]) continue;
        const idx = i * 4;
        if (reg.aligned[idx + 3] < 128 || headFull[idx + 3] < 128) continue;
        const d1 = Math.hypot(
          headFull[idx] - (reg.aligned[idx] - off.dr),
          headFull[idx + 1] - (reg.aligned[idx + 1] - off.dg),
          headFull[idx + 2] - (reg.aligned[idx + 2] - off.db),
        );
        if (d1 > 20) hiChanged++;
      }
      if (hiChanged >= 60 && hiChanged / interiorCount <= 0.22) {
        alignedNoIris = reg.aligned;
        noIrisOff = off;
      }
    }
  }

  const eyeCenters: Record<'L' | 'R', { center: Vec2; radius: Vec2 }> = {
    L: {
      center: [eyeLComp.cx, eyeLComp.cy],
      radius: [(eyeLComp.x1 - eyeLComp.x0) * 0.5, (eyeLComp.y1 - eyeLComp.y0) * 0.5],
    },
    R: {
      center: [eyeRComp.cx, eyeRComp.cy],
      radius: [(eyeRComp.x1 - eyeRComp.x0) * 0.5, (eyeRComp.y1 - eyeRComp.y0) * 0.5],
    },
  };

  const extractEye = (side: 'L' | 'R', comp: MaskComponent) => {
    const idSuf = side === 'L' ? 'l' : 'r';
    const labelSide = side === 'L' ? 'Left' : 'Right';
    const eyeRole: Leaf2DLayerRole = side === 'L' ? 'eyeL' : 'eyeR';
    const irisRole: Leaf2DLayerRole = side === 'L' ? 'irisL' : 'irisR';
    const lidRole: Leaf2DLayerRole = side === 'L' ? 'eyelidL' : 'eyelidR';

    if (alignedNoIris) {
      const pad = 8;
      const x0 = Math.max(0, comp.x0 - pad);
      const y0 = Math.max(0, comp.y0 - pad);
      const x1 = Math.min(width, comp.x1 + pad + 1);
      const y1 = Math.min(height, comp.y1 + pad + 1);
      const rw = x1 - x0;
      const rh = y1 - y0;

      // Refine per-eye local integer translation `(lDx, lDy)` in `[-4..4]` against upper lashes in
      // `headFull` so even stretched/padded PNGs align each eye's lashes independently!
      let lDx = 0;
      let lDy = 0;
      {
        const upperLimitY = comp.y0 + Math.max(6, Math.round((comp.y1 - comp.y0) * 0.45));
        const lashPts: number[] = [];
        for (let y = comp.y0; y <= upperLimitY; y++) {
          const row = y * width;
          for (let x = comp.x0; x <= comp.x1; x++) {
            const gp = row + x;
            if (labels[gp] !== comp.id || !rawMask[gp]) continue;
            const idx = gp * 4;
            const lum =
              (headFull[idx] * 0.299 + headFull[idx + 1] * 0.587 + headFull[idx + 2] * 0.114) / 255;
            if (lum < 0.46) lashPts.push(gp);
          }
        }
        if (lashPts.length >= 12) {
          const scoreEyeShift = (dx: number, dy: number): number => {
            let err = 0;
            for (let i = 0; i < lashPts.length; i++) {
              const p = lashPts[i];
              const px = p % width;
              const py = (p - px) / width;
              const sx = clamp(px + dx, 0, width - 1);
              const sy = clamp(py + dy, 0, height - 1);
              const sIdx = (sy * width + sx) * 4;
              const fIdx = p * 4;
              if (alignedNoIris![sIdx + 3] < 128) {
                err += 300;
              } else {
                err +=
                  Math.abs(headFull[fIdx] - (alignedNoIris![sIdx] - noIrisOff.dr)) +
                  Math.abs(headFull[fIdx + 1] - (alignedNoIris![sIdx + 1] - noIrisOff.dg)) +
                  Math.abs(headFull[fIdx + 2] - (alignedNoIris![sIdx + 2] - noIrisOff.db));
              }
            }
            return err / lashPts.length;
          };
          let bestE = scoreEyeShift(0, 0);
          for (let dy = -4; dy <= 4; dy++) {
            for (let dx = -4; dx <= 4; dx++) {
              if (dx === 0 && dy === 0) continue;
              const e = scoreEyeShift(dx, dy);
              if (e < bestE - 0.5) {
                bestE = e;
                lDx = dx;
                lDy = dy;
              }
            }
          }
        }
      }

      // Sample locally registered `headNoIris` patch (normalized for exposure offset).
      const localNoIris = new Uint8ClampedArray(rw * rh * 4);
      const localDiffHI = new Float32Array(rw * rh);
      const localDiffIB = new Float32Array(rw * rh);
      for (let y = 0; y < rh; y++) {
        const gy = y0 + y;
        const sy = gy + lDy;
        for (let x = 0; x < rw; x++) {
          const gx = x0 + x;
          const sx = gx + lDx;
          const sp = y * rw + x;
          const s4 = sp * 4;
          if (sy < 0 || sy >= height || sx < 0 || sx >= width) continue;
          const srcIdx = (sy * width + sx) * 4;
          const a = alignedNoIris[srcIdx + 3];
          if (a < 128) continue;
          const nr = clamp(Math.round(alignedNoIris[srcIdx] - noIrisOff.dr), 0, 255);
          const ng = clamp(Math.round(alignedNoIris[srcIdx + 1] - noIrisOff.dg), 0, 255);
          const nb = clamp(Math.round(alignedNoIris[srcIdx + 2] - noIrisOff.db), 0, 255);
          localNoIris[s4] = nr;
          localNoIris[s4 + 1] = ng;
          localNoIris[s4 + 2] = nb;
          localNoIris[s4 + 3] = a;
          const gp = gy * width + gx;
          const fIdx = gp * 4;
          if (headFull[fIdx + 3] >= 128) {
            localDiffHI[sp] = Math.hypot(
              headFull[fIdx] - nr,
              headFull[fIdx + 1] - ng,
              headFull[fIdx + 2] - nb,
            );
          }
          if (headBlank[fIdx + 3] >= 128) {
            localDiffIB[sp] = Math.hypot(
              nr - headBlank[fIdx],
              ng - headBlank[fIdx + 1],
              nb - headBlank[fIdx + 2],
            );
          }
        }
      }

      const subComp = new Uint8Array(rw * rh);
      for (let y = 0; y < rh; y++) {
        for (let x = 0; x < rw; x++) {
          const gp = (y0 + y) * width + (x0 + x);
          if (labels[gp] === comp.id) subComp[y * rw + x] = 1;
        }
      }
      const subCompDil = dilateMask(subComp, rw, rh, 3);
      const eyeCore = new Uint8Array(rw * rh);
      for (let y = 0; y < rh; y++) {
        for (let x = 0; x < rw; x++) {
          const sp = y * rw + x;
          const gp = (y0 + y) * width + (x0 + x);
          // Exclude pixels owned by another labeled facial component (e.g. a close detached brow!).
          if (labels[gp] !== 0 && labels[gp] !== comp.id) continue;
          if (subCompDil[sp] && Math.max(diffHB[gp], localDiffIB[sp]) > 18) eyeCore[sp] = 1;
        }
      }
      // Do NOT dilate `eyeCore` outward into identical skin before hole-filling!
      const eyeSolid = fillMaskHoles(eyeCore, rw, rh);
      const eyeSolidDil = dilateMask(eyeSolid, rw, rh, 2);

      // Verify `headNoIris` covers this eye without transparent holes AND actually preserves the
      // upper eyelashes (rejecting `headBlank` or badly drifted/stretched edits per eye!).
      let eyeSolidCnt = 0;
      let missingNoIrisCnt = 0;
      let upperLashTotal = 0;
      let upperLashRetained = 0;
      let upperLashDrifted = 0;
      const upperLashCutY = comp.y0 + Math.max(5, Math.round((comp.y1 - comp.y0) * 0.45));
      for (let y = 0; y < rh; y++) {
        const gy = y0 + y;
        for (let x = 0; x < rw; x++) {
          const sp = y * rw + x;
          if (!eyeSolid[sp]) continue;
          eyeSolidCnt++;
          const s4 = sp * 4;
          if (localNoIris[s4 + 3] < 128) {
            missingNoIrisCnt++;
            continue;
          }
          const gp = gy * width + (x0 + x);
          const fIdx = gp * 4;
          const fLum =
            (headFull[fIdx] * 0.299 + headFull[fIdx + 1] * 0.587 + headFull[fIdx + 2] * 0.114) /
            255;
          if (gy <= upperLashCutY && fLum < 0.44 && diffHB[gp] > 24) {
            const nr = localNoIris[s4];
            const ng = localNoIris[s4 + 1];
            const nb = localNoIris[s4 + 2];
            const nLum = (nr * 0.299 + ng * 0.587 + nb * 0.114) / 255;
            const nMax = Math.max(nr, ng, nb);
            const nMin = Math.min(nr, ng, nb);
            const nSat = nMax > 0 ? (nMax - nMin) / nMax : 0;
            // Exclude intentionally removed dark iris pixels that `headNoIris` replaced with clean
            // white sclera (`nLum > 0.78 && nSat < 0.16`) so dark/black irises and genuine lower
            // lashes never trip the upper-lash drift guard!
            const replacedByCleanSclera = nLum > 0.78 && nSat < 0.16 && localDiffIB[sp] > 16;
            if (!replacedByCleanSclera) {
              upperLashTotal++;
              if (nLum < 0.54 && localDiffIB[sp] > 18) upperLashRetained++;
              if (localDiffHI[sp] > 36) upperLashDrifted++;
            }
          }
        }
      }
      const noIrisEyeValid =
        eyeSolidCnt > 30 &&
        missingNoIrisCnt / eyeSolidCnt <= 0.08 &&
        (upperLashTotal < 8 ||
          (upperLashRetained / upperLashTotal >= 0.55 &&
            upperLashDrifted / upperLashTotal <= 0.28));

      // Repair small transparent pinholes inside `localNoIris` from intact bright sclera/eye pixels
      // in `headFull` so valid sclera never turns transparent due to a tiny cutout hole!
      if (noIrisEyeValid && missingNoIrisCnt > 0) {
        for (let y = 0; y < rh; y++) {
          const gy = y0 + y;
          for (let x = 0; x < rw; x++) {
            const sp = y * rw + x;
            if (!eyeSolid[sp]) continue;
            const s4 = sp * 4;
            if (localNoIris[s4 + 3] >= 128) continue;
            const gp = gy * width + (x0 + x);
            const fIdx = gp * 4;
            if (headFull[fIdx + 3] >= 128) {
              const r = headFull[fIdx];
              const g = headFull[fIdx + 1];
              const b = headFull[fIdx + 2];
              localNoIris[s4] = r;
              localNoIris[s4 + 1] = g;
              localNoIris[s4 + 2] = b;
              localNoIris[s4 + 3] = headFull[fIdx + 3];
              localDiffHI[sp] = 0;
              if (headBlank[fIdx + 3] >= 128) {
                localDiffIB[sp] = Math.hypot(
                  r - headBlank[fIdx],
                  g - headBlank[fIdx + 1],
                  b - headBlank[fIdx + 2],
                );
              }
            }
          }
        }
      }

      if (noIrisEyeValid) {
        // 5a. Build an INDEPENDENT sclera boundary strictly from `headNoIris` (bright neutral/cool
        //     eye white, INCLUDING pale-skin contrast recovery via cooler `(b - r)` shift!) — NEVER
        //     blindly unioning `irisSolid` into `scleraRaw` so upper lashes can NEVER leak onto iris!
        const scleraRaw = new Uint8Array(rw * rh);
        const eyeLashMask = new Uint8Array(rw * rh);
        // Compute horizontal/vertical lash contour span inside `eyeSolid` for pale-skin sclera support.
        const rowLashMinX = new Int32Array(rh).fill(rw);
        const rowLashMaxX = new Int32Array(rh).fill(-1);
        for (let y = 0; y < rh; y++) {
          for (let x = 0; x < rw; x++) {
            const sp = y * rw + x;
            if (!eyeSolid[sp] && !subCompDil[sp]) continue;
            const s4 = sp * 4;
            if (localNoIris[s4 + 3] < 128) continue;
            const lum =
              (localNoIris[s4] * 0.299 +
                localNoIris[s4 + 1] * 0.587 +
                localNoIris[s4 + 2] * 0.114) /
              255;
            // A cool gray shadow on the eye white must stay behind the moving iris.
            if (lum < Math.min(0.68, faceSkinLum - 0.14) && localDiffIB[sp] > 18) {
              eyeLashMask[sp] = 1;
              if (x < rowLashMinX[y]) rowLashMinX[y] = x;
              if (x > rowLashMaxX[y]) rowLashMaxX[y] = x;
            }
          }
        }
        let lashMinX = rw;
        let lashMaxX = -1;
        let lashMinY = rh;
        let lashMaxY = -1;
        for (let y = 0; y < rh; y++) {
          if (rowLashMaxX[y] >= 0) {
            if (rowLashMinX[y] < lashMinX) lashMinX = rowLashMinX[y];
            if (rowLashMaxX[y] > lashMaxX) lashMaxX = rowLashMaxX[y];
            if (y < lashMinY) lashMinY = y;
            if (y > lashMaxY) lashMaxY = y;
          }
        }

        for (let y = 0; y < rh; y++) {
          const gy = y0 + y;
          for (let x = 0; x < rw; x++) {
            const gx = x0 + x;
            const sp = y * rw + x;
            if (eyeLashMask[sp]) continue;
            const s4 = sp * 4;
            if (localNoIris[s4 + 3] < 128) continue;
            const r = localNoIris[s4];
            const g = localNoIris[s4 + 1];
            const b = localNoIris[s4 + 2];
            const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
            const maxC = Math.max(r, g, b);
            const minC = Math.min(r, g, b);
            const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
            const bgIdx = (gy * width + gx) * 4;
            const bgCoolShift = b - r - (headBlank[bgIdx + 2] - headBlank[bgIdx]);
            const insideContourSpan =
              lashMaxX > lashMinX &&
              x >= lashMinX &&
              x <= lashMaxX &&
              y >= lashMinY &&
              y <= Math.max(lashMaxY, comp.y1 - y0);
            const standardSclera =
              eyeSolid[sp] && lum > 0.68 && sat < 0.18 && r - b < 22 && localDiffIB[sp] > 14;
            // On very pale skin (e.g. RGB(251,244,241) vs white sclera RGB(250,250,252)), detect
            // genuine sclera inside the lash/eye contour via cooler neutral-white shift!
            const paleSkinSclera =
              (eyeSolid[sp] || insideContourSpan) &&
              lum > 0.78 &&
              sat < 0.12 &&
              r - b <= 8 &&
              bgCoolShift >= 6 &&
              localDiffIB[sp] >= 7;
            if (standardSclera || paleSkinSclera) {
              scleraRaw[sp] = 1;
            }
          }
        }
        const scleraComps = findComponents(scleraRaw, rw, rh, 36);
        const mainSclera = scleraComps.components[0];

        if (mainSclera) {
          const scleraMain = new Uint8Array(rw * rh);
          for (let i = 0; i < rw * rh; i++) {
            if (scleraComps.labels[i] === mainSclera.id) scleraMain[i] = 1;
          }
          const scleraMask = fillMaskHoles(scleraMain, rw, rh);
          // Exclude dark lashes strictly from `scleraMask` so `irisClipped` stays 100% lash-free!
          for (let i = 0; i < rw * rh; i++) {
            if (eyeLashMask[i]) scleraMask[i] = 0;
          }
          const scleraDil = dilateMask(scleraMask, rw, rh, 1);

          // 5b. Pure Iris from |headFull - localNoIris| strictly INSIDE the independent `scleraMask`!
          const irisRaw = new Uint8Array(rw * rh);
          for (let y = 0; y < rh; y++) {
            for (let x = 0; x < rw; x++) {
              const sp = y * rw + x;
              if (scleraMask[sp] && localDiffHI[sp] > 38) irisRaw[sp] = 1;
            }
          }
          const irisComps = findComponents(dilateMask(irisRaw, rw, rh, 1), rw, rh, 24);
          const mainIris = irisComps.components[0];

          if (mainIris) {
            const irisMainMask = new Uint8Array(rw * rh);
            for (let i = 0; i < rw * rh; i++) {
              if (irisComps.labels[i] === mainIris.id && irisRaw[i]) irisMainMask[i] = 1;
            }
            const irisClipped = fillMaskHoles(irisMainMask, rw, rh);
            for (let i = 0; i < rw * rh; i++) {
              if (!scleraMask[i] || eyeLashMask[i]) irisClipped[i] = 0;
            }
            const irisInner = erodeMask(irisClipped, rw, rh, 1);
            const irisClipDil = dilateMask(irisClipped, rw, rh, 1);

            // Eyelashes / eyelid = measured foreground pixels in eyeSolid outside scleraMask!
            const lashMask = new Uint8Array(rw * rh);
            for (let i = 0; i < rw * rh; i++) {
              if (eyeSolid[i] && !scleraMask[i]) lashMask[i] = 1;
            }
            const lashDil = dilateMask(lashMask, rw, rh, 1);

            const scleraRgba = new Uint8ClampedArray(total * 4);
            const irisRgba = new Uint8ClampedArray(total * 4);
            const lidRgba = new Uint8ClampedArray(total * 4);

            let scSumX = 0;
            let scSumY = 0;
            let scCnt = 0;
            let scX0 = width;
            let scY0 = height;
            let scX1 = 0;
            let scY1 = 0;

            for (let y = 0; y < rh; y++) {
              const gy = y0 + y;
              for (let x = 0; x < rw; x++) {
                const gx = x0 + x;
                const sp = y * rw + x;
                const s4 = sp * 4;
                const gp = gy * width + gx;
                const idx = gp * 4;

                // Eye Sclera output (guard source alpha so transparent holes never become solid black!)
                if (scleraDil[sp] && localNoIris[s4 + 3] >= 128) {
                  const a = (scleraMask[sp] ? 1 : 0.45) * (localNoIris[s4 + 3] / 255);
                  scleraRgba[idx] = localNoIris[s4];
                  scleraRgba[idx + 1] = localNoIris[s4 + 1];
                  scleraRgba[idx + 2] = localNoIris[s4 + 2];
                  scleraRgba[idx + 3] = Math.round(a * 255);
                  if (scleraMask[sp]) {
                    scSumX += gx;
                    scSumY += gy;
                    scCnt++;
                    if (gx < scX0) scX0 = gx;
                    if (gx > scX1) scX1 = gx;
                    if (gy < scY0) scY0 = gy;
                    if (gy > scY1) scY1 = gy;
                  }
                }

                // Iris output (decontaminated against local sclera)
                if (irisClipDil[sp] && scleraMask[sp] && headFull[idx + 3] >= 128) {
                  const d = localDiffHI[sp];
                  let a = 1;
                  if (!irisInner[sp]) {
                    // Compare the edge with adjacent iris ink so it doesn't carry the eye white.
                    let peak = Math.max(110, d);
                    for (const n of [sp - 1, sp + 1, sp - rw, sp + rw]) {
                      if (irisClipped[n] && Math.abs((n % rw) - x) <= 1) {
                        peak = Math.max(peak, localDiffHI[n]);
                      }
                    }
                    a = d > 16 ? d / peak : 0;
                  }
                  if (a > 0.03) {
                    let r = headFull[idx];
                    let g = headFull[idx + 1];
                    let b = headFull[idx + 2];
                    if (a > 0.06 && a < 0.96 && localNoIris[s4 + 3] >= 128) {
                      const inv = 1 - a;
                      r = clamp(Math.round((r - inv * localNoIris[s4]) / a), 0, 255);
                      g = clamp(Math.round((g - inv * localNoIris[s4 + 1]) / a), 0, 255);
                      b = clamp(Math.round((b - inv * localNoIris[s4 + 2]) / a), 0, 255);
                    }
                    irisRgba[idx] = r;
                    irisRgba[idx + 1] = g;
                    irisRgba[idx + 2] = b;
                    irisRgba[idx + 3] = Math.round(a * 255);
                  }
                }

                if (
                  localNoIris[s4 + 3] >= 128 &&
                  eyeSolidDil[sp] &&
                  (!scleraMask[sp] || lashDil[sp])
                ) {
                  // Removing the iris can bleach the adjoining one-pixel lash rim.
                  const rim = lashMask[sp] && irisClipDil[sp] && headFull[idx + 3] >= 128;
                  let a = rim ? 1 : strokeAlpha(localDiffIB[sp]);
                  if (scleraMask[sp]) {
                    const lum =
                      (localNoIris[s4] * 0.299 +
                        localNoIris[s4 + 1] * 0.587 +
                        localNoIris[s4 + 2] * 0.114) /
                      255;
                    a = clamp((0.68 - lum) / 0.3, 0, 1);
                  }
                  if (a > 0.03) {
                    let r = rim ? headFull[idx] : localNoIris[s4];
                    let g = rim ? headFull[idx + 1] : localNoIris[s4 + 1];
                    let b = rim ? headFull[idx + 2] : localNoIris[s4 + 2];
                    if (!scleraMask[sp] && a > 0.06 && a < 0.96 && headBlank[idx + 3] >= 128) {
                      const inv = 1 - a;
                      r = clamp(Math.round((r - inv * headBlank[idx]) / a), 0, 255);
                      g = clamp(Math.round((g - inv * headBlank[idx + 1]) / a), 0, 255);
                      b = clamp(Math.round((b - inv * headBlank[idx + 2]) / a), 0, 255);
                    }
                    lidRgba[idx] = r;
                    lidRgba[idx + 1] = g;
                    lidRgba[idx + 2] = b;
                    lidRgba[idx + 3] = Math.round(a * 255);
                  }
                }
              }
            }

            if (scCnt > 30) {
              eyeCenters[side] = {
                center: [Number((scSumX / scCnt).toFixed(1)), Number((scSumY / scCnt).toFixed(1))],
                radius: [
                  Number(Math.max(8, (scX1 - scX0 + 1) * 0.52).toFixed(1)),
                  Number(Math.max(6, (scY1 - scY0 + 1) * 0.52).toFixed(1)),
                ],
              };
            }

            // Split `irisRgba` glossy white specular highlights into `eyeHighlightL/R`!
            const hlMask = new Uint8Array(total);
            let hlCount = 0;
            let irisPxCount = 0;
            let hlX0 = width;
            let hlY0 = height;
            let hlX1 = 0;
            let hlY1 = 0;
            for (let y = 0; y < rh; y++) {
              const gy = y0 + y;
              const row = gy * width;
              for (let x = 0; x < rw; x++) {
                const gx = x0 + x;
                const sp = y * rw + x;
                if (!irisInner[sp]) continue;
                const gp = row + gx;
                const idx = gp * 4;
                if (irisRgba[idx + 3] < 210) continue;
                irisPxCount++;
                const r = irisRgba[idx];
                const g = irisRgba[idx + 1];
                const b = irisRgba[idx + 2];
                const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
                const mx = Math.max(r, g, b);
                const mn = Math.min(r, g, b);
                const sat = mx > 0 ? (mx - mn) / mx : 0;
                if (lum > 0.9 && sat < 0.12) {
                  hlMask[gp] = 1;
                  hlCount++;
                  if (gx < hlX0) hlX0 = gx;
                  if (gx > hlX1) hlX1 = gx;
                  if (gy < hlY0) hlY0 = gy;
                  if (gy > hlY1) hlY1 = gy;
                }
              }
            }

            let hlRgba: Uint8ClampedArray<ArrayBuffer> | null = null;
            if (hlCount >= 6 && hlCount <= irisPxCount * 0.36) {
              hlRgba = new Uint8ClampedArray(total * 4);
              // Exclude the translucent rim from the iris colors sampled for inpainting.
              const footprint = dilateMask(hlMask, width, height, 1);
              inpaintHoleRegion(
                irisRgba,
                footprint,
                width,
                height,
                hlX0 - 1,
                hlY0 - 1,
                hlX1 + 1,
                hlY1 + 1,
              );
              for (let gy = Math.max(1, hlY0 - 1); gy <= Math.min(height - 2, hlY1 + 1); gy++) {
                const row = gy * width;
                for (let gx = Math.max(1, hlX0 - 1); gx <= Math.min(width - 2, hlX1 + 1); gx++) {
                  const gp = row + gx;
                  if (!footprint[gp]) continue;
                  const idx = gp * 4;
                  const base = irisRgba[idx] + irisRgba[idx + 1] + irisRgba[idx + 2];
                  const observed = headFull[idx] + headFull[idx + 1] + headFull[idx + 2];
                  const a = hlMask[gp] ? 1 : (observed - base) / Math.max(1, 3 * 255 - base);
                  if (a <= 0.06) {
                    irisRgba.set(headFull.subarray(idx, idx + 3), idx);
                    continue;
                  }
                  for (let c = idx; c < idx + 3; c++) {
                    hlRgba[c] = (headFull[c] - (1 - a) * irisRgba[c]) / a;
                  }
                  hlRgba[idx + 3] = 255 * a;
                }
              }
            }

            // Separate lower eyelash rim ONLY when genuine non-skin lash-colored pixels exist below the eye!
            const lowerSplitY =
              scCnt > 30
                ? scY0 + (scY1 - scY0) * 0.62
                : (comp.y0 + comp.y1) * 0.5 + (comp.y1 - comp.y0) * 0.14;
            const lowerLidRgba = new Uint8ClampedArray(total * 4);
            const upperLidRgba = new Uint8ClampedArray(total * 4);
            let lowerLashDarkPx = 0;
            for (let y = 0; y < rh; y++) {
              const gy = y0 + y;
              const row = gy * width;
              for (let x = 0; x < rw; x++) {
                const gx = x0 + x;
                const sp = y * rw + x;
                const idx = (row + gx) * 4;
                const a = lidRgba[idx + 3];
                if (a === 0) continue;
                if (gy > lowerSplitY) {
                  lowerLidRgba[idx] = lidRgba[idx];
                  lowerLidRgba[idx + 1] = lidRgba[idx + 1];
                  lowerLidRgba[idx + 2] = lidRgba[idx + 2];
                  lowerLidRgba[idx + 3] = a;
                  const lum =
                    (lidRgba[idx] * 0.299 + lidRgba[idx + 1] * 0.587 + lidRgba[idx + 2] * 0.114) /
                    255;
                  if (a > 90 && localDiffIB[sp] > 20 && lum < faceSkinLum - 0.12) {
                    lowerLashDarkPx++;
                  }
                } else {
                  upperLidRgba[idx] = lidRgba[idx];
                  upperLidRgba[idx + 1] = lidRgba[idx + 1];
                  upperLidRgba[idx + 2] = lidRgba[idx + 2];
                  upperLidRgba[idx + 3] = a;
                }
              }
            }

            layers.push(
              {
                id: `eye_${idSuf}`,
                name: `${labelSide} Eye White`,
                role: eyeRole,
                rgba: scleraRgba,
                width,
                height,
              },
              {
                id: `iris_${idSuf}`,
                name: `${labelSide} Iris`,
                role: irisRole,
                rgba: irisRgba,
                width,
                height,
              },
            );
            if (hlRgba) {
              layers.push({
                id: `eye_highlight_${idSuf}`,
                name: `${labelSide} Eye Highlight`,
                role: side === 'L' ? 'eyeHighlightL' : 'eyeHighlightR',
                rgba: hlRgba,
                width,
                height,
              });
            }
            if (lowerLashDarkPx >= 14) {
              layers.push(
                {
                  id: `eyelid_lower_${idSuf}`,
                  name: `${labelSide} Lower Lashes`,
                  role: side === 'L' ? 'eyelidLowerL' : 'eyelidLowerR',
                  rgba: lowerLidRgba,
                  width,
                  height,
                },
                {
                  id: `eyelid_${idSuf}`,
                  name: `${labelSide} Upper Lashes`,
                  role: lidRole,
                  rgba: upperLidRgba,
                  width,
                  height,
                },
              );
            } else {
              layers.push({
                id: `eyelid_${idSuf}`,
                name: `${labelSide} Eyelashes`,
                role: lidRole,
                rgba: lidRgba,
                width,
                height,
              });
            }
            hasLayeredEyes = true;
            return;
          }
        }
      }
    }

    // Fallback when `headNoIris` wasn't supplied: emit clean solid single-layer eye.
    const eyeRgba = buildCleanDiffRgba({
      width,
      height,
      srcRgba: headFull,
      bgRgba: headBlank,
      diffField: diffHB,
      regionMask: compMaskOf(comp),
      bbox: [comp.x0, comp.y0, comp.x1, comp.y1],
      fillSolid: true,
    });
    layers.push({
      id: `eye_${idSuf}`,
      name: `${labelSide} Eye`,
      role: eyeRole,
      rgba: eyeRgba,
      width,
      height,
    });
  };

  extractEye('L', eyeLComp);
  extractEye('R', eyeRComp);

  // 5c. Extract Artist-Drawn Closed-Eye Arcs (`eyeClosedL`, `eyeClosedR`) from |headEyesClosed - headBlank|!
  //     Registers translation, normalizes minor exposure offset, rejects transparent holes, and
  //     compares against `headFull` so an unchanged open-eye render NEVER disables blinking!
  let hasClosedEyeLayers = false;
  if (headEyesClosed && headEyesClosed.length === total * 4) {
    const regC = alignVariantToReference(
      headEyesClosed,
      headBlank,
      width,
      height,
      eyeIgnoreMask,
      8,
    );
    const offC = estimateSkinColorOffset(regC.aligned, headBlank, interior, rawMask, total);
    if (Math.hypot(offC.dr, offC.dg, offC.db) <= 42) {
      const closedNorm = new Uint8ClampedArray(total * 4);
      const diffCB = new Float32Array(total);
      let cbChanged = 0;
      for (let i = 0; i < total; i++) {
        const idx = i * 4;
        const a = regC.aligned[idx + 3];
        if (a < 128) continue;
        const nr = clamp(Math.round(regC.aligned[idx] - offC.dr), 0, 255);
        const ng = clamp(Math.round(regC.aligned[idx + 1] - offC.dg), 0, 255);
        const nb = clamp(Math.round(regC.aligned[idx + 2] - offC.db), 0, 255);
        closedNorm[idx] = nr;
        closedNorm[idx + 1] = ng;
        closedNorm[idx + 2] = nb;
        closedNorm[idx + 3] = a;
        if (!interior[i] || headBlank[idx + 3] < 128) continue;
        const d = Math.hypot(nr - headBlank[idx], ng - headBlank[idx + 1], nb - headBlank[idx + 2]);
        diffCB[i] = d;
        if (d > 20) cbChanged++;
      }
      // Reject drifted closed-eye renders safely without hurting the rest of the model!
      if (cbChanged >= 60 && cbChanged / interiorCount <= 0.28) {
        const pendingClosed: ExtractedRgbaLayer[] = [];
        for (const [side, comp, browComp] of [
          ['L', eyeLComp, browLComp],
          ['R', eyeRComp, browRComp],
        ] as const) {
          const idSuf = side === 'L' ? 'l' : 'r';
          const labelSide = side === 'L' ? 'Left' : 'Right';
          const role: Leaf2DLayerRole = side === 'L' ? 'eyeClosedL' : 'eyeClosedR';
          const cx0 = Math.max(0, comp.x0 - 12);
          const cx1 = Math.min(width - 1, comp.x1 + 12);
          // Keep strictly below the eyebrow so closed-eye extraction never captures brow strokes!
          const browFloor = browComp ? Math.round(browComp.y1 + 4) : Math.max(0, comp.y0 - 6);
          const cy0 = Math.max(browFloor, comp.y0 - 6);
          const cy1 = Math.min(height - 1, comp.y1 + 12);
          const winArea = Math.max(1, (cx1 - cx0 + 1) * (cy1 - cy0 + 1));
          const cRaw = new Uint8Array(total);
          let cCount = 0;
          let holeCnt = 0;
          let validWin = 0;
          let changedVsFull = 0;
          let eyeCorePx = 0;
          let openScleraPx = 0;
          let closedScleraPx = 0;
          let cMinY = height;
          let cMaxY = -1;
          for (let y = cy0; y <= cy1; y++) {
            const row = y * width;
            for (let x = cx0; x <= cx1; x++) {
              const gp = row + x;
              if (!interior[gp]) continue;
              validWin++;
              const idx = gp * 4;
              if (closedNorm[idx + 3] < 128) {
                holeCnt++;
                continue;
              }
              if (diffCB[gp] > 16) {
                if (diffCB[gp] > 40) cRaw[gp] = 1;
                cCount++;
                if (y < cMinY) cMinY = y;
                if (y > cMaxY) cMaxY = y;
                const cr = closedNorm[idx];
                const cg = closedNorm[idx + 1];
                const cb = closedNorm[idx + 2];
                const cLum = (cr * 0.299 + cg * 0.587 + cb * 0.114) / 255;
                const cMax = Math.max(cr, cg, cb);
                const cMin = Math.min(cr, cg, cb);
                const cSat = cMax > 0 ? (cMax - cMin) / cMax : 0;
                if (cLum > 0.84 && cSat < 0.12) closedScleraPx++;
              }
              if (labels[gp] === comp.id && rawMask[gp]) {
                eyeCorePx++;
                const fr = headFull[idx];
                const fg = headFull[idx + 1];
                const fb = headFull[idx + 2];
                const fLum = (fr * 0.299 + fg * 0.587 + fb * 0.114) / 255;
                const fMax = Math.max(fr, fg, fb);
                const fMin = Math.min(fr, fg, fb);
                const fSat = fMax > 0 ? (fMax - fMin) / fMax : 0;
                if (fLum > 0.84 && fSat < 0.12) openScleraPx++;
                const dFull = Math.hypot(
                  closedNorm[idx] - fr,
                  closedNorm[idx + 1] - fg,
                  closedNorm[idx + 2] - fb,
                );
                if (dFull > 18) changedVsFull++;
              }
            }
          }
          // Reject incomplete holes, unchanged neutral eyes, window blobs, AND shifted/recolored
          // OPEN eyes (which still retain open white sclera and full open-eye height instead of a
          // collapsed closed-lid stroke!).
          const openEyeH = Math.max(8, comp.y1 - comp.y0 + 1);
          const closedH = cMaxY >= cMinY ? cMaxY - cMinY + 1 : 0;
          const stillHasOpenSclera =
            openScleraPx >= 20 && closedScleraPx > Math.max(10, openScleraPx * 0.35);
          const stillFullOpenShape =
            closedH >= openEyeH * 0.85 && eyeCorePx > 30 && cCount >= eyeCorePx * 0.82;
          const hasHole = validWin > 0 && holeCnt / validWin > 0.08;
          const isUnchangedEye = eyeCorePx > 20 && changedVsFull / eyeCorePx < 0.22;
          const isWindowBlob = cCount / winArea > 0.62;
          if (
            cCount >= 24 &&
            !hasHole &&
            !isUnchangedEye &&
            !isWindowBlob &&
            !stillHasOpenSclera &&
            !stillFullOpenShape
          ) {
            // Keep the closed lash and nearby crease, excluding remnants of the open eyelid.
            const arc = findComponents(cRaw, width, height, 12).components[0];
            if (!arc) continue;
            const margin = Math.round(openEyeH * 0.1);
            const closedRgba = buildCleanDiffRgba({
              width,
              height,
              srcRgba: closedNorm,
              bgRgba: headBlank,
              diffField: diffCB,
              regionMask: cRaw,
              bbox: [cx0, arc.y0 - margin, cx1, arc.y1 + margin],
              fillSolid: false,
            });
            pendingClosed.push({
              id: `eye_closed_${idSuf}`,
              name: `${labelSide} Closed Eye`,
              role,
              rgba: closedRgba,
              width,
              height,
            });
          }
        }
        if (pendingClosed.length === 2) {
          layers.push(...pendingClosed);
          hasClosedEyeLayers = true;
        }
      }
    }
  }

  // 6. Extract eyebrows.
  if (browLComp) {
    layers.push({
      id: 'brow_l',
      name: 'Left Eyebrow',
      role: 'browL',
      rgba: buildCleanDiffRgba({
        width,
        height,
        srcRgba: headFull,
        bgRgba: headBlank,
        diffField: diffHB,
        regionMask: compMaskOf(browLComp),
        bbox: [browLComp.x0, browLComp.y0, browLComp.x1, browLComp.y1],
        fillSolid: false,
      }),
      width,
      height,
    });
  }
  if (browRComp) {
    layers.push({
      id: 'brow_r',
      name: 'Right Eyebrow',
      role: 'browR',
      rgba: buildCleanDiffRgba({
        width,
        height,
        srcRgba: headFull,
        bgRgba: headBlank,
        diffField: diffHB,
        regionMask: compMaskOf(browRComp),
        bbox: [browRComp.x0, browRComp.y0, browRComp.x1, browRComp.y1],
        fillSolid: false,
      }),
      width,
      height,
    });
  }

  // 7. Extract Closed Mouth (`mouth`)!
  let mouthCenter: Vec2 = [
    Number(faceCx.toFixed(1)),
    Number((eyeY + (headGeo.chinY - eyeY) * 0.56).toFixed(1)),
  ];
  let mouthRadius: Vec2 = [
    Number(Math.max(10, eyeSpan * 0.22).toFixed(1)),
    Number(Math.max(7, eyeSpan * 0.14).toFixed(1)),
  ];

  if (mouthComp) {
    mouthCenter = [Number(mouthComp.cx.toFixed(1)), Number(mouthComp.cy.toFixed(1))];
    mouthRadius = [
      Number(Math.max(10, (mouthComp.x1 - mouthComp.x0 + 1) * 0.54).toFixed(1)),
      Number(Math.max(7, (mouthComp.x1 - mouthComp.x0 + 1) * 0.34).toFixed(1)),
    ];
    layers.push({
      id: 'mouth',
      name: 'Closed Mouth',
      role: 'mouth',
      rgba: buildCleanDiffRgba({
        width,
        height,
        srcRgba: headFull,
        bgRgba: headBlank,
        diffField: diffHB,
        regionMask: compMaskOf(mouthComp),
        bbox: [mouthComp.x0, mouthComp.y0, mouthComp.x1, mouthComp.y1],
        fillSolid: false,
        coreThreshold: 16,
      }),
      width,
      height,
    });
  }

  // 8. Extract Real AI-Drawn Open Mouth (`mouthOpen`) from |headMouthOpen - headBlank| inside Mouth ROI!
  //    Normalizes minor exposure shift, registers translation, rejects transparent holes, unchanged
  //    neutral smiles, window-filling blobs, lipstick-as-tongue, and unshipped fang erasure!
  let hasOpenMouthLayer = false;
  if (headMouthOpen && headMouthOpen.length === total * 4) {
    const mx0 = Math.max(0, Math.floor(faceCx - eyeSpan * 0.44));
    const mx1 = Math.min(width - 1, Math.ceil(faceCx + eyeSpan * 0.44));
    const my0 = Math.max(0, Math.floor(mouthMinY));
    // A pointed chin can put the estimated cutoff across the lower lip of an open smile.
    const smileBottom = mouthComp
      ? Math.min(headGeo.neckY - 4, mouthComp.cy + (mouthComp.x1 - mouthComp.x0 + 1) * 0.7)
      : 0;
    const my1 = Math.min(
      height - 1,
      Math.ceil(Math.max(smileBottom, Math.min(headGeo.chinY - 4, eyeY + eyeSpan * 1.02))),
    );
    const mouthIgnoreMask = new Uint8Array(total);
    for (let y = my0; y <= my1; y++) {
      const row = y * width;
      for (let x = mx0; x <= mx1; x++) mouthIgnoreMask[row + x] = 1;
    }
    const regM = alignVariantToReference(
      headMouthOpen,
      headBlank,
      width,
      height,
      mouthIgnoreMask,
      8,
    );
    const offM = estimateSkinColorOffset(regM.aligned, headBlank, interior, rawMask, total);
    if (Math.hypot(offM.dr, offM.dg, offM.db) <= 42) {
      const mouthNorm = new Uint8ClampedArray(total * 4);
      const diffMB = new Float32Array(total);
      const moRaw = new Uint8Array(total);
      let holeCnt = 0;
      let validWin = 0;
      let changedVsFull = 0;
      const winW = Math.max(1, mx1 - mx0 + 1);
      const winH = Math.max(1, my1 - my0 + 1);

      for (let y = my0; y <= my1; y++) {
        const row = y * width;
        for (let x = mx0; x <= mx1; x++) {
          const gp = row + x;
          if (!interior[gp]) continue;
          validWin++;
          const idx = gp * 4;
          const a = regM.aligned[idx + 3];
          if (a < 128 || headBlank[idx + 3] < 128) {
            holeCnt++;
            continue;
          }
          const nr = clamp(Math.round(regM.aligned[idx] - offM.dr), 0, 255);
          const ng = clamp(Math.round(regM.aligned[idx + 1] - offM.dg), 0, 255);
          const nb = clamp(Math.round(regM.aligned[idx + 2] - offM.db), 0, 255);
          mouthNorm[idx] = nr;
          mouthNorm[idx + 1] = ng;
          mouthNorm[idx + 2] = nb;
          mouthNorm[idx + 3] = a;
          const d = Math.hypot(
            nr - headBlank[idx],
            ng - headBlank[idx + 1],
            nb - headBlank[idx + 2],
          );
          diffMB[gp] = d;
          if (d > 18) moRaw[gp] = 1;
          if (headFull[idx + 3] >= 128) {
            const dFull = Math.hypot(
              nr - headFull[idx],
              ng - headFull[idx + 1],
              nb - headFull[idx + 2],
            );
            if (dFull > 18) changedVsFull++;
          }
        }
      }
      const moDil = dilateMask(moRaw, width, height, 2);
      const moComps = findComponents(moDil, width, height, Math.max(40, minPartPx));
      // Require spatial agreement with the neutral mouth (when available) so a stray cheek mark
      // or artifact elsewhere in the search window can NEVER hijack lip-sync!
      const matchingMoComps = mouthComp
        ? moComps.components.filter((c) => {
            const padX = Math.max(6, Math.round((mouthComp.x1 - mouthComp.x0 + 1) * 0.25));
            const padY = Math.max(6, Math.round((mouthComp.y1 - mouthComp.y0 + 1) * 0.7));
            return (
              c.x1 >= mouthComp.x0 - padX &&
              c.x0 <= mouthComp.x1 + padX &&
              c.y1 >= mouthComp.y0 - padY &&
              c.y0 <= mouthComp.y1 + padY
            );
          })
        : moComps.components.filter((c) => Math.abs(c.cx - faceCx) <= eyeSpan * 0.35);
      const bestMo = matchingMoComps[0];
      let compChangedVsFull = 0;
      if (bestMo) {
        for (let y = bestMo.y0; y <= bestMo.y1; y++) {
          const row = y * width;
          for (let x = bestMo.x0; x <= bestMo.x1; x++) {
            const gp = row + x;
            if (moComps.labels[gp] !== bestMo.id) continue;
            const idx = gp * 4;
            if (mouthNorm[idx + 3] < 128 || headFull[idx + 3] < 128) continue;
            const dFull = Math.hypot(
              mouthNorm[idx] - headFull[idx],
              mouthNorm[idx + 1] - headFull[idx + 1],
              mouthNorm[idx + 2] - headFull[idx + 2],
            );
            if (dFull > 18) compChangedVsFull++;
          }
        }
      }
      const hasHole = validWin > 0 && holeCnt / validWin > 0.08;
      const minFullChange = Math.max(24, Math.round((mouthComp?.count ?? 20) * 0.45));
      const isWindowBlob =
        bestMo != null &&
        (bestMo.count / Math.max(1, winW * winH) > 0.65 ||
          (bestMo.x0 <= mx0 + 2 ? 1 : 0) +
            (bestMo.x1 >= mx1 - 2 ? 1 : 0) +
            (bestMo.y0 <= my0 + 2 ? 1 : 0) +
            (bestMo.y1 >= my1 - 2 ? 1 : 0) >=
            3);
      const hasOpenGeometry =
        bestMo != null &&
        bestMo.y1 - bestMo.y0 + 1 >=
          Math.max(7, mouthComp ? (mouthComp.y1 - mouthComp.y0 + 1) * 1.15 : 7);

      if (
        bestMo &&
        !hasHole &&
        !isWindowBlob &&
        compChangedVsFull >= minFullChange &&
        changedVsFull >= minFullChange &&
        hasOpenGeometry
      ) {
        const moMask = new Uint8Array(total);
        for (let i = 0; i < total; i++) {
          if (moComps.labels[i] === bestMo.id && moRaw[i]) moMask[i] = 1;
        }
        const mouthOpenRgba = buildCleanDiffRgba({
          width,
          height,
          srcRgba: mouthNorm,
          bgRgba: headBlank,
          diffField: diffMB,
          regionMask: moMask,
          bbox: [bestMo.x0, bestMo.y0, bestMo.x1, bestMo.y1],
          fillSolid: true,
          coreThreshold: 18,
        });
        mouthCenter = [
          Number(bestMo.cx.toFixed(1)),
          Number((mouthComp ? mouthComp.cy * 0.45 + bestMo.cy * 0.55 : bestMo.cy).toFixed(1)),
        ];
        mouthRadius = [
          Number(Math.max(10, (bestMo.x1 - bestMo.x0 + 1) * 0.52).toFixed(1)),
          Number(Math.max(8, (bestMo.y1 - bestMo.y0 + 1) * 0.52).toFixed(1)),
        ];

        // Attempt 4-layer stencil-clipped AIUEO mouth split (`mouthCavity` -> `mouthTongue` + `mouthTeeth` + `mouthOpen` lip rim).
        // Strictly separate outer pink lipstick rim from an interior tongue AND decide which sublayers
        // meet export thresholds BEFORE removing their pixels from `cavityRgba`!
        const moFilled = fillMaskHoles(moMask, width, height);
        const moInterior = erodeMask(moFilled, width, height, 2);
        const midMoY = (bestMo.y0 + bestMo.y1) * 0.5;
        const teethMask = new Uint8Array(total);
        const pinkAllMask = new Uint8Array(total);
        const pinkInteriorMask = new Uint8Array(total);
        let teethCount = 0;
        let cavityCount = 0;
        let cavRSum = 0;
        let cavGSum = 0;
        let cavBSum = 0;
        let cavColorCount = 0;

        const whiteInteriorMask = new Uint8Array(total);
        for (let y = bestMo.y0; y <= bestMo.y1; y++) {
          const row = y * width;
          for (let x = bestMo.x0; x <= bestMo.x1; x++) {
            const gp = row + x;
            if (!moFilled[gp]) continue;
            const idx = gp * 4;
            const r = mouthNorm[idx];
            const g = mouthNorm[idx + 1];
            const b = mouthNorm[idx + 2];
            const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
            const mx = Math.max(r, g, b);
            const mn = Math.min(r, g, b);
            const sat = mx > 0 ? (mx - mn) / mx : 0;
            const isPink = r - g > 24 && lum > 0.48;
            if (isPink) pinkAllMask[gp] = 1;
            if (!moInterior[gp]) continue;
            cavityCount++;
            if (lum > 0.74 && sat < 0.24) {
              whiteInteriorMask[gp] = 1;
              if (lum > 0.78 && sat < 0.22 && y <= midMoY + 4) {
                teethMask[gp] = 1;
                teethCount++;
              }
            } else if (isPink && y >= midMoY - 4) {
              pinkInteriorMask[gp] = 1;
            } else {
              cavRSum += r;
              cavGSum += g;
              cavBSum += b;
              cavColorCount++;
            }
          }
        }

        // Grow each upper-tooth seed downward through connected white pixels so a long canine/fang
        // stays intact on `mouthTeeth` instead of being sliced in half at `midMoY + 4`!
        if (teethCount > 0) {
          const tq = new Int32Array(total);
          let tqh = 0;
          let tqt = 0;
          for (let y = bestMo.y0; y <= bestMo.y1; y++) {
            const row = y * width;
            for (let x = bestMo.x0; x <= bestMo.x1; x++) {
              if (teethMask[row + x]) tq[tqt++] = row + x;
            }
          }
          while (tqh < tqt) {
            const p = tq[tqh++];
            const px = p % width;
            const py = (p - px) / width;
            const nbs = [
              px > bestMo.x0 ? p - 1 : -1,
              px < bestMo.x1 ? p + 1 : -1,
              py > bestMo.y0 ? p - width : -1,
              py < bestMo.y1 ? p + width : -1,
            ];
            for (let k = 0; k < 4; k++) {
              const np = nbs[k];
              if (np < 0 || teethMask[np] || !whiteInteriorMask[np]) continue;
              teethMask[np] = 1;
              teethCount++;
              tq[tqt++] = np;
            }
          }
        }

        // Exclude exterior-connected lipstick rim pixels from tongue candidates:
        // flood from the outer rim (`!moInterior`), stepping across dark outer lip outline pixels
        // (`lum < 0.42`) so a pink lipstick ring enclosed by a dark lip outline is recognized as
        // lipstick rim (NOT a tongue)!
        const exteriorLipMask = new Uint8Array(total);
        {
          const outlineBorder = new Uint8Array(total);
          const oq = new Int32Array(total);
          let oqh = 0;
          let oqt = 0;
          for (let y = bestMo.y0; y <= bestMo.y1; y++) {
            const row = y * width;
            for (let x = bestMo.x0; x <= bestMo.x1; x++) {
              const gp = row + x;
              if (moFilled[gp] && !moInterior[gp]) {
                outlineBorder[gp] = 1;
                oq[oqt++] = gp;
              }
            }
          }
          while (oqh < oqt) {
            const p = oq[oqh++];
            const px = p % width;
            const py = (p - px) / width;
            const nbs = [
              px > bestMo.x0 ? p - 1 : -1,
              px < bestMo.x1 ? p + 1 : -1,
              py > bestMo.y0 ? p - width : -1,
              py < bestMo.y1 ? p + width : -1,
            ];
            for (let k = 0; k < 4; k++) {
              const np = nbs[k];
              if (np < 0 || outlineBorder[np] || !moFilled[np]) continue;
              const nIdx = np * 4;
              const lum =
                (mouthNorm[nIdx] * 0.299 +
                  mouthNorm[nIdx + 1] * 0.587 +
                  mouthNorm[nIdx + 2] * 0.114) /
                255;
              if (lum < 0.38) {
                outlineBorder[np] = 1;
                oq[oqt++] = np;
              }
            }
          }

          const q = new Int32Array(total);
          let qh = 0;
          let qt = 0;
          for (let y = bestMo.y0; y <= bestMo.y1; y++) {
            const row = y * width;
            for (let x = bestMo.x0; x <= bestMo.x1; x++) {
              const gp = row + x;
              if (!pinkAllMask[gp]) continue;
              const touchesOutline =
                !moInterior[gp] ||
                (x > bestMo.x0 && outlineBorder[gp - 1]) ||
                (x < bestMo.x1 && outlineBorder[gp + 1]) ||
                (y > bestMo.y0 && outlineBorder[gp - width]) ||
                (y < bestMo.y1 && outlineBorder[gp + width]);
              // Pink pixels along the upper lip or touching the outer lip border belong to lipstick.
              if (touchesOutline || y < midMoY - 3) {
                exteriorLipMask[gp] = 1;
                q[qt++] = gp;
              }
            }
          }
          while (qh < qt) {
            const p = q[qh++];
            const px = p % width;
            const py = (p - px) / width;
            const nbs = [
              px > bestMo.x0 ? p - 1 : -1,
              px < bestMo.x1 ? p + 1 : -1,
              py > bestMo.y0 ? p - width : -1,
              py < bestMo.y1 ? p + width : -1,
            ];
            for (let k = 0; k < 4; k++) {
              const np = nbs[k];
              if (np < 0 || exteriorLipMask[np] || !pinkAllMask[np]) continue;
              exteriorLipMask[np] = 1;
              q[qt++] = np;
            }
          }
        }

        const tongueMask = new Uint8Array(total);
        let tongueCount = 0;
        for (let y = bestMo.y0; y <= bestMo.y1; y++) {
          const row = y * width;
          for (let x = bestMo.x0; x <= bestMo.x1; x++) {
            const gp = row + x;
            if (pinkInteriorMask[gp] && !exteriorLipMask[gp]) {
              tongueMask[gp] = 1;
              tongueCount++;
            }
          }
        }

        const emitTeeth = teethCount >= 12;
        const emitTongue = tongueCount >= 24;

        if (cavityCount >= 60 && (emitTeeth || emitTongue)) {
          const cavR = cavColorCount > 8 ? Math.round(cavRSum / cavColorCount) : 138;
          const cavG = cavColorCount > 8 ? Math.round(cavGSum / cavColorCount) : 56;
          const cavB = cavColorCount > 8 ? Math.round(cavBSum / cavColorCount) : 64;

          const cavityRgba = new Uint8ClampedArray(total * 4);
          const tongueRgba = new Uint8ClampedArray(total * 4);
          const teethRgba = new Uint8ClampedArray(total * 4);
          const lipRimRgba = new Uint8ClampedArray(total * 4);
          const cavFillMask = dilateMask(moInterior, width, height, 1);

          for (let y = Math.max(0, bestMo.y0 - 3); y <= Math.min(height - 1, bestMo.y1 + 3); y++) {
            const row = y * width;
            for (let x = Math.max(0, bestMo.x0 - 3); x <= Math.min(width - 1, bestMo.x1 + 3); x++) {
              const gp = row + x;
              const idx = gp * 4;
              const a = mouthOpenRgba[idx + 3];
              if (a === 0) continue;

              const isLipPixel = !moInterior[gp] || exteriorLipMask[gp];
              if (cavFillMask[gp] && !exteriorLipMask[gp]) {
                // Only erase pixels from `cavityRgba` for sublayers that actually meet export thresholds!
                const isSub = (emitTeeth && teethMask[gp]) || (emitTongue && tongueMask[gp]);
                cavityRgba[idx] = isSub ? cavR : mouthOpenRgba[idx];
                cavityRgba[idx + 1] = isSub ? cavG : mouthOpenRgba[idx + 1];
                cavityRgba[idx + 2] = isSub ? cavB : mouthOpenRgba[idx + 2];
                cavityRgba[idx + 3] = moInterior[gp] ? 255 : Math.min(a, 180);
              }
              if (emitTongue && tongueMask[gp]) {
                tongueRgba[idx] = mouthOpenRgba[idx];
                tongueRgba[idx + 1] = mouthOpenRgba[idx + 1];
                tongueRgba[idx + 2] = mouthOpenRgba[idx + 2];
                tongueRgba[idx + 3] = 255;
              }
              if (emitTeeth && teethMask[gp]) {
                teethRgba[idx] = mouthOpenRgba[idx];
                teethRgba[idx + 1] = mouthOpenRgba[idx + 1];
                teethRgba[idx + 2] = mouthOpenRgba[idx + 2];
                teethRgba[idx + 3] = 255;
              }
              if (isLipPixel) {
                lipRimRgba[idx] = mouthOpenRgba[idx];
                lipRimRgba[idx + 1] = mouthOpenRgba[idx + 1];
                lipRimRgba[idx + 2] = mouthOpenRgba[idx + 2];
                lipRimRgba[idx + 3] = a;
              }
            }
          }

          layers.push({
            id: 'mouth_cavity',
            name: 'Mouth Cavity',
            role: 'mouthCavity',
            rgba: cavityRgba,
            width,
            height,
          });
          if (emitTongue) {
            layers.push({
              id: 'mouth_tongue',
              name: 'Mouth Tongue',
              role: 'mouthTongue',
              rgba: tongueRgba,
              width,
              height,
            });
          }
          if (emitTeeth) {
            layers.push({
              id: 'mouth_teeth',
              name: 'Mouth Teeth',
              role: 'mouthTeeth',
              rgba: teethRgba,
              width,
              height,
            });
          }
          layers.push({
            id: 'mouth_open',
            name: 'Open Mouth Lips',
            role: 'mouthOpen',
            rgba: lipRimRgba,
            width,
            height,
          });
        } else {
          layers.push({
            id: 'mouth_open',
            name: 'Open Mouth',
            role: 'mouthOpen',
            rgba: mouthOpenRgba,
            width,
            height,
          });
        }
        hasOpenMouthLayer = true;
      }
    }
  }

  // 9. Synthesize 100% pixel-exact landmarks from the real extracted masks!
  const headW = Math.max(headSpanX, eyeSpan * 2.15);
  const headH = Math.max(headGeo.chinY - headGeo.by0, headW * 1.05);
  const browLCenter: Vec2 = browLComp
    ? [Number(browLComp.cx.toFixed(1)), Number(browLComp.cy.toFixed(1))]
    : [eyeCenters.L.center[0], eyeCenters.L.center[1] - eyeCenters.L.radius[1] * 1.45];
  const browRCenter: Vec2 = browRComp
    ? [Number(browRComp.cx.toFixed(1)), Number(browRComp.cy.toFixed(1))]
    : [eyeCenters.R.center[0], eyeCenters.R.center[1] - eyeCenters.R.radius[1] * 1.45];
  const browLRad: Vec2 = browLComp
    ? [
        Number(Math.max(10, (browLComp.x1 - browLComp.x0 + 1) * 0.52).toFixed(1)),
        Number(Math.max(6, (browLComp.y1 - browLComp.y0 + 1) * 0.65).toFixed(1)),
      ]
    : [eyeCenters.L.radius[0] * 0.95, eyeCenters.L.radius[1] * 0.55];
  const browRRad: Vec2 = browRComp
    ? [
        Number(Math.max(10, (browRComp.x1 - browRComp.x0 + 1) * 0.52).toFixed(1)),
        Number(Math.max(6, (browRComp.y1 - browRComp.y0 + 1) * 0.65).toFixed(1)),
      ]
    : [eyeCenters.R.radius[0] * 0.95, eyeCenters.R.radius[1] * 0.55];

  const landmarks: DetectedFacialLandmarks = {
    eyeL: { center: eyeCenters.L.center, radius: eyeCenters.L.radius, rotation: 0 },
    eyeR: { center: eyeCenters.R.center, radius: eyeCenters.R.radius, rotation: 0 },
    browL: { center: browLCenter, radius: browLRad },
    browR: { center: browRCenter, radius: browRRad },
    mouth: { center: mouthCenter, radius: mouthRadius, rotation: 0 },
    cheekL: {
      center: [
        Number((eyeCenters.L.center[0] - eyeCenters.L.radius[0] * 0.1).toFixed(1)),
        Number((eyeCenters.L.center[1] + eyeCenters.L.radius[1] * 1.28).toFixed(1)),
      ],
      radius: [eyeCenters.L.radius[0] * 0.68, eyeCenters.L.radius[1] * 0.55],
    },
    cheekR: {
      center: [
        Number((eyeCenters.R.center[0] + eyeCenters.R.radius[0] * 0.1).toFixed(1)),
        Number((eyeCenters.R.center[1] + eyeCenters.R.radius[1] * 1.28).toFixed(1)),
      ],
      radius: [eyeCenters.R.radius[0] * 0.68, eyeCenters.R.radius[1] * 0.55],
    },
    headCenter: [Number(faceCx.toFixed(1)), Number((headGeo.by0 + headH * 0.52).toFixed(1))],
    headRadius: [Number((headW * 0.52).toFixed(1)), Number((headH * 0.52).toFixed(1))],
    neck: [Number(faceCx.toFixed(1)), Number(headGeo.neckY.toFixed(1))],
    chinY: Number(headGeo.chinY.toFixed(1)),
    confidence: 'mediapipe',
  };

  return {
    layers,
    landmarks,
    alignedHeadBlank: headBlank,
    hasLayeredEyes,
    hasClosedEyeLayers,
    hasOpenMouthLayer,
  };
}

function smoothstep01(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Multi-pass harmonic diffusion inpainter for small removed interior holes (such as eye specular
 * highlights inside an iris, or the small anime nose dot on a face base) so the underlying layer
 * stays 100% seamless when the foreground micro-layer shifts dynamically!
 */
function inpaintHoleRegion(
  rgba: Uint8ClampedArray,
  holeMask: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  passes = 14,
): boolean {
  const bx0 = Math.max(1, x0);
  const by0 = Math.max(1, y0);
  const bx1 = Math.min(width - 2, x1);
  const by1 = Math.min(height - 2, y1);
  const known = new Uint8Array(holeMask.length);
  for (let y = Math.max(0, by0 - 2); y <= Math.min(height - 1, by1 + 2); y++) {
    const row = y * width;
    for (let x = Math.max(0, bx0 - 2); x <= Math.min(width - 1, bx1 + 2); x++) {
      const p = row + x;
      if (!holeMask[p] && rgba[p * 4 + 3] > 180) known[p] = 1;
    }
  }
  const nextKnown = new Uint8Array(known);
  const tmpR = new Float32Array(width * height);
  const tmpG = new Float32Array(width * height);
  const tmpB = new Float32Array(width * height);
  // Ensure enough propagation passes to reach the center of any bounded hole (not capped at 14!).
  const maxDim = Math.max(bx1 - bx0 + 1, by1 - by0 + 1);
  const totalPasses = Math.max(passes, maxDim + 6);
  let remaining = 0;
  for (let y = by0; y <= by1; y++) {
    const row = y * width;
    for (let x = bx0; x <= bx1; x++) {
      if (holeMask[row + x] && !known[row + x]) remaining++;
    }
  }
  let extraSmooth = 0;
  for (let pass = 0; pass < totalPasses; pass++) {
    let updated = false;
    let newlyFilled = 0;
    for (let y = by0; y <= by1; y++) {
      const row = y * width;
      for (let x = bx0; x <= bx1; x++) {
        const p = row + x;
        if (!holeMask[p]) continue;
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let cnt = 0;
        for (const np of [
          p - 1,
          p + 1,
          p - width,
          p + width,
          p - width - 1,
          p - width + 1,
          p + width - 1,
          p + width + 1,
        ]) {
          if (known[np]) {
            const ni = np * 4;
            rSum += rgba[ni];
            gSum += rgba[ni + 1];
            bSum += rgba[ni + 2];
            cnt++;
          }
        }
        if (cnt > 0) {
          tmpR[p] = rSum / cnt;
          tmpG[p] = gSum / cnt;
          tmpB[p] = bSum / cnt;
          if (!known[p]) newlyFilled++;
          nextKnown[p] = 1;
          updated = true;
        }
      }
    }
    if (!updated) break;
    for (let y = by0; y <= by1; y++) {
      const row = y * width;
      for (let x = bx0; x <= bx1; x++) {
        const p = row + x;
        if (!holeMask[p] || !nextKnown[p]) continue;
        const idx = p * 4;
        rgba[idx] = Math.round(tmpR[p]);
        rgba[idx + 1] = Math.round(tmpG[p]);
        rgba[idx + 2] = Math.round(tmpB[p]);
        // Preserve existing translucent watercolor skin alpha rather than forcing opaque 255.
        rgba[idx + 3] = rgba[idx + 3] > 0 ? rgba[idx + 3] : 255;
        known[p] = 1;
      }
    }
    remaining = Math.max(0, remaining - newlyFilled);
    if (remaining === 0) {
      extraSmooth++;
      if (extraSmooth >= 4) break;
    }
  }
  return remaining === 0;
}

/**
 * Computes pixel-level neutral-pose reconstruction fidelity (0..100) between the original
 * character reference and the alpha-composited decomposed layers across all opaque foreground pixels.
 */
export function computeReconstructionFidelity(
  referenceRgba: Uint8ClampedArray,
  compositeRgba: Uint8ClampedArray,
  width: number,
  height: number,
): number {
  const total = width * height;
  if (referenceRgba.length !== total * 4 || compositeRgba.length !== total * 4) return 0;
  let fgCount = 0;
  let errorSum = 0;
  for (let i = 0; i < total; i++) {
    const idx = i * 4;
    const ra = referenceRgba[idx + 3];
    const ca = compositeRgba[idx + 3];
    if (ra === 0 && ca === 0) continue;
    fgCount++;
    // Continuous premultiplied RGB + alpha loss (zero artificial step jump across any alpha threshold!).
    const raN = ra / 255;
    const caN = ca / 255;
    const da = Math.abs(raN - caN);
    const pr = Math.abs(referenceRgba[idx] * raN - compositeRgba[idx] * caN);
    const pg = Math.abs(referenceRgba[idx + 1] * raN - compositeRgba[idx + 1] * caN);
    const pb = Math.abs(referenceRgba[idx + 2] * raN - compositeRgba[idx + 2] * caN);
    errorSum += Math.min(1, (pr + pg + pb) / (3 * 90) + da * 0.6);
  }
  if (fgCount === 0) return 0;
  return Number(clamp((1 - errorSum / fgCount) * 100, 0, 100).toFixed(1));
}

/** Keep the portrait's air gaps, with overlap under the face and outfit for head turns. */
export function constrainBackHairToPortrait(
  back: Uint8ClampedArray<ArrayBuffer>,
  portrait: Uint8ClampedArray,
  covers: Uint8ClampedArray[],
  width: number,
  height: number,
  landmarks: DetectedFacialLandmarks,
): Uint8ClampedArray<ArrayBuffer> {
  const total = width * height;
  const covered = new Uint8Array(total);
  for (const layer of covers) {
    for (let p = 0; p < total; p++) {
      if (layer[p * 4 + 3] > 100) covered[p] = 1;
    }
  }
  const visible = new Uint8Array(total);
  let opaque = 0;
  let exposed = 0;
  let matches = 0;
  let background = 0;
  for (let p = 0; p < total; p++) {
    const i = p * 4;
    if (portrait[i + 3] < 16) background++;
    if (back[i + 3] < 16) continue;
    opaque++;
    if (covered[p] || portrait[i + 3] < 16) continue;
    visible[p] = 1;
    if (back[i + 3] < 210 || portrait[i + 3] < 210) continue;
    exposed++;
    const diff =
      Math.abs(back[i] - portrait[i]) +
      Math.abs(back[i + 1] - portrait[i + 1]) +
      Math.abs(back[i + 2] - portrait[i + 2]);
    if (diff <= 48) matches++;
  }
  // An unrelated or reframed generation must never get cut to the wrong silhouette.
  if (background < total * 0.02 || matches < Math.max(64, opaque * 0.05, exposed * 0.65)) {
    return back;
  }

  // Grow only through connected hair. A dilation across a gap would leave floating
  // copies of the front locks when the head turns.
  const radius = landmarks.headRadius[0];
  const core = erodeMask(visible, width, height, Math.max(1, Math.round(radius * 0.01)));
  const queue = new Int32Array(total);
  let end = 0;
  for (let p = 0; p < total; p++) {
    if (core[p]) queue[end++] = p;
  }
  if (!end) return back;
  let overlap = Math.max(3, Math.round(radius * 0.12));
  const extend = (p: number) => {
    if (core[p] || (!visible[p] && (overlap <= 0 || !covered[p])) || back[p * 4 + 3] < 16) return;
    core[p] = 1;
    queue[end++] = p;
  };
  let start = 0;
  // Limit hidden overlap only. A visible strand may be much longer than it is wide.
  for (; start < end; overlap--) {
    const stop = end;
    while (start < stop) {
      const p = queue[start++];
      const x = p % width;
      if (x > 0) extend(p - 1);
      if (x + 1 < width) extend(p + 1);
      if (p >= width) extend(p - width);
      if (p + width < total) extend(p + width);
    }
  }
  const out = new Uint8ClampedArray(back);
  for (let p = 0; p < total; p++) {
    const a = p * 4 + 3;
    if (!core[p]) out[a] = 0;
    else if (!covered[p]) out[a] = Math.min(out[a], portrait[a]);
  }
  return out;
}

/**
 * Splits matted back hair into `back_hair` (central body behind neck) + `hair_tail_l` + `hair_tail_r`
 * ONLY along genuine transparent vertical valleys beside the neck/shoulders (such as twin-tails or
 * pigtails) so painted hair is never destructively chopped across an opaque strand!
 */
export function splitBackHairLayers(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  landmarks: DetectedFacialLandmarks,
): ExtractedRgbaLayer[] {
  const cx = landmarks.headCenter[0];
  const headRx = Math.max(40, landmarks.headRadius[0]);
  const eyeY = (landmarks.eyeL.center[1] + landmarks.eyeR.center[1]) * 0.5;
  const splitLeftNom = Math.round(cx - headRx * 0.86);
  const splitRightNom = Math.round(cx + headRx * 0.86);

  let totalOpaque = 0;
  let leftOpaque = 0;
  let rightOpaque = 0;
  let maxOpaqueY = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (rgba[(row + x) * 4 + 3] > 60) {
        totalOpaque++;
        if (y > maxOpaqueY) maxOpaqueY = y;
        if (x < splitLeftNom) leftOpaque++;
        else if (x > splitRightNom) rightOpaque++;
      }
    }
  }

  // Require meaningful total hair mass; gate left and right tails independently so a single-side
  // ponytail never slices through solid back hair on the opposite side.
  if (totalOpaque < 400 || (leftOpaque < totalOpaque * 0.11 && rightOpaque < totalOpaque * 0.11)) {
    return [{ id: 'back_hair', name: 'Back Hair', role: 'backHair', rgba, width, height }];
  }

  // Trace minimum-alpha valley paths on the left & right below the eye line so we cut strictly
  // through transparent air gaps between twin-tails and inner back hair (zero seam on painted hair!).
  const bandHalf = Math.max(16, Math.round(headRx * 0.34));
  const traceValley = (
    nomX: number,
    sign: -1 | 1,
  ): { seamX: Float32Array; transparentRatio: number } => {
    const seamX = new Float32Array(height);
    let curX = nomX;
    let checkedRows = 0;
    let clearRows = 0;
    for (let y = 0; y < height; y++) {
      const yFactor = smoothstep01(eyeY, landmarks.chinY + headRx * 0.8, y);
      const targetX = nomX + sign * yFactor * headRx * 0.14;
      if (y < eyeY) {
        seamX[y] = targetX;
        curX = targetX;
        continue;
      }
      const xMin = clamp(Math.round(targetX - bandHalf), 1, width - 2);
      const xMax = clamp(Math.round(targetX + bandHalf), 1, width - 2);
      let bestX = curX;
      let bestCost = Infinity;
      const row = y * width;
      for (let x = xMin; x <= xMax; x++) {
        const a = rgba[(row + x) * 4 + 3];
        // Strongly prefer transparent pixels (`a < 24`) with gentle smoothness & nominal-X prior.
        const cost = a * 2.4 + Math.abs(x - curX) * 1.4 + Math.abs(x - targetX) * 0.35;
        if (cost < bestCost) {
          bestCost = cost;
          bestX = x;
        }
      }
      curX = curX * 0.6 + bestX * 0.4;
      seamX[y] = curX;
      if (y >= landmarks.chinY && y <= maxOpaqueY) {
        const sx = clamp(Math.round(curX), 1, width - 2);
        let outerOpaque = 0;
        if (sign < 0) {
          for (let ox = 0; ox < sx - 1; ox++) {
            if (rgba[(row + ox) * 4 + 3] > 60) outerOpaque++;
          }
        } else {
          for (let ox = sx + 2; ox < width; ox++) {
            if (rgba[(row + ox) * 4 + 3] > 60) outerOpaque++;
          }
        }
        // Only treat this row as part of a hanging tail valley if real hair exists outside `sx`!
        if (outerOpaque >= 4) {
          checkedRows++;
          if (rgba[(row + sx) * 4 + 3] < 24) clearRows++;
        }
      }
    }
    return { seamX, transparentRatio: checkedRows >= 12 ? clearRows / checkedRows : 0 };
  };

  const leftValley = traceValley(splitLeftNom, -1);
  const rightValley = traceValley(splitRightNom, 1);

  const hasLeftTail = leftOpaque >= totalOpaque * 0.11 && leftValley.transparentRatio >= 0.42;
  const hasRightTail = rightOpaque >= totalOpaque * 0.11 && rightValley.transparentRatio >= 0.42;

  // If no genuine transparent valley separates a hanging tail from central back hair (e.g. solid
  // cape/bob), keep back_hair 100% seamless so swaying never shows an artificial cut!
  if (!hasLeftTail && !hasRightTail) {
    return [{ id: 'back_hair', name: 'Back Hair', role: 'backHair', rgba, width, height }];
  }

  const centerOut = new Uint8ClampedArray(rgba.length);
  const leftOut = hasLeftTail ? new Uint8ClampedArray(rgba.length) : null;
  const rightOut = hasRightTail ? new Uint8ClampedArray(rgba.length) : null;
  const rootFeather = Math.max(12, Math.round(headRx * 0.14));
  const rootTuck = Math.max(12, Math.round(headRx * 0.12));

  for (let y = 0; y < height; y++) {
    const row = y * width;
    const upperRootW = 1 - smoothstep01(eyeY, landmarks.chinY, y);
    // Tuck tail roots slightly inward behind the upper temple/crown so swaying never exposes a cliff!
    const lx = leftValley.seamX[y] + rootTuck * upperRootW;
    const rx = rightValley.seamX[y] - rootTuck * upperRootW;
    // Tight 3px feather inside transparent valleys; wider overlap strictly behind the hidden root!
    const fL = y < landmarks.chinY ? rootFeather : 3;
    const fR = y < landmarks.chinY ? rootFeather : 3;
    const upperSupportY = 1 - smoothstep01(landmarks.chinY - 12, landmarks.chinY + 18, y);
    for (let x = 0; x < width; x++) {
      const idx = (row + x) * 4;
      const a = rgba[idx + 3];
      if (a === 0) continue;
      const wL = hasLeftTail ? 1 - smoothstep01(lx - fL, lx + fL, x) : 0;
      const wR = hasRightTail ? smoothstep01(rx - fR, rx + fR, x) : 0;
      // Keep central `back_hair` at FULL 1.0 opaque backing across the entire feathered tail-root
      // overlap zone (fade `back_hair` out strictly where the tail is already 100% opaque!).
      // Under source-over compositing (`tail` over `back_hair`), this guarantees 1.000 opacity with
      // ZERO 0.75 semi-transparent vertical seam anywhere along the split!
      const skullSupport =
        upperSupportY * (1 - smoothstep01(headRx * 0.96, headRx * 1.15, Math.abs(x - cx)));
      const keepFromLeft = hasLeftTail ? smoothstep01(lx - fL - 3, lx - fL, x) : 1;
      const keepFromRight = hasRightTail ? 1 - smoothstep01(rx + fR, rx + fR + 3, x) : 1;
      const wC = clamp(Math.max(Math.min(keepFromLeft, keepFromRight), skullSupport), 0, 1);

      const tailW = Math.max(wL, wR);
      // For opaque source hair (`a >= 245`), keep FULL 1.0 backing across the feathered root so
      // source-over has zero 0.75 seam; for fractional translucent edges (`a < 245`), partition alpha
      // cleanly so neutral source-over preserves the exact original fractional alpha!
      let outAlphaC = Math.round(a * wC);
      if (a < 245 && wC > 0.02 && tailW > 0.02) {
        const aTarget = a / 255;
        const aTail = clamp(aTarget * tailW, 0, 0.999);
        const neededBack = clamp((aTarget - aTail) / Math.max(1e-4, 1 - aTail), 0, aTarget);
        outAlphaC = Math.round(neededBack * 255 * wC);
      }

      if (wC > 0.02 && outAlphaC > 0) {
        centerOut[idx] = rgba[idx];
        centerOut[idx + 1] = rgba[idx + 1];
        centerOut[idx + 2] = rgba[idx + 2];
        centerOut[idx + 3] = outAlphaC;
      }
      if (leftOut && wL > 0.02) {
        leftOut[idx] = rgba[idx];
        leftOut[idx + 1] = rgba[idx + 1];
        leftOut[idx + 2] = rgba[idx + 2];
        leftOut[idx + 3] = Math.round(a * wL);
      }
      if (rightOut && wR > 0.02) {
        rightOut[idx] = rgba[idx];
        rightOut[idx + 1] = rgba[idx + 1];
        rightOut[idx + 2] = rgba[idx + 2];
        rightOut[idx + 3] = Math.round(a * wR);
      }
    }
  }

  const layers: ExtractedRgbaLayer[] = [
    { id: 'back_hair', name: 'Back Hair', role: 'backHair', rgba: centerOut, width, height },
  ];
  if (leftOut) {
    layers.push({
      id: 'hair_tail_l',
      name: 'Left Hair Tail',
      role: 'hairTailL',
      rgba: leftOut,
      width,
      height,
    });
  }
  if (rightOut) {
    layers.push({
      id: 'hair_tail_r',
      name: 'Right Hair Tail',
      role: 'hairTailR',
      rgba: rightOut,
      width,
      height,
    });
  }
  return layers;
}

/**
 * Splits matted front hair ONLY when genuinely disconnected left/right cheek locks exist as separate
 * alpha components; otherwise keeps the front crown + bangs + cheek locks as one seamless mesh so
 * 2-segment S-curve physics (`ParamHairFront` + `ParamHairSide`) deforms bangs and side locks
 * independently with ZERO vertical cut seam!
 */
export function splitFrontHairLayers(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  landmarks: DetectedFacialLandmarks,
): ExtractedRgbaLayer[] {
  const cx = landmarks.headCenter[0];
  const eyeSpan = Math.max(32, landmarks.eyeR.center[0] - landmarks.eyeL.center[0]);
  const eyeY = (landmarks.eyeL.center[1] + landmarks.eyeR.center[1]) * 0.5;
  const total = width * height;
  const mask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (rgba[i * 4 + 3] > 30) mask[i] = 1;
  }
  const { labels, components } = findComponents(mask, width, height, 60);
  if (components.length < 2) {
    // Continuous seamless front hair mesh (zero artificial vertical cut line!).
    return [{ id: 'bangs', name: 'Front Hair & Bangs', role: 'bangs', rgba, width, height }];
  }

  // Classify genuinely disconnected lower-left / lower-right side strands independently so even
  // asymmetric one-sided locks get their own layer controls!
  const sideLIds = new Set<number>();
  const sideRIds = new Set<number>();
  const mainId = components[0].id;
  for (const c of components) {
    if (c.id === mainId) continue;
    if (c.y1 > eyeY + 12 && c.cx < cx - eyeSpan * 0.55) sideLIds.add(c.id);
    else if (c.y1 > eyeY + 12 && c.cx > cx + eyeSpan * 0.55) sideRIds.add(c.id);
  }
  if (!sideLIds.size && !sideRIds.size) {
    return [{ id: 'bangs', name: 'Front Hair & Bangs', role: 'bangs', rgba, width, height }];
  }

  // Propagate component labels outward by up to 3px into anti-aliased edge pixels (`alpha` 1..30)
  // so detached cheek locks carry their own soft fringe instead of leaving a ghost halo on `bangs`.
  const expandedLabels = new Int32Array(labels);
  for (let pass = 0; pass < 3; pass++) {
    const prevLabels = new Int32Array(expandedLabels);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const gp = row + x;
        if (prevLabels[gp] !== 0 || rgba[gp * 4 + 3] === 0) continue;
        let found = 0;
        for (let dy = -1; dy <= 1 && !found; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= height) continue;
          const nrow = yy * width;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= width) continue;
            const nid = prevLabels[nrow + xx];
            if (nid !== 0) {
              found = nid;
              break;
            }
          }
        }
        if (found !== 0) expandedLabels[gp] = found;
      }
    }
  }

  const bangsOut = new Uint8ClampedArray(rgba.length);
  const sideLOut = sideLIds.size ? new Uint8ClampedArray(rgba.length) : null;
  const sideROut = sideRIds.size ? new Uint8ClampedArray(rgba.length) : null;
  for (let i = 0; i < total; i++) {
    const idx = i * 4;
    if (rgba[idx + 3] === 0) continue;
    const cid = expandedLabels[i];
    const target =
      sideLOut && sideLIds.has(cid)
        ? sideLOut
        : sideROut && sideRIds.has(cid)
          ? sideROut
          : bangsOut;
    target[idx] = rgba[idx];
    target[idx + 1] = rgba[idx + 1];
    target[idx + 2] = rgba[idx + 2];
    target[idx + 3] = rgba[idx + 3];
  }
  const outLayers: ExtractedRgbaLayer[] = [];
  if (sideLOut) {
    outLayers.push({
      id: 'hair_side_l',
      name: 'Left Side Hair',
      role: 'hairSideL',
      rgba: sideLOut,
      width,
      height,
    });
  }
  if (sideROut) {
    outLayers.push({
      id: 'hair_side_r',
      name: 'Right Side Hair',
      role: 'hairSideR',
      rgba: sideROut,
      width,
      height,
    });
  }
  outLayers.push({
    id: 'bangs',
    name: 'Front Bangs',
    role: 'bangs',
    rgba: bangsOut,
    width,
    height,
  });
  return outLayers;
}

/**
 * Separates a matted head layer. On a full face, only split a clearly outlined neck.
 * - Clean jawline-trimmed `head` (`face_base`, earless when bilateral ears protrude cleanly)
 * - Dedicated `neck` layer below the traced anime jawline contour with smooth upward skin
 *   extension behind the chin (so `Body → Neck → Head` FK never exposes a chin/collar gap!)
 * - Independent `earL` & `earR` layers behind the cheek with inward overlap (negative X parallax)
 * - Independent foreground `nose` layer (+1.22 parallax) with smooth skin inpainted behind it!
 */
export function decomposeHeadBaseParts(
  headBlank: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  landmarks: DetectedFacialLandmarks,
  source: 'blank' | 'full' = 'blank',
): {
  headRgba: Uint8ClampedArray<ArrayBuffer>;
  extraLayers: ExtractedRgbaLayer[];
  landmarks: DetectedFacialLandmarks;
} {
  const total = width * height;
  const headRgba = new Uint8ClampedArray(headBlank);
  const extraLayers: ExtractedRgbaLayer[] = [];

  const faceCx = landmarks.headCenter[0];
  const eyeY = (landmarks.eyeL.center[1] + landmarks.eyeR.center[1]) * 0.5;
  const eyeRy = Math.max(8, (landmarks.eyeL.radius[1] + landmarks.eyeR.radius[1]) * 0.5);
  const eyeSpan = Math.max(24, landmarks.eyeR.center[0] - landmarks.eyeL.center[0]);
  const mouthY = landmarks.mouth.center[1];
  const headGeo = findHeadChinAndNeck(headRgba, width, height, eyeY);
  // A face detector can place an anime chin below the narrowest part of the neck.
  const misplacedChin = source === 'full' && landmarks.chinY >= headGeo.neckY;
  const chinY = misplacedChin ? headGeo.chinY : landmarks.chinY;

  // 1. Extract foreground Nose dot / shadow cleanly and inpaint seamless cheek skin behind it!
  const nx0 = clamp(Math.floor(faceCx - eyeSpan * 0.16), 2, width - 3);
  const nx1 = clamp(Math.ceil(faceCx + eyeSpan * 0.16), nx0 + 1, width - 3);
  const ny0 = clamp(Math.floor(eyeY + eyeRy * 0.72), 2, height - 3);
  const ny1 = clamp(Math.ceil(mouthY - Math.max(10, eyeRy * 0.65)), ny0 + 1, height - 3);
  if (source === 'blank' && ny1 - ny0 >= 8 && nx1 - nx0 >= 8) {
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let y = ny0; y <= ny1; y++) {
      const row = y * width;
      for (let x = nx0; x <= nx1; x++) {
        if (y > ny0 + 2 && y < ny1 - 2 && x > nx0 + 2 && x < nx1 - 2) continue;
        const idx = (row + x) * 4;
        if (headRgba[idx + 3] > 220) {
          rs.push(headRgba[idx]);
          gs.push(headRgba[idx + 1]);
          bs.push(headRgba[idx + 2]);
        }
      }
    }
    if (rs.length >= 16) {
      rs.sort((a, b) => a - b);
      gs.sort((a, b) => a - b);
      bs.sort((a, b) => a - b);
      const medR = rs[rs.length >> 1];
      const medG = gs[gs.length >> 1];
      const medB = bs[bs.length >> 1];
      const noseRaw = new Uint8Array(total);
      for (let y = ny0 + 2; y <= ny1 - 2; y++) {
        const row = y * width;
        for (let x = nx0 + 2; x <= nx1 - 2; x++) {
          const gp = row + x;
          const idx = gp * 4;
          if (headRgba[idx + 3] < 220) continue;
          const d = Math.hypot(
            headRgba[idx] - medR,
            headRgba[idx + 1] - medG,
            headRgba[idx + 2] - medB,
          );
          if (d > 14) {
            noseRaw[gp] = 1;
          }
        }
      }
      // Require a plausible central nose component (or tightly paired nostril dots) near `(faceCx, idealNoseY)`
      // scoring anatomical vertical placement + size + horizontal centering so a high centered freckle
      // never beats the real nose!
      const noseComps = findComponents(noseRaw, width, height, 3);
      const maxCenterOffset = Math.max(7, eyeSpan * 0.14);
      const idealNoseY = eyeY + (mouthY - eyeY) * 0.56;
      const scoreNoseComp = (c: MaskComponent) => {
        const dxN = Math.abs(c.cx - faceCx) / Math.max(6, eyeSpan * 0.12);
        const dyN = Math.abs(c.cy - idealNoseY) / Math.max(8, (mouthY - eyeY) * 0.35);
        const sizeBoost = Math.min(2.2, Math.sqrt(c.count) / 3.5);
        return sizeBoost / (1 + dxN * dxN * 0.7 + dyN * dyN * 1.4);
      };
      const centralCandidates = noseComps.components
        .filter((c) => Math.abs(c.cx - faceCx) <= maxCenterOffset)
        .sort((a, b) => scoreNoseComp(b) - scoreNoseComp(a));
      const acceptedNoseIds = new Set<number>();
      let acceptedPx = 0;
      if (centralCandidates.length > 0) {
        const primary = centralCandidates[0];
        acceptedNoseIds.add(primary.id);
        acceptedPx += primary.count;
        const maxPairSep = Math.max(5, eyeSpan * 0.085);
        for (let i = 1; i < centralCandidates.length; i++) {
          const other = centralCandidates[i];
          if (Math.hypot(other.cx - primary.cx, other.cy - primary.cy) <= maxPairSep) {
            acceptedNoseIds.add(other.id);
            acceptedPx += other.count;
          }
        }
      }
      if (acceptedNoseIds.size > 0 && acceptedPx >= 6 && acceptedPx <= 480) {
        const acceptedMask = new Uint8Array(total);
        let bx0 = width;
        let by0 = height;
        let bx1 = 0;
        let by1 = 0;
        for (let y = ny0 + 2; y <= ny1 - 2; y++) {
          const row = y * width;
          for (let x = nx0 + 2; x <= nx1 - 2; x++) {
            const gp = row + x;
            if (acceptedNoseIds.has(noseComps.labels[gp])) {
              acceptedMask[gp] = 1;
              if (x < bx0) bx0 = x;
              if (x > bx1) bx1 = x;
              if (y < by0) by0 = y;
              if (y > by1) by1 = y;
            }
          }
        }
        const noseExtractZone = dilateMask(acceptedMask, width, height, 1);
        const noseRgba = new Uint8ClampedArray(total * 4);
        const noseHole = new Uint8Array(total);
        for (let y = Math.max(1, by0 - 1); y <= Math.min(height - 2, by1 + 1); y++) {
          const row = y * width;
          for (let x = Math.max(1, bx0 - 1); x <= Math.min(width - 2, bx1 + 1); x++) {
            const gp = row + x;
            if (!noseExtractZone[gp]) continue;
            const idx = gp * 4;
            if (headRgba[idx + 3] < 180) continue;
            const origAlpha = headRgba[idx + 3];
            const d = Math.hypot(
              headRgba[idx] - medR,
              headRgba[idx + 1] - medG,
              headRgba[idx + 2] - medB,
            );
            const a = clamp((d - 6) / 18, 0, 1);
            if (a > 0.05) {
              let r = headRgba[idx];
              let g = headRgba[idx + 1];
              let b = headRgba[idx + 2];
              if (a < 0.96) {
                const inv = 1 - a;
                r = clamp(Math.round((r - inv * medR) / a), 0, 255);
                g = clamp(Math.round((g - inv * medG) / a), 0, 255);
                b = clamp(Math.round((b - inv * medB) / a), 0, 255);
              }
              noseRgba[idx] = r;
              noseRgba[idx + 1] = g;
              noseRgba[idx + 2] = b;
              // Scale extracted nose alpha by source skin coverage so translucent watercolor artwork
              // doesn't get boosted to alpha 255!
              noseRgba[idx + 3] = Math.round(a * origAlpha);
              if (d > 11 || acceptedMask[gp]) noseHole[gp] = 1;
            }
          }
        }
        const headBackup = new Uint8ClampedArray(headRgba);
        const repaired = inpaintHoleRegion(
          headRgba,
          noseHole,
          width,
          height,
          bx0 - 1,
          by0 - 1,
          bx1 + 1,
          by1 + 1,
          16,
        );
        if (repaired) {
          extraLayers.push({
            id: 'nose',
            name: 'Nose',
            role: 'nose',
            rgba: noseRgba,
            width,
            height,
          });
        } else {
          // Abandon nose extraction if the hole could not be cleanly repaired underneath.
          headRgba.set(headBackup);
        }
      }
    }
  }

  // Sample median face skin tone once so ear validation & jaw stroke detection know real skin color.
  let skinMedR = 245;
  let skinMedG = 216;
  let skinMedB = 200;
  {
    const sR: number[] = [];
    const sG: number[] = [];
    const sB: number[] = [];
    const sy0 = clamp(Math.round(eyeY + eyeRy * 0.5), 0, height - 1);
    const sy1 = clamp(Math.round(mouthY - 2), sy0, height - 1);
    const sx0 = clamp(Math.round(faceCx - eyeSpan * 0.45), 0, width - 1);
    const sx1 = clamp(Math.round(faceCx + eyeSpan * 0.45), sx0, width - 1);
    for (let y = sy0; y <= sy1; y += 2) {
      const row = y * width;
      for (let x = sx0; x <= sx1; x += 2) {
        const idx = (row + x) * 4;
        if (headRgba[idx + 3] > 220) {
          sR.push(headRgba[idx]);
          sG.push(headRgba[idx + 1]);
          sB.push(headRgba[idx + 2]);
        }
      }
    }
    if (sR.length >= 12) {
      sR.sort((a, b) => a - b);
      sG.sort((a, b) => a - b);
      sB.sort((a, b) => a - b);
      const mid = sR.length >> 1;
      skinMedR = sR[mid];
      skinMedG = sG[mid];
      skinMedB = sB[mid];
    }
  }
  const skinMedLum = (skinMedR * 0.299 + skinMedG * 0.587 + skinMedB * 0.114) / 255;

  const eyeRoll = clamp(
    Math.atan2(
      landmarks.eyeR.center[1] - landmarks.eyeL.center[1],
      Math.max(1e-3, landmarks.eyeR.center[0] - landmarks.eyeL.center[0]),
    ),
    -0.65,
    0.65,
  );
  const cosR = Math.cos(eyeRoll);
  const sinR = Math.sin(eyeRoll);
  // Rotate world `(x, y)` into face-relative `(u, v)` anchored at `(faceCx, eyeY)`.
  const toFaceU = (x: number, y: number) => (x - faceCx) * cosR + (y - eyeY) * sinR;
  const toFaceV = (x: number, y: number) => -(x - faceCx) * sinR + (y - eyeY) * cosR;
  const fromFaceX = (u: number, v: number) => faceCx + u * cosR - v * sinR;
  const fromFaceY = (u: number, v: number) => eyeY + u * sinR + v * cosR;
  const mouthV = toFaceV(landmarks.mouth.center[0], landmarks.mouth.center[1]);
  const chinWorldX = faceCx - (chinY - eyeY) * Math.sin(eyeRoll);
  const chinVFromLm = toFaceV(chinWorldX, chinY);

  // 2. Separate Ears (`earL`, `earR`) independently behind `head` in roll-normalized face coordinates
  //    (handles tilted portraits up to ±30°, connected low-alpha ear fringes with zero yaw slit,
  //    rejects disconnected dark hair fragments, and preserves watercolor translucency at rest!).
  const rowLeft = new Int32Array(height).fill(-1);
  const rowRight = new Int32Array(height).fill(-1);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (headRgba[(row + x) * 4 + 3] > 80) {
        if (rowLeft[y] < 0) rowLeft[y] = x;
        rowRight[y] = x;
      }
    }
  }
  const vExtent = Math.ceil(Math.hypot(width, height));
  const vMinOff = -vExtent;
  const vLen = vExtent * 2 + 1;
  const faceRowLeftU = new Float32Array(vLen).fill(Infinity);
  const faceRowRightU = new Float32Array(vLen).fill(-Infinity);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (headRgba[(row + x) * 4 + 3] > 80) {
        const u = toFaceU(x, y);
        const vi = clamp(Math.round(toFaceV(x, y)) - vMinOff, 0, vLen - 1);
        if (u < faceRowLeftU[vi]) faceRowLeftU[vi] = u;
        if (u > faceRowRightU[vi]) faceRowRightU[vi] = u;
      }
    }
  }
  const earSearchTopV = Math.round(-eyeRy * 0.95);
  const earSearchBotV = Math.max(earSearchTopV + 8, Math.round(mouthV - eyeRy * 0.05));
  const refTopV = Math.min(earSearchTopV, Math.round(-eyeRy * 1.45));
  const refBotV = Math.max(
    earSearchBotV,
    Math.min(Math.round(chinVFromLm - 6), Math.round(mouthV + eyeRy * 0.25)),
  );
  const refTopVi = clamp(refTopV - vMinOff, 0, vLen - 1);
  const refBotVi = clamp(refBotV - vMinOff, 0, vLen - 1);
  const hasFaceRefs =
    Number.isFinite(faceRowLeftU[refTopVi]) &&
    Number.isFinite(faceRowLeftU[refBotVi]) &&
    refBotV > refTopV + 20;

  if (source === 'blank' && hasFaceRefs) {
    const earExtTopV = Math.min(earSearchTopV, Math.round(-eyeRy * 2.2));
    const earExtBotV = Math.max(earSearchBotV, Math.round(chinVFromLm - 4));
    const baseCheekL = new Float32Array(vLen);
    const baseCheekR = new Float32Array(vLen);
    const leftTopU = faceRowLeftU[refTopVi];
    const leftBotU = faceRowLeftU[refBotVi];
    const rightTopU = faceRowRightU[refTopVi];
    const rightBotU = faceRowRightU[refBotVi];
    const slopeTopL = (leftBotU - leftTopU) / Math.max(1, refBotV - refTopV);
    const slopeTopR = (rightBotU - rightTopU) / Math.max(1, refBotV - refTopV);
    for (let v = earExtTopV; v <= earExtBotV; v++) {
      const vi = clamp(v - vMinOff, 0, vLen - 1);
      const tRaw = (v - refTopV) / Math.max(1, refBotV - refTopV);
      if (tRaw < 0) {
        baseCheekL[vi] = leftTopU;
        baseCheekR[vi] = rightTopU;
      } else if (tRaw > 1) {
        baseCheekL[vi] = leftBotU + (v - refBotV) * Math.max(0, slopeTopL);
        baseCheekR[vi] = rightBotU + (v - refBotV) * Math.min(0, slopeTopR);
      } else {
        const curveT = tRaw * tRaw;
        baseCheekL[vi] = leftTopU + (leftBotU - leftTopU) * curveT;
        baseCheekR[vi] = rightTopU + (rightBotU - rightTopU) * curveT;
      }
    }

    const earOverlap = Math.max(26, Math.round(landmarks.headRadius[0] * 0.28));

    const extractOneEar = (side: 'L' | 'R') => {
      const isLeft = side === 'L';
      const baseCheek = isLeft ? baseCheekL : baseCheekR;
      const rowEdgeU = isLeft ? faceRowLeftU : faceRowRightU;

      let maxProtrude = 0;
      for (let v = earSearchTopV; v <= earSearchBotV; v++) {
        const vi = clamp(v - vMinOff, 0, vLen - 1);
        if (!Number.isFinite(rowEdgeU[vi])) continue;
        const p = isLeft ? baseCheek[vi] - rowEdgeU[vi] : rowEdgeU[vi] - baseCheek[vi];
        if (p > maxProtrude) maxProtrude = p;
      }
      if (maxProtrude < 8) return;

      const rawSplit = new Float32Array(vLen);
      const rawWeight = new Float32Array(vLen);
      for (let v = earExtTopV; v <= earExtBotV; v++) {
        const vi = clamp(v - vMinOff, 0, vLen - 1);
        rawSplit[vi] = baseCheek[vi];
        if (!Number.isFinite(rowEdgeU[vi])) continue;
        const nom = baseCheek[vi];
        const protrude = isLeft ? nom - rowEdgeU[vi] : rowEdgeU[vi] - nom;
        if (protrude <= 4) continue;
        const uMin = isLeft
          ? Math.max(rowEdgeU[vi] + 4, Math.floor(nom - 3))
          : Math.max(20, Math.floor(nom - 3));
        const uMax = isLeft
          ? Math.min(-20, Math.ceil(nom + 3))
          : Math.min(rowEdgeU[vi] - 4, Math.ceil(nom + 3));
        let bestU = nom;
        let bestScore = Infinity;
        let bestContrast = 0;
        for (let u = uMin; u <= uMax; u++) {
          const ix = Math.round(fromFaceX(u, v));
          const iy = Math.round(fromFaceY(u, v));
          if (ix < 0 || ix >= width || iy < 0 || iy >= height) continue;
          const idx = (iy * width + ix) * 4;
          if (headRgba[idx + 3] < 160) continue;
          const lum =
            (headRgba[idx] * 0.299 + headRgba[idx + 1] * 0.587 + headRgba[idx + 2] * 0.114) / 255;
          const outwardDist = isLeft ? Math.max(0, nom - u) : Math.max(0, u - nom);
          const inwardDist = isLeft ? Math.max(0, u - nom) : Math.max(0, nom - u);
          const contrast = Math.max(0, skinMedLum - lum);
          const cost = lum * 1.4 + outwardDist * 0.18 + inwardDist * 0.05;
          if (cost < bestScore) {
            bestScore = cost;
            bestU = u;
            bestContrast = contrast;
          }
        }
        if (bestContrast > 0.08) {
          rawSplit[vi] = bestU;
          rawWeight[vi] = 1;
        }
      }

      const smoothSplit = new Float32Array(vLen);
      {
        const offsets: { t: number; d: number }[] = [];
        for (let v = earSearchTopV; v <= earSearchBotV; v++) {
          const vi = clamp(v - vMinOff, 0, vLen - 1);
          if (rawWeight[vi] > 0) {
            offsets.push({
              t: (v - earSearchTopV) / Math.max(1, earSearchBotV - earSearchTopV) - 0.5,
              d: rawSplit[vi] - baseCheek[vi],
            });
          }
        }
        let d0 = 0;
        let dSlope = 0;
        if (offsets.length >= 4) {
          const sortedD = offsets.map((o) => o.d).sort((a, b) => a - b);
          d0 = sortedD[sortedD.length >> 1];
          let st = 0,
            stt = 0,
            std = 0,
            sd = 0,
            n = 0;
          for (const o of offsets) {
            if (Math.abs(o.d - d0) <= 2.2) {
              st += o.t;
              stt += o.t * o.t;
              std += o.t * o.d;
              sd += o.d;
              n++;
            }
          }
          if (n >= 4) {
            const denom = n * stt - st * st;
            if (Math.abs(denom) > 1e-4) {
              dSlope = clamp((n * std - st * sd) / denom, -4, 4);
              d0 = (sd - dSlope * st) / n;
            }
          }
        }
        for (let v = earExtTopV; v <= earExtBotV; v++) {
          const vi = clamp(v - vMinOff, 0, vLen - 1);
          const t = (v - earSearchTopV) / Math.max(1, earSearchBotV - earSearchTopV) - 0.5;
          smoothSplit[vi] = baseCheek[vi] + clamp(d0 + dSlope * t, -3, 3);
        }
      }

      // Mark protruding pixels outside the roll-normalized cheek contour in image space.
      const protrudeMask = new Uint8Array(total);
      const exteriorAnyAlpha = new Uint8Array(total);
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const gp = row + x;
          const a = headRgba[gp * 4 + 3];
          if (a === 0) continue;
          const v = toFaceV(x, y);
          if (v < earExtTopV || v > earExtBotV) continue;
          const vi = clamp(Math.round(v) - vMinOff, 0, vLen - 1);
          const u = toFaceU(x, y);
          const cU = smoothSplit[vi];
          const isOutside = isLeft ? u < cU : u > cU;
          if (isOutside) {
            exteriorAnyAlpha[gp] = 1;
            if (a > 80) protrudeMask[gp] = 1;
          }
        }
      }

      const { labels: earLabels, components: earComps } = findComponents(
        protrudeMask,
        width,
        height,
        45,
      );
      const validEarIds = new Set<number>();
      for (const comp of earComps) {
        // Check overlap with anatomical ear band in face-relative V!
        const cV0 = Math.min(
          toFaceV(comp.x0, comp.y0),
          toFaceV(comp.x1, comp.y0),
          toFaceV(comp.x0, comp.y1),
          toFaceV(comp.x1, comp.y1),
        );
        const cV1 = Math.max(
          toFaceV(comp.x0, comp.y0),
          toFaceV(comp.x1, comp.y0),
          toFaceV(comp.x0, comp.y1),
          toFaceV(comp.x1, comp.y1),
        );
        if (cV1 < earSearchTopV || cV0 > earSearchBotV) continue;
        let interiorCnt = 0;
        let skinLikeCnt = 0;
        for (let y = comp.y0; y <= comp.y1; y++) {
          const row = y * width;
          for (let x = comp.x0; x <= comp.x1; x++) {
            const gp = row + x;
            if (earLabels[gp] !== comp.id) continue;
            const idx = gp * 4;
            const r = headRgba[idx];
            const g = headRgba[idx + 1];
            const b = headRgba[idx + 2];
            const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
            if (lum < 0.26) continue;
            interiorCnt++;
            const dSkin = Math.hypot(r - skinMedR, g - skinMedG, b - skinMedB);
            if (dSkin < 95 || (Math.abs(lum - skinMedLum) < 0.22 && r >= b - 8)) {
              skinLikeCnt++;
            }
          }
        }
        if (interiorCnt >= 20 && skinLikeCnt / interiorCnt >= 0.38) {
          validEarIds.add(comp.id);
        }
      }
      if (validEarIds.size === 0) return;

      // Authorize ONLY pixels belonging to validated ear components PLUS their connected low-alpha
      // (1..255) anti-aliased exterior fringe! Disconnected dark hair/accessory fragments beside the
      // ear are NEVER moved, while 4px feathered ear rims move seamlessly with the lobe (0px slit!).
      const authorizedExt = new Uint8Array(total);
      const validRowsV = new Uint8Array(vLen);
      {
        const q = new Int32Array(total);
        let qh = 0;
        let qt = 0;
        for (let i = 0; i < total; i++) {
          if (validEarIds.has(earLabels[i])) {
            authorizedExt[i] = 1;
            q[qt++] = i;
          }
        }
        while (qh < qt) {
          const p = q[qh++];
          const px = p % width;
          const py = (p - px) / width;
          const vi = clamp(Math.round(toFaceV(px, py)) - vMinOff, 0, vLen - 1);
          validRowsV[vi] = 1;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = py + dy;
            if (ny < 0 || ny >= height) continue;
            const nrow = ny * width;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = px + dx;
              if (nx < 0 || nx >= width) continue;
              const np = nrow + nx;
              if (authorizedExt[np] || !exteriorAnyAlpha[np]) continue;
              // Do not bridge into a different rejected opaque component!
              if (earLabels[np] !== 0 && !validEarIds.has(earLabels[np])) continue;
              authorizedExt[np] = 1;
              q[qt++] = np;
            }
          }
        }
      }

      const earRgba = new Uint8ClampedArray(total * 4);
      const headAlphaBackup = new Uint8Array(total);
      for (let i = 0; i < total; i++) headAlphaBackup[i] = headRgba[i * 4 + 3];

      let earPx = 0;
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const gp = row + x;
          const idx = gp * 4;
          const a = headRgba[idx + 3];
          if (a === 0) continue;
          const v = toFaceV(x, y);
          if (v < earExtTopV || v > earExtBotV) continue;
          const vi = clamp(Math.round(v) - vMinOff, 0, vLen - 1);
          const cU = smoothSplit[vi];
          const u = toFaceU(x, y);
          const isOutside = isLeft ? u < cU : u > cU;
          if (isOutside) {
            if (!authorizedExt[gp]) continue;
            earRgba[idx] = headRgba[idx];
            earRgba[idx + 1] = headRgba[idx + 1];
            earRgba[idx + 2] = headRgba[idx + 2];
            earRgba[idx + 3] = a;
            if ((isLeft ? u < cU - 1 : u > cU + 1) && a > 120) earPx++;
            const keepHead = isLeft
              ? smoothstep01(cU - 2.0, cU - 0.2, u)
              : 1 - smoothstep01(cU + 0.2, cU + 2.0, u);
            headRgba[idx + 3] = Math.round(a * keepHead);
          } else {
            // Inward overlap strip behind the cheek ONLY on rows where the validated ear attaches!
            if (!validRowsV[vi]) continue;
            const inwardDist = isLeft ? u - cU : cU - u;
            if (inwardDist > earOverlap) continue;
            const wEar = 1 - smoothstep01(earOverlap - 4, earOverlap, inwardDist);
            if (wEar > 0.02) {
              // Keep full 1.0 backing behind opaque cheeks (a >= 245); for translucent watercolor
              // cheeks (a < 245), keep neutral overlap alpha light so rest opacity doesn't darken!
              const earAlpha = a >= 245 ? Math.round(a * wEar) : 0;
              if (earAlpha > 0) {
                earRgba[idx] = headRgba[idx];
                earRgba[idx + 1] = headRgba[idx + 1];
                earRgba[idx + 2] = headRgba[idx + 2];
                earRgba[idx + 3] = earAlpha;
              }
            }
          }
        }
      }

      if (earPx >= 60) {
        extraLayers.push({
          id: isLeft ? 'ear_l' : 'ear_r',
          name: isLeft ? 'Left Ear' : 'Right Ear',
          role: isLeft ? 'earL' : 'earR',
          rgba: earRgba,
          width,
          height,
        });
      } else {
        for (let i = 0; i < total; i++) headRgba[i * 4 + 3] = headAlphaBackup[i];
      }
    };

    extractOneEar('L');
    extractOneEar('R');
  }

  // 3. Separate `neck` cleanly below the traced anime jawline contour in face-relative coordinates
  //    (handles tilted heads up to ±30°, flat lineless faces, thick outlines, tapered necks, chokers & shoulder flecks!).
  const sampleFaceLum = (u: number, v: number): { a: number; lum: number } => {
    const ix = Math.round(fromFaceX(u, v));
    const iy = Math.round(fromFaceY(u, v));
    if (ix < 0 || ix >= width || iy < 0 || iy >= height) return { a: 0, lum: 1 };
    const idx = (iy * width + ix) * 4;
    const a = headRgba[idx + 3];
    const lum =
      (headRgba[idx] * 0.299 + headRgba[idx + 1] * 0.587 + headRgba[idx + 2] * 0.114) / 255;
    return { a, lum };
  };

  // Keep anatomical chin landmark (`chinVFromLm`) separate from narrowest lower-neck row
  // (`neckVFromGeo`) so a neck tapering toward shoulders never drags the chin split onto a choker!
  const neckVFromGeo = toFaceV(faceCx, headGeo.neckY);
  const geoChinV = Math.max(
    mouthV + 12,
    neckVFromGeo <= chinVFromLm + 10 ? Math.max(chinVFromLm, neckVFromGeo - 4) : chinVFromLm,
  );

  let belowChinPx = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (headRgba[(row + x) * 4 + 3] > 120 && toFaceV(x, y) > geoChinV + 4) {
        belowChinPx++;
      }
    }
  }

  if (belowChinPx >= 240) {
    const nyIdx = clamp(Math.round(headGeo.neckY), 0, height - 1);
    const neckWMeasured =
      rowLeft[nyIdx] >= 0 && rowRight[nyIdx] > rowLeft[nyIdx]
        ? rowRight[nyIdx] - rowLeft[nyIdx] + 1
        : landmarks.headRadius[0] * 0.68;
    const neckHalfW = Math.max(18, Math.round(neckWMeasured * 0.52));

    // On large portraits the tip of a V-shaped jaw can extend past the neck notch.
    const vSearchTop = Math.max(mouthV + 10, Math.floor(geoChinV - 14));
    const extra = Math.min(
      landmarks.headRadius[1] * 0.25,
      neckVFromGeo - geoChinV + neckHalfW * 0.25,
    );
    const vSearchBot = Math.min(height, Math.ceil(geoChinV + Math.max(14, extra)));
    let centerChinV = geoChinV;
    let bestCenterScore = 0;
    let foundCenterStroke = false;

    for (let v = vSearchTop; v <= vSearchBot; v++) {
      let minLum = 1;
      for (let du = -1; du <= 1; du++) {
        const s = sampleFaceLum(du, v);
        if (s.a >= 200 && s.lum < minLum) minLum = s.lum;
      }
      // Compare with cheek skin 5..8px above to verify genuine local dark lineart contrast!
      let upSkinSum = 0;
      let upSkinCnt = 0;
      for (let dv = 5; dv <= 8; dv++) {
        const su = sampleFaceLum(0, v - dv);
        if (su.a >= 200) {
          upSkinSum += su.lum;
          upSkinCnt++;
        }
      }
      const upLum = upSkinCnt > 0 ? upSkinSum / upSkinCnt : skinMedLum;
      const contrast = upLum - minLum;
      if (contrast < 0.14 || minLum > 0.76) continue;

      // Reject flat horizontal black choker bands below the anatomical jaw:
      // a real V-chin rises at `u = ±neckHalfW * 0.65`, whereas a horizontal collar stays dark & flat at `v`!
      const sideU = Math.max(8, Math.round(neckHalfW * 0.65));
      const sideL = sampleFaceLum(-sideU, v);
      const sideR = sampleFaceLum(sideU, v);
      const sideUpL = sampleFaceLum(-sideU, v - 6);
      const sideUpR = sampleFaceLum(sideU, v - 6);
      const isFlatCollarBand =
        sideL.a >= 200 &&
        sideR.a >= 200 &&
        upLum - sideL.lum > 0.25 &&
        upLum - sideR.lum > 0.25 &&
        sideUpL.lum > sideL.lum + 0.2 &&
        sideUpR.lum > sideR.lum + 0.2;
      if (isFlatCollarBand) continue;

      const proximity = 1 / (1 + Math.abs(v - geoChinV) / 10);
      const score = contrast * (0.55 + 0.45 * proximity);
      if (score > bestCenterScore) {
        bestCenterScore = score;
        centerChinV = v;
        foundCenterStroke = true;
      }
    }

    // A full face has no matching blank edit to verify a guessed cut.
    if (source === 'full' && !foundCenterStroke) return { headRgba, extraLayers, landmarks };
    if (misplacedChin) {
      const tip = fromFaceY(0, centerChinV);
      landmarks = { ...landmarks, chinY: tip, neck: [faceCx, Math.max(headGeo.neckY, tip + 4)] };
    }
    const useDarkLineart = foundCenterStroke;
    const jawSpan = Math.max(neckHalfW + 14, landmarks.headRadius[0] * 0.65);
    const neckColBound = neckHalfW + 8;
    const uExtent = Math.ceil(Math.hypot(width, height));
    const uMin = -uExtent;
    const uLen = uExtent * 2 + 1;
    const jawV = new Float32Array(uLen);
    const jawBotV = new Float32Array(uLen);
    const jawSentinel = height + width + 16;

    for (let ui = 0; ui < uLen; ui++) {
      const u = ui + uMin;
      const distU = Math.abs(u);
      if (distU > neckColBound + 16) {
        jawV[ui] = jawSentinel;
        jawBotV[ui] = jawSentinel;
        continue;
      }
      const du = u / jawSpan;
      // Smooth anime V-chin baseline rising gently from `centerChinV` across the neck width.
      const nomV =
        centerChinV -
        (useDarkLineart
          ? distU * 0.42
          : Math.min(0.65, du * du) * Math.max(16, landmarks.headRadius[1] * 0.16));
      if (useDarkLineart && distU <= neckColBound) {
        let bestV = nomV;
        let bestScore = 0;
        const vMin = Math.max(mouthV + 8, Math.floor(nomV - 10));
        const vMax = Math.min(vSearchBot + 4, Math.ceil(nomV + 10));
        for (let v = vMin; v <= vMax; v++) {
          const s = sampleFaceLum(u, v);
          if (s.a < 160) continue;
          const up = sampleFaceLum(u, v - 5);
          const contrast = (up.a >= 160 ? up.lum : skinMedLum) - s.lum;
          if (contrast < 0.12) continue;
          const score = contrast - Math.abs(v - nomV) * 0.024;
          if (score > bestScore) {
            bestScore = score;
            bestV = v;
          }
        }
        jawV[ui] = bestScore > 0.06 ? bestV : nomV;
      } else {
        const outT = smoothstep01(neckColBound, neckColBound + 14, distU);
        jawV[ui] = nomV + outT * Math.max(36, landmarks.headRadius[1] * 0.4);
      }
      jawBotV[ui] = jawV[ui];
    }

    // 1D box smooth `jawV` across the neck zone.
    const smoothJawV = new Float32Array(jawV);
    for (let u = -(neckColBound + 10); u <= neckColBound + 10; u++) {
      let s = 0;
      let cnt = 0;
      for (let k = -3; k <= 3; k++) {
        const idx = u + k - uMin;
        if (idx >= 0 && idx < uLen && jawV[idx] < jawSentinel * 0.5) {
          s += jawV[idx];
          cnt++;
        }
      }
      if (cnt > 0) smoothJawV[u - uMin] = s / cnt;
    }

    // Track the exact lower edge of any thick connected dark jaw stroke (e.g. 6px outline) so the
    // ENTIRE stroke stays on `head` and ZERO duplicate dark outline transfers to `neck`!
    const smoothJawBotV = new Float32Array(smoothJawV);
    for (let u = -neckColBound; u <= neckColBound; u++) {
      const ui = u - uMin;
      const topV = smoothJawV[ui];
      if (topV >= jawSentinel * 0.5) continue;
      let botV = topV;
      if (useDarkLineart) {
        const refUp = sampleFaceLum(u, topV - 6);
        const refLum = refUp.a >= 180 ? refUp.lum : skinMedLum;
        // Stop at the shaded neck, even when the shadow is darker than the cheek.
        const minContrast = Math.max(0.14, (refLum - sampleFaceLum(u, topV).lum) * 0.5);
        const maxStrokePx = Math.max(8, Math.round(landmarks.headRadius[1] * 0.05));
        for (let dv = 1; dv <= maxStrokePx; dv++) {
          const s = sampleFaceLum(u, topV + dv);
          if (s.a >= 160 && refLum - s.lum > minContrast) {
            // A dark stroke that continues straight down is the neck outline.
            botV = topV + (dv === maxStrokePx ? 1 : dv);
          } else {
            break;
          }
        }
      }
      smoothJawBotV[ui] = botV;
    }
    // Follow the rising jaw outwards without picking up the vertical neck contours.
    if (useDarkLineart) {
      for (const dir of [-1, 1]) {
        for (let u = 1; u <= neckColBound; u++) {
          const ui = dir * u - uMin;
          // Bridge the few pixels where the jaw and the vertical neck outline meet.
          const edge = (smoothJawBotV[ui - 4] + smoothJawBotV[ui + 4]) * 0.5;
          smoothJawBotV[ui] = Math.min(smoothJawBotV[ui], smoothJawBotV[ui - dir], edge + 0.5);
        }
      }
    }

    const neckRgba = new Uint8ClampedArray(total * 4);
    // Cover the far side of the neck even when yaw, pitch and roll peak together.
    const upExtend = Math.max(24, Math.round(landmarks.headRadius[1] * 0.42));

    // Sample clean neck skin RGB per face-relative column `u` strictly BELOW `smoothJawBotV[u]`
    // (skipping dark jaw outline pixels!) for the lineless upward extension behind the chin.
    const neckColR = new Uint8Array(uLen);
    const neckColG = new Uint8Array(uLen);
    const neckColB = new Uint8Array(uLen);
    const neckColValid = new Uint8Array(uLen);
    for (let u = -(neckHalfW + 8); u <= neckHalfW + 8; u++) {
      const ui = u - uMin;
      const baseV = smoothJawBotV[ui];
      if (baseV >= jawSentinel * 0.5) continue;
      let bestR = skinMedR;
      let bestG = skinMedG;
      let bestB = skinMedB;
      let bestLum = -1;
      for (let dv = 3; dv <= 12; dv++) {
        const sx = Math.round(fromFaceX(u, baseV + dv));
        const sy = Math.round(fromFaceY(u, baseV + dv));
        if (sx < 0 || sx >= width || sy < 0 || sy >= height) continue;
        const idx = (sy * width + sx) * 4;
        if (headRgba[idx + 3] <= 200) continue;
        const lum =
          (headRgba[idx] * 0.299 + headRgba[idx + 1] * 0.587 + headRgba[idx + 2] * 0.114) / 255;
        if (lum > bestLum) {
          bestLum = lum;
          bestR = headRgba[idx];
          bestG = headRgba[idx + 1];
          bestB = headRgba[idx + 2];
        }
      }
      if (bestLum >= 0) {
        neckColR[ui] = bestR;
        neckColG[ui] = bestG;
        neckColB[ui] = bestB;
        neckColValid[ui] = 1;
      }
    }

    // Smooth JPEG noise across the hidden fill without blurring the ink at either edge.
    const radius = Math.max(2, Math.round(neckHalfW * 0.12));
    const fill = [neckColR, neckColG, neckColB];
    for (const channel of fill) {
      const original = channel.slice();
      for (let u = -neckHalfW; u <= neckHalfW; u++) {
        const i = u - uMin;
        if (!neckColValid[i]) continue;
        let sum = 0;
        let count = 0;
        for (let j = i - radius; j <= i + radius; j++) {
          if (neckColValid[j] && Math.abs(original[j] - original[i]) < 24) {
            sum += original[j];
            count++;
          }
        }
        channel[i] = Math.round(sum / count);
      }
    }
    const shoulderStartV = centerChinV + 14;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const idx = (row + x) * 4;
        const a = headRgba[idx + 3];
        const u = toFaceU(x, y);
        const v = toFaceV(x, y);
        const ui = clamp(Math.round(u) - uMin, 0, uLen - 1);
        const jv = smoothJawV[ui];
        const jBot = smoothJawBotV[ui];

        if (jv >= jawSentinel * 0.5 || jv > shoulderStartV) {
          if (v >= shoulderStartV && a > 0) {
            neckRgba[idx] = headRgba[idx];
            neckRgba[idx + 1] = headRgba[idx + 1];
            neckRgba[idx + 2] = headRgba[idx + 2];
            neckRgba[idx + 3] = a;
            headRgba[idx + 3] = 0;
          }
          continue;
        }

        const extTopV = jv - upExtend;
        if (v < extTopV) continue;

        if (v >= jBot + 1.5) {
          // Strictly below the full jaw outline belongs to `neck` (ZERO duplicate outline on `neck`!).
          if (a > 0) {
            // Feather matching skin into the original shading so looking up reveals no second jaw.
            const blend = neckColValid[ui] ? 1 - smoothstep01(1.5, 9, v - jBot) : 0;
            for (let c = 0; c < 3; c++) {
              const color = headRgba[idx + c];
              const delta = fill[c][ui] - color;
              neckRgba[idx + c] = Math.abs(delta) < 32 ? color + blend * delta : color;
            }
            neckRgba[idx + 3] = a;
            headRgba[idx + 3] = 0;
          }
        } else {
          // Keep full crisp dark jaw outline (including thick strokes) on `head`, and fill `neck`
          // behind the chin with clean, lineless neck skin (`neckColR/G/B`).
          if (a > 0 && v > jBot + 0.4) {
            const keepHead = 1 - smoothstep01(jBot + 0.4, jBot + 1.5, v);
            headRgba[idx + 3] = Math.round(a * keepHead);
          }
          if (neckColValid[ui]) {
            const fadeTop = smoothstep01(extTopV, extTopV + 5, v);
            neckRgba[idx] = neckColR[ui];
            neckRgba[idx + 1] = neckColG[ui];
            neckRgba[idx + 2] = neckColB[ui];
            neckRgba[idx + 3] = Math.round(fadeTop * 255);
          }
        }
      }
    }

    // Reassign any disconnected small lower shoulder/collar flecks still sitting on `headRgba`
    // below the jaw level cleanly onto `neckRgba` so they never float with head rotation!
    const remHeadMask = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (headRgba[i * 4 + 3] > 30) remHeadMask[i] = 1;
    }
    const headComps = findComponents(remHeadMask, width, height, 1);
    if (headComps.components.length > 1) {
      const mainComp = headComps.components[0];
      const moveIds = new Set<number>();
      for (const comp of headComps.components) {
        if (comp.id === mainComp.id) continue;
        const compV = toFaceV(comp.cx, comp.cy);
        if (comp.count < mainComp.count * 0.25 && compV > centerChinV - 4) {
          moveIds.add(comp.id);
        }
      }
      if (moveIds.size > 0) {
        const moveMask = new Uint8Array(total);
        const mq = new Int32Array(total);
        let mqh = 0;
        let mqt = 0;
        for (let i = 0; i < total; i++) {
          if (moveIds.has(headComps.labels[i])) {
            moveMask[i] = 1;
            mq[mqt++] = i;
          }
        }
        // Also pull connected low-alpha (1..30) fringe pixels attached to moved shoulder flecks
        // so moving the head never leaves a faint floating halo!
        while (mqh < mqt) {
          const p = mq[mqh++];
          const px = p % width;
          const py = (p - px) / width;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = py + dy;
            if (ny < 0 || ny >= height) continue;
            const nrow = ny * width;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = px + dx;
              if (nx < 0 || nx >= width) continue;
              const np = nrow + nx;
              if (moveMask[np] || headComps.labels[np] === mainComp.id) continue;
              const na = headRgba[np * 4 + 3];
              if (na > 0 && na <= 30) {
                moveMask[np] = 1;
                mq[mqt++] = np;
              }
            }
          }
        }
        for (let i = 0; i < total; i++) {
          if (!moveMask[i]) continue;
          const idx = i * 4;
          if (headRgba[idx + 3] === 0) continue;
          neckRgba[idx] = headRgba[idx];
          neckRgba[idx + 1] = headRgba[idx + 1];
          neckRgba[idx + 2] = headRgba[idx + 2];
          neckRgba[idx + 3] = headRgba[idx + 3];
          headRgba[idx + 3] = 0;
        }
      }
    }

    extraLayers.push({
      id: 'neck',
      name: 'Neck & Collarbone',
      role: 'neck',
      rgba: neckRgba,
      width,
      height,
    });
  }

  return { headRgba, extraLayers, landmarks };
}

/**
 * Removes duplicate outer accessories (such as twin-tail ribbons/bows) that AI split passes
 * frequently draw on BOTH `front_hair` and `back_hair`, AND subtly tucks overlapping top-crown
 * pixels on `back_hair` behind `front_hair` so extreme turns/nods never show double ribbons or
 * a ghost crown halo!
 */
export function deduplicateHairLayers(
  frontRgba: Uint8ClampedArray<ArrayBuffer>,
  backRgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  landmarks: DetectedFacialLandmarks,
  headMaskRgba?: Uint8ClampedArray,
): {
  frontRgba: Uint8ClampedArray<ArrayBuffer>;
  backRgba: Uint8ClampedArray<ArrayBuffer>;
} {
  const total = width * height;
  if (frontRgba.length !== total * 4 || backRgba.length !== total * 4) {
    return { frontRgba, backRgba };
  }
  const frontOut = new Uint8ClampedArray(frontRgba);
  const backOut = new Uint8ClampedArray(backRgba);
  const cx = landmarks.headCenter[0];
  const headRx = Math.max(40, landmarks.headRadius[0]);
  const headRy = Math.max(44, landmarks.headRadius[1]);
  const eyeY = (landmarks.eyeL.center[1] + landmarks.eyeR.center[1]) * 0.5;
  const crownCutoffY = landmarks.headCenter[1] - headRy * 0.36;

  // Build dilated head protection mask (+6px around head/temple) so side hair covering the bald
  // skull or temple is NEVER stripped from `frontHair` — ONLY protruding outer accessories
  // (such as duplicate twin-tail ribbons/bows) outside the skull contour get deduplicated!
  let headProtect: Uint8Array | null = null;
  if (headMaskRgba && headMaskRgba.length === total * 4) {
    const headBin = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (headMaskRgba[i * 4 + 3] > 30) headBin[i] = 1;
    }
    headProtect = dilateMask(headBin, width, height, 6);
  }

  // 1. Detect duplicate outer-top ribbons/bows protruding OUTSIDE the head silhouette that match RGB
  //    on BOTH `front_hair` and `back_hair`, and strip those duplicates cleanly from `front_hair`!
  const dupMask = new Uint8Array(total);
  let dupCount = 0;
  const outerMinDx = headRx * 0.86;
  const outerMaxY = Math.min(height - 1, Math.round(eyeY - headRy * 0.05));
  for (let y = 0; y <= outerMaxY; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (Math.abs(x - cx) < outerMinDx) continue;
      const gp = row + x;
      if (headProtect && headProtect[gp]) continue;
      const idx = gp * 4;
      if (frontOut[idx + 3] < 40 || backOut[idx + 3] < 40) continue;
      const rgbDiff =
        Math.abs(frontOut[idx] - backOut[idx]) +
        Math.abs(frontOut[idx + 1] - backOut[idx + 1]) +
        Math.abs(frontOut[idx + 2] - backOut[idx + 2]);
      if (rgbDiff < 105) {
        dupMask[gp] = 1;
        dupCount++;
      }
    }
  }

  const stripCore = new Uint8Array(total);
  const backOuterMask = new Uint8Array(total);
  const frontOuterMask = new Uint8Array(total);
  for (let y = 0; y <= outerMaxY; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (Math.abs(x - cx) < outerMinDx) continue;
      const gp = row + x;
      if (headProtect && headProtect[gp]) continue;
      if (backOut[gp * 4 + 3] > 35) backOuterMask[gp] = 1;
      if (frontOut[gp * 4 + 3] > 35) frontOuterMask[gp] = 1;
    }
  }

  // Helper: check whether a front-hair candidate continues downward past `outerMaxY` (a legitimate
  // cheek-framing forelock/side strand, NOT a detached ribbon/bow!) by scanning matching-colored
  // pixels immediately below `outerMaxY` within the component's horizontal span.
  const continuesBelowOuterBand = (
    x0: number,
    x1: number,
    y1: number,
    meanRgb: [number, number, number],
  ) => {
    if (y1 < outerMaxY - 2) return false;
    let continuedRows = 0;
    const scanBot = Math.min(height - 1, outerMaxY + 12);
    for (let y = outerMaxY + 1; y <= scanBot; y++) {
      const row = y * width;
      let hit = false;
      for (let x = Math.max(0, x0 - 2); x <= Math.min(width - 1, x1 + 2); x++) {
        const idx = (row + x) * 4;
        if (frontOut[idx + 3] < 40) continue;
        const diff =
          Math.abs(frontOut[idx] - meanRgb[0]) +
          Math.abs(frontOut[idx + 1] - meanRgb[1]) +
          Math.abs(frontOut[idx + 2] - meanRgb[2]);
        if (diff < 95) {
          hit = true;
          break;
        }
      }
      if (hit) continuedRows++;
      else break;
    }
    return continuedRows >= 6;
  };

  let hasStripSeeds = false;
  if (dupCount >= 40) {
    const { labels, components } = findComponents(dupMask, width, height, 40);
    const removeIds = new Set<number>();
    for (const c of components) {
      const maxOuterDist = Math.max(Math.abs(c.x0 - cx), Math.abs(c.x1 - cx));
      if (maxOuterDist <= headRx * 1.02) continue;
      // Measure mean RGB of this candidate component and verify it isn't the upper slice of a
      // continuous vertical forelock continuing below `outerMaxY`!
      let sr = 0,
        sg = 0,
        sb = 0,
        sn = 0;
      for (let y = c.y0; y <= c.y1; y++) {
        const row = y * width;
        for (let x = c.x0; x <= c.x1; x++) {
          const gp = row + x;
          if (labels[gp] !== c.id) continue;
          const idx = gp * 4;
          sr += frontOut[idx];
          sg += frontOut[idx + 1];
          sb += frontOut[idx + 2];
          sn++;
        }
      }
      const meanRgb: [number, number, number] = sn > 0 ? [sr / sn, sg / sn, sb / sn] : [0, 0, 0];
      if (continuesBelowOuterBand(c.x0, c.x1, c.y1, meanRgb)) continue;
      removeIds.add(c.id);
    }
    if (removeIds.size > 0) {
      for (let y = 0; y <= outerMaxY; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const gp = row + x;
          if (removeIds.has(labels[gp])) {
            stripCore[gp] = 1;
            hasStripSeeds = true;
          }
        }
      }
    }
  }

  // Also detect thin protruding outer ribbons/bows shifted by up to ±14px between AI passes (where
  // direct pixel overlap may be < 40px) by matching outer component shape, position and color.
  {
    const frontOuter = findComponents(frontOuterMask, width, height, 32);
    const backOuter = findComponents(backOuterMask, width, height, 32);
    if (frontOuter.components.length > 0 && backOuter.components.length > 0) {
      const compMeanRgb = (
        rgbaBuf: Uint8ClampedArray,
        lbl: Int32Array,
        c: { id: number; x0: number; y0: number; x1: number; y1: number },
      ): [number, number, number] => {
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let n = 0;
        for (let y = c.y0; y <= c.y1; y++) {
          const row = y * width;
          for (let x = c.x0; x <= c.x1; x++) {
            const gp = row + x;
            if (lbl[gp] !== c.id) continue;
            const idx = gp * 4;
            sr += rgbaBuf[idx];
            sg += rgbaBuf[idx + 1];
            sb += rgbaBuf[idx + 2];
            n++;
          }
        }
        return n > 0 ? [sr / n, sg / n, sb / n] : [0, 0, 0];
      };
      const backRgb = new Map<number, [number, number, number]>();
      for (const bc of backOuter.components) {
        backRgb.set(bc.id, compMeanRgb(backOut, backOuter.labels, bc));
      }
      const maxShift = 14;
      for (const fc of frontOuter.components) {
        const maxOuterDist = Math.max(Math.abs(fc.x0 - cx), Math.abs(fc.x1 - cx));
        if (maxOuterDist <= headRx * 1.02) continue;
        if (fc.count > total * 0.08) continue;
        const fcSide = fc.cx < cx ? -1 : 1;
        const [fr, fg, fb] = compMeanRgb(frontOut, frontOuter.labels, fc);
        if (continuesBelowOuterBand(fc.x0, fc.x1, fc.y1, [fr, fg, fb])) continue;
        let matched = false;
        for (const bc of backOuter.components) {
          const bcSide = bc.cx < cx ? -1 : 1;
          if (bcSide !== fcSide) continue;
          if (Math.abs(fc.cx - bc.cx) > maxShift || Math.abs(fc.cy - bc.cy) > maxShift) continue;
          const areaRatio = fc.count / Math.max(1, bc.count);
          if (areaRatio < 0.35 || areaRatio > 2.8) continue;
          const [br, bg, bb] = backRgb.get(bc.id)!;
          if (Math.abs(fr - br) + Math.abs(fg - bg) + Math.abs(fb - bb) > 95) continue;
          // Verify pixel-level color overlap under bounded translation near `(bc.cx - fc.cx, bc.cy - fc.cy)`.
          const baseDx = clamp(Math.round(bc.cx - fc.cx), -maxShift, maxShift);
          const baseDy = clamp(Math.round(bc.cy - fc.cy), -maxShift, maxShift);
          let bestOverlap = 0;
          for (let oy = -2; oy <= 2 && bestOverlap < 0.55; oy++) {
            const dy = baseDy + oy;
            for (let ox = -2; ox <= 2 && bestOverlap < 0.55; ox++) {
              const dx = baseDx + ox;
              let hit = 0;
              for (let y = fc.y0; y <= fc.y1; y++) {
                const ty = y + dy;
                if (ty < 0 || ty >= height) continue;
                const row = y * width;
                const trow = ty * width;
                for (let x = fc.x0; x <= fc.x1; x++) {
                  const gp = row + x;
                  if (frontOuter.labels[gp] !== fc.id) continue;
                  const tx = x + dx;
                  if (tx < 0 || tx >= width) continue;
                  const tgp = trow + tx;
                  if (backOut[tgp * 4 + 3] < 40) continue;
                  const diff =
                    Math.abs(frontOut[gp * 4] - backOut[tgp * 4]) +
                    Math.abs(frontOut[gp * 4 + 1] - backOut[tgp * 4 + 1]) +
                    Math.abs(frontOut[gp * 4 + 2] - backOut[tgp * 4 + 2]);
                  if (diff < 110) hit++;
                }
              }
              const ratio = hit / Math.max(1, fc.count);
              if (ratio > bestOverlap) bestOverlap = ratio;
            }
          }
          if (bestOverlap >= 0.55) {
            matched = true;
            break;
          }
        }
        if (matched) {
          for (let y = fc.y0; y <= fc.y1; y++) {
            const row = y * width;
            for (let x = fc.x0; x <= fc.x1; x++) {
              const gp = row + x;
              if (frontOuter.labels[gp] === fc.id && !(headProtect && headProtect[gp])) {
                stripCore[gp] = 1;
                hasStripSeeds = true;
              }
            }
          }
        }
      }
    }
  }

  if (hasStripSeeds) {
    // Capture slightly-shifted outer ribbon tips on `frontOut` connected to the confirmed duplicate
    // component and within 12px of `backOut`'s ribbon, STRICTLY requiring color compatibility with
    // the matched accessory core so an adjacent differently-colored hair lock is never eaten!
    const backOuterHalo = dilateMask(backOuterMask, width, height, 12);
    const seedR = new Uint8Array(total);
    const seedG = new Uint8Array(total);
    const seedB = new Uint8Array(total);
    const floodDist = new Uint8Array(total);
    const floodVisited = new Uint8Array(stripCore);
    const floodQ = new Int32Array(total);
    let fqHead = 0;
    let fqTail = 0;
    for (let i = 0; i < total; i++) {
      if (stripCore[i]) {
        const idx = i * 4;
        seedR[i] = frontOut[idx];
        seedG[i] = frontOut[idx + 1];
        seedB[i] = frontOut[idx + 2];
        floodDist[i] = 0;
        floodQ[fqTail++] = i;
      }
    }
    while (fqHead < fqTail) {
      const p = floodQ[fqHead++];
      const x = p % width;
      const y = (p - x) / width;
      const sr = seedR[p];
      const sg = seedG[p];
      const sb = seedB[p];
      const dist = floodDist[p];
      const nbs = [
        x > 0 ? p - 1 : -1,
        x + 1 < width ? p + 1 : -1,
        y > 0 ? p - width : -1,
        y + 1 <= outerMaxY ? p + width : -1,
      ];
      for (let k = 0; k < 4; k++) {
        const np = nbs[k];
        if (np < 0 || floodVisited[np]) continue;
        const nx = np % width;
        if (Math.abs(nx - cx) < headRx * 0.94) continue;
        if (headProtect && headProtect[np]) continue;
        if (!backOuterHalo[np]) continue;
        const nIdx = np * 4;
        if (frontOut[nIdx + 3] < 24) continue;
        const nr = frontOut[nIdx];
        const ng = frontOut[nIdx + 1];
        const nb = frontOut[nIdx + 2];
        const seedDiff = Math.abs(nr - sr) + Math.abs(ng - sg) + Math.abs(nb - sb);
        const lum = nr * 0.299 + ng * 0.587 + nb * 0.114;
        const isBorderInk = lum < 68 && dist < 3;
        if (seedDiff > 110 && !isBorderInk) continue;
        floodVisited[np] = 1;
        stripCore[np] = 1;
        // Propagate the accessory's core RGB (not outline ink) so traversal never drifts into hair.
        seedR[np] = isBorderInk ? sr : nr;
        seedG[np] = isBorderInk ? sg : ng;
        seedB[np] = isBorderInk ? sb : nb;
        floodDist[np] = Math.min(255, dist + 1);
        floodQ[fqTail++] = np;
      }
    }
    // Dilate by 3px strictly OUTSIDE the protected head/temple region AND constrain rim attenuation
    // to pixels whose color matches the stripped core (or dark outline ink) so adjacent pink trim or
    // differently colored front strands are NEVER faded!
    let coreR = 0,
      coreG = 0,
      coreB = 0,
      coreN = 0;
    for (let i = 0; i < total; i++) {
      if (!stripCore[i]) continue;
      const idx = i * 4;
      coreR += frontOut[idx];
      coreG += frontOut[idx + 1];
      coreB += frontOut[idx + 2];
      coreN++;
    }
    if (coreN > 0) {
      coreR /= coreN;
      coreG /= coreN;
      coreB /= coreN;
    }
    const stripDil = dilateMask(stripCore, width, height, 3);
    for (let i = 0; i < total; i++) {
      if (!stripDil[i]) continue;
      if (headProtect && headProtect[i]) continue;
      const idx = i * 4;
      if (stripCore[i]) {
        frontOut[idx + 3] = 0;
      } else if (backOut[idx + 3] > 30 || backOuterHalo[i]) {
        const r = frontOut[idx];
        const g = frontOut[idx + 1];
        const b = frontOut[idx + 2];
        const diff = Math.abs(r - coreR) + Math.abs(g - coreG) + Math.abs(b - coreB);
        const lum = r * 0.299 + g * 0.587 + b * 0.114;
        if (diff <= 110 || lum < 68) {
          frontOut[idx + 3] = Math.round(frontOut[idx + 3] * 0.15);
        }
      }
    }
  }

  // 2. Tuck the top-most 6px outer crown edge of `back_hair` slightly downward ONLY where `front_hair`
  //    actually covers that pixel solidly — preserving tall rear tufts and any uncovered rear hair!
  const tuckPx = 7;
  const xStart = Math.max(0, Math.floor(cx - headRx * 0.84));
  const xEnd = Math.min(width - 1, Math.ceil(cx + headRx * 0.84));
  for (let x = xStart; x <= xEnd; x++) {
    let frontTop = -1;
    let backTop = -1;
    for (let y = 0; y < crownCutoffY; y++) {
      const idx = (y * width + x) * 4;
      if (frontTop < 0 && frontOut[idx + 3] > 200) frontTop = y;
      if (backTop < 0 && backOut[idx + 3] > 60) backTop = y;
      if (frontTop >= 0 && backTop >= 0) break;
    }
    if (frontTop >= 0 && backTop >= 0 && backTop >= frontTop - 8 && backTop <= frontTop + 6) {
      // Fade out only pixels actually covered by opaque front hair along the shared crown rim!
      const fadeEnd = Math.min(height - 1, frontTop + tuckPx);
      for (let y = Math.max(0, backTop - 1); y <= fadeEnd; y++) {
        const idx = (y * width + x) * 4;
        if (backOut[idx + 3] === 0) continue;
        if (frontOut[idx + 3] < 180) continue;
        const keep = smoothstep01(frontTop + 2, fadeEnd, y);
        backOut[idx + 3] = Math.round(backOut[idx + 3] * keep);
      }
    }
  }

  return { frontRgba: frontOut, backRgba: backOut };
}

/**
 * Seals the hollow face/skull cutout cavity that AI split models leave inside `back_hair` with
 * smoothly interpolated, subtly darkened inner hair color sampled from the enclosing hair walls.
 * Strictly constrained to pixels enclosed horizontally by opaque `back_hair` AND inside the
 * head/crown mask, so lower curl air gaps and outer silhouettes stay 100% transparent while
 * turning the head ±30° NEVER reveals a white/green background crescent at the temples!
 */
export function sealBackHairHeadCavity(
  backRgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  landmarks: DetectedFacialLandmarks,
  headMaskRgba?: Uint8ClampedArray,
  frontHairRgba?: Uint8ClampedArray,
): Uint8ClampedArray<ArrayBuffer> {
  const total = width * height;
  if (backRgba.length !== total * 4) return backRgba;
  const out = new Uint8ClampedArray(backRgba);

  const cx = landmarks.headCenter[0];
  const cy = landmarks.headCenter[1];
  const headRx = Math.max(40, landmarks.headRadius[0]);
  const headRy = Math.max(44, landmarks.headRadius[1]);

  // Build an airtight protective inclusion mask:
  // Every sealed pixel MUST be strictly covered at 0° rest by `headMaskRgba` or `frontHairRgba`
  // AND sit at least 3px INSIDE the character's rest silhouette `(head | frontHair | backHair)`.
  // NEVER dilate `head` or `frontHair` outward into sky/air — otherwise brown backing pokes out
  // above the curved crown or beside the ears/neck at rest!
  const support = new Uint8Array(total);
  const backBin = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (backRgba[i * 4 + 3] > 180) backBin[i] = 1;
  }

  let hasExplicitSupport = false;
  let hasExplicitHead = false;
  const headBinMask = new Uint8Array(total);
  const restOccluder = new Uint8Array(total);
  if (headMaskRgba && headMaskRgba.length === total * 4) {
    let headCount = 0;
    for (let i = 0; i < total; i++) {
      if (headMaskRgba[i * 4 + 3] > 140) headCount++;
    }
    // Reject unmatted full-canvas opaque images (> 78% coverage) so they can never turn `support`
    // into a solid rectangle covering the whole sky!
    if (headCount > 0 && headCount < total * 0.78) {
      hasExplicitSupport = true;
      hasExplicitHead = true;
      for (let i = 0; i < total; i++) {
        if (headMaskRgba[i * 4 + 3] > 140) {
          restOccluder[i] = 1;
          headBinMask[i] = 1;
        }
      }
    }
  }
  const headOnlySupport = hasExplicitHead ? erodeMask(headBinMask, width, height, 3) : null;
  if (frontHairRgba && frontHairRgba.length === total * 4) {
    let frontCount = 0;
    for (let i = 0; i < total; i++) {
      if (frontHairRgba[i * 4 + 3] > 140) frontCount++;
    }
    if (frontCount > 0 && frontCount < total * 0.78) {
      hasExplicitSupport = true;
      for (let i = 0; i < total; i++) {
        if (frontHairRgba[i * 4 + 3] > 140) restOccluder[i] = 1;
      }
    }
  }

  const safeSil = new Uint8Array(total);
  if (hasExplicitSupport) {
    const rawUnion = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      if (restOccluder[i] || backBin[i]) rawUnion[i] = 1;
    }
    // Fill enclosed interior cutout holes BEFORE eroding inward by 3px so `safeSil` erodes ONLY
    // from the true outer sky/background silhouette — never away from an internal temple moat!
    const totalSil = fillMaskHoles(rawUnion, width, height);
    safeSil.set(erodeMask(totalSil, width, height, 3));
    for (let i = 0; i < total; i++) {
      if (restOccluder[i] && safeSil[i]) support[i] = 1;
    }
  } else {
    // Fallback skull ellipse when caller omits head/front masks so exterior air is still strictly excluded.
    const rx = headRx * 1.02;
    const ry = headRy * 1.02;
    const y0 = clamp(Math.floor(cy - ry), 0, height - 1);
    const y1 = clamp(Math.ceil(cy + ry), 0, height - 1);
    const x0 = clamp(Math.floor(cx - rx), 0, width - 1);
    const x1 = clamp(Math.ceil(cx + rx), 0, width - 1);
    for (let y = y0; y <= y1; y++) {
      const dy = (y - cy) / ry;
      const dy2 = dy * dy;
      const row = y * width;
      for (let x = x0; x <= x1; x++) {
        const dx = (x - cx) / rx;
        if (dx * dx + dy2 <= 1) {
          support[row + x] = 1;
          safeSil[row + x] = 1;
        }
      }
    }
  }

  // Compute PER-COLUMN top silhouette row from the combined rest silhouette (`head | frontHair | backHair`)
  // so cavity sealing follows the exact curved head/hair crown contour (never a flat horizontal top line
  // across sky, while still sealing upper temples behind a bald head when back hair rises above it!).
  const colTopY = new Int32Array(width).fill(height);
  const crownScanTop = Math.max(0, Math.floor(cy - headRy * 1.45));
  const crownScanBot = Math.min(height - 1, Math.ceil(cy));
  for (let x = 0; x < width; x++) {
    for (let y = crownScanTop; y <= crownScanBot; y++) {
      const gp = y * width + x;
      if (
        (hasExplicitSupport ? restOccluder[gp] || backBin[gp] : backBin[gp]) ||
        (frontHairRgba && frontHairRgba[gp * 4 + 3] > 180)
      ) {
        colTopY[x] = y + 6;
        break;
      }
    }
  }

  const yMin = clamp(Math.floor(cy - headRy * 1.15), 2, height - 3);
  const yMax = clamp(Math.ceil(landmarks.chinY + headRy * 0.42), yMin + 8, height - 3);
  const maxHalfSpan = Math.round(headRx * 1.38);
  const cxInt = clamp(Math.round(cx), 2, width - 3);
  const xLimL = Math.max(0, cxInt - maxHalfSpan);
  const xLimR = Math.min(width - 1, cxInt + maxHalfSpan);

  // Skip completely empty or near-empty rear hair plates so we never invent hair from scratch.
  let opaqueHairCount = 0;
  for (let y = yMin; y <= yMax; y++) {
    const row = y * width;
    for (let x = xLimL; x <= xLimR; x++) {
      if (backRgba[(row + x) * 4 + 3] > 210) opaqueHairCount++;
    }
  }
  if (opaqueHairCount < Math.max(120, Math.round(headRx * 2))) {
    return out;
  }

  // Step 1: Flood-fill exterior transparent air from all 4 image borders so exterior air (such as
  // open-bottom bob flanks & lower curl gaps) is strictly distinguished from enclosed interior cavities.
  const exteriorAir = new Uint8Array(total);
  {
    const q = new Int32Array(total);
    let qh = 0;
    let qt = 0;
    const seedBorder = (pos: number) => {
      if (exteriorAir[pos] || backRgba[pos * 4 + 3] >= 200) return;
      exteriorAir[pos] = 1;
      q[qt++] = pos;
    };
    for (let x = 0; x < width; x++) {
      seedBorder(x);
      seedBorder((height - 1) * width + x);
    }
    for (let y = 0; y < height; y++) {
      seedBorder(y * width);
      seedBorder(y * width + (width - 1));
    }
    while (qh < qt) {
      const p = q[qh++];
      const px = p % width;
      const py = (p - px) / width;
      const nbs = [
        px > 0 ? p - 1 : -1,
        px + 1 < width ? p + 1 : -1,
        py > 0 ? p - width : -1,
        py + 1 < height ? p + width : -1,
      ];
      for (let k = 0; k < 4; k++) {
        const np = nbs[k];
        if (np < 0 || exteriorAir[np] || backRgba[np * 4 + 3] >= 200) continue;
        exteriorAir[np] = 1;
        q[qt++] = np;
      }
    }
  }

  // Step 2: Build `sealMask` covering:
  // (a) Enclosed 360° interior pockets (`!exteriorAir`) inside `[xLimL..xLimR] x [yMin..yMax]` whose
  //     area predominantly overlaps `restOccluder` (>= 45% overlap — genuine face/skull cavities,
  //     NOT exterior curl loops between twin-tails and ears!). Every pixel of an accepted enclosed
  //     pocket is strictly inside `backRgba`'s own opaque hair ring AND `safeSil`, so it can NEVER
  //     leak into sky while still sealing temple pockets cleanly for ±30° head turns!
  // (b) U-shaped cutouts open at the bottom behind the neck/chin (`exteriorAir === 1`): strictly
  //     inside `support` (covered at 0° rest by head/frontHair AND >= 3px inside the silhouette),
  //     below `colTopY[x]`, above `chinY + 4`, covered overhead by opaque back hair on that column,
  //     and bracketed on BOTH left and right on that row by opaque back hair walls!
  const interiorCand = new Uint8Array(total);
  for (let y = yMin; y <= yMax; y++) {
    const row = y * width;
    for (let x = xLimL; x <= xLimR; x++) {
      const gp = row + x;
      if (!exteriorAir[gp] && backRgba[gp * 4 + 3] < 220 && safeSil[gp]) {
        interiorCand[gp] = 1;
      }
    }
  }
  const interiorComps = findComponents(interiorCand, width, height, 12);
  const fullSkullInteriorIds = new Set<number>();
  const peripheralClippedIds = new Set<number>();
  for (const comp of interiorComps.components) {
    let overlap = 0;
    for (let y = comp.y0; y <= comp.y1; y++) {
      const row = y * width;
      for (let x = comp.x0; x <= comp.x1; x++) {
        const gp = row + x;
        if (
          interiorComps.labels[gp] === comp.id &&
          (hasExplicitSupport ? restOccluder[gp] : support[gp])
        ) {
          overlap++;
        }
      }
    }
    const frac = overlap / Math.max(1, comp.count);
    const isCentralSkull =
      Math.abs(comp.cx - cx) <= headRx * 0.55 &&
      comp.cy >= cy - headRy * 0.8 &&
      comp.cy <= landmarks.chinY;
    if (frac >= 0.85 || (frac >= 0.45 && isCentralSkull)) {
      fullSkullInteriorIds.add(comp.id);
    } else if (frac >= 0.45) {
      // Peripheral curl pocket overlapping the edge of the head: clip strictly to `restOccluder`
      // so exterior transparent curl loops stay 100% transparent!
      peripheralClippedIds.add(comp.id);
    }
  }

  const hasHairAbove = new Uint8Array(total);
  for (let x = xLimL; x <= xLimR; x++) {
    let seenHair = false;
    for (let y = Math.max(0, yMin - 16); y <= yMax; y++) {
      const gp = y * width + x;
      if (backRgba[gp * 4 + 3] > 210) seenHair = true;
      else if (seenHair && y >= yMin) hasHairAbove[gp] = 1;
    }
  }

  const sealMask = new Uint8Array(total);
  const allowFill = new Uint8Array(total);
  const openArchMaxY = clamp(Math.round(landmarks.chinY + 4), yMin, yMax);
  for (let y = yMin; y <= yMax; y++) {
    const row = y * width;
    let outerLeftHair = -1;
    let outerRightHair = -1;
    for (let x = xLimL; x <= xLimR; x++) {
      if (backRgba[(row + x) * 4 + 3] > 210) {
        if (outerLeftHair < 0) outerLeftHair = x;
        outerRightHair = x;
      }
    }
    const hasTwoSidedHair = outerLeftHair >= 0 && outerRightHair > outerLeftHair + 3;
    for (let x = xLimL; x <= xLimR; x++) {
      const gp = row + x;
      if (!safeSil[gp]) continue;
      const cid = interiorComps.labels[gp];
      if (fullSkullInteriorIds.has(cid)) {
        sealMask[gp] = 1;
        allowFill[gp] = 1;
      } else if (
        peripheralClippedIds.has(cid) &&
        (hasExplicitSupport ? restOccluder[gp] : support[gp])
      ) {
        sealMask[gp] = 1;
        allowFill[gp] = 1;
      } else if (
        hasTwoSidedHair &&
        x > outerLeftHair &&
        x < outerRightHair &&
        y >= colTopY[x] &&
        y <= openArchMaxY &&
        backRgba[gp * 4 + 3] < 220 &&
        ((support[gp] && hasHairAbove[gp]) || (headOnlySupport != null && headOnlySupport[gp]))
      ) {
        // Also seal two-sided open-top hairstyles strictly inside the eroded head silhouette so
        // ±30° yaw never opens a transparent temple slit while exterior sky corners stay transparent!
        sealMask[gp] = 1;
        allowFill[gp] = 1;
      }
    }
  }
  const sealDil = dilateMask(sealMask, width, height, 2);
  // Allow 2px rim sealing ONLY inside `safeSil` (and never outside `restOccluder | backBin`!).
  for (let i = 0; i < total; i++) {
    if (sealDil[i] && safeSil[i] && (allowFill[i] || backBin[i] || support[i])) {
      allowFill[i] = 1;
    }
  }

  // Step 3: Estimate dominant interior hair color via 3D RGB clustering — prioritizing hair pixels
  // immediately bordering the cavity (`sealAdjRing`) so large green ribbons far from the cavity
  // cannot hijack a thin brown hair ring's fill color!
  const sealAdjRing = dilateMask(sealMask, width, height, 8);
  type HairColorCluster = { count: number; sumR: number; sumG: number; sumB: number };
  const sampleHairPalette = (onlyAdjacent: boolean): HairColorCluster | undefined => {
    const colorClusters: HairColorCluster[] = [];
    const clusterRadius = 34;
    const step = onlyAdjacent ? 1 : 2;
    for (let y = yMin; y <= yMax; y += step) {
      const row = y * width;
      for (let x = xLimL; x <= xLimR; x += step) {
        const gp = row + x;
        if (onlyAdjacent && (!sealAdjRing[gp] || sealMask[gp])) continue;
        const idx = gp * 4;
        if (backRgba[idx + 3] <= 235) continue;
        const r = backRgba[idx];
        const g = backRgba[idx + 1];
        const b = backRgba[idx + 2];
        let best: HairColorCluster | null = null;
        let bestDist = clusterRadius;
        for (let i = 0; i < colorClusters.length; i++) {
          const c = colorClusters[i];
          const d = Math.hypot(r - c.sumR / c.count, g - c.sumG / c.count, b - c.sumB / c.count);
          if (d <= bestDist) {
            bestDist = d;
            best = c;
          }
        }
        if (best) {
          best.count++;
          best.sumR += r;
          best.sumG += g;
          best.sumB += b;
        } else if (colorClusters.length < 24) {
          colorClusters.push({ count: 1, sumR: r, sumG: g, sumB: b });
        }
      }
    }
    colorClusters.sort((a, b) => b.count - a.count);
    return colorClusters[0];
  };
  const adjCluster = sampleHairPalette(true);
  const domCluster = adjCluster && adjCluster.count >= 24 ? adjCluster : sampleHairPalette(false);
  const fallR = domCluster ? Math.round(domCluster.sumR / domCluster.count) : 110;
  const fallG = domCluster ? Math.round(domCluster.sumG / domCluster.count) : 78;
  const fallB = domCluster ? Math.round(domCluster.sumB / domCluster.count) : 64;
  const domLum = fallR * 0.299 + fallG * 0.587 + fallB * 0.114;
  const shade = domLum < 45 ? 0.94 : domLum > 205 ? 0.93 : 0.88;

  // Estimate smooth upper-crown vs lower-nape hair tone (all pixels near the dominant hair cluster)
  // so fallback cavity shading forms a silky, band-free 2D vertical gradient instead of row-by-row stripes!
  const midY = (yMin + yMax) * 0.5;
  let topRSum = 0,
    topGSum = 0,
    topBSum = 0,
    topCnt = 0;
  let botRSum = 0,
    botGSum = 0,
    botBSum = 0,
    botCnt = 0;
  for (let y = yMin; y <= yMax; y += 2) {
    const row = y * width;
    for (let x = xLimL; x <= xLimR; x += 2) {
      const idx = (row + x) * 4;
      if (backRgba[idx + 3] <= 235) continue;
      const r = backRgba[idx];
      const g = backRgba[idx + 1];
      const b = backRgba[idx + 2];
      if (Math.hypot(r - fallR, g - fallG, b - fallB) >= 58) continue;
      if (y < midY) {
        topRSum += r;
        topGSum += g;
        topBSum += b;
        topCnt++;
      } else {
        botRSum += r;
        botGSum += g;
        botBSum += b;
        botCnt++;
      }
    }
  }
  const topR = topCnt >= 16 ? topRSum / topCnt : fallR;
  const topG = topCnt >= 16 ? topGSum / topCnt : fallG;
  const topB = topCnt >= 16 ? topBSum / topCnt : fallB;
  const botR = botCnt >= 16 ? botRSum / botCnt : fallR;
  const botG = botCnt >= 16 ? botGSum / botCnt : fallG;
  const botB = botCnt >= 16 ? botBSum / botCnt : fallB;

  // Step 4: Fill sealed cavity runs strictly inside `allowFill` using a smooth 2D vertical-gradient
  // inner hair tone (zero horizontal banding!) while cleanly overwriting 1–2px white cutout fringes.
  const sealRimOuter = dilateMask(sealMask, width, height, 3);
  const ySpan = Math.max(1, yMax - yMin);
  for (let y = yMin; y <= yMax; y++) {
    const row = y * width;
    const ty = clamp((y - yMin) / ySpan, 0, 1);
    const baseR = (topR + (botR - topR) * ty) * shade;
    const baseG = (topG + (botG - topG) * ty) * shade;
    const baseB = (topB + (botB - topB) * ty) * shade;
    for (let px = xLimL; px <= xLimR; px++) {
      const gp = row + px;
      if (!sealRimOuter[gp] || !allowFill[gp]) continue;
      const idx = gp * 4;
      const curA = out[idx + 3];
      const curLum = out[idx] * 0.299 + out[idx + 1] * 0.587 + out[idx + 2] * 0.114;
      const curSat =
        Math.max(out[idx], out[idx + 1], out[idx + 2]) -
        Math.min(out[idx], out[idx + 1], out[idx + 2]);
      const isWhiteRimFringe = !sealMask[gp] && curLum > domLum + 32 && curLum > 175 && curSat < 38;
      if (curA >= 248 && !isWhiteRimFringe) continue;
      // Subtle center-deepened inner hair shading (natural cast shadow behind head, zero stripes!).
      const dxNorm = (px - cx) / Math.max(1, headRx);
      const radialShade = 0.94 + 0.06 * clamp(dxNorm * dxNorm, 0, 1);
      const fr = clamp(Math.round(baseR * radialShade), 0, 255);
      const fg = clamp(Math.round(baseG * radialShade), 0, 255);
      const fb = clamp(Math.round(baseB * radialShade), 0, 255);
      if (curA < 24 || isWhiteRimFringe || (curA < 235 && curLum > domLum + 36)) {
        out[idx] = fr;
        out[idx + 1] = fg;
        out[idx + 2] = fb;
        out[idx + 3] = 255;
      } else {
        const aNorm = curA / 255;
        out[idx] = Math.round(out[idx] * aNorm + fr * (1 - aNorm));
        out[idx + 1] = Math.round(out[idx + 1] * aNorm + fg * (1 - aNorm));
        out[idx + 2] = Math.round(out[idx + 2] * aNorm + fb * (1 - aNorm));
        out[idx + 3] = 255;
      }
    }
  }

  return out;
}
