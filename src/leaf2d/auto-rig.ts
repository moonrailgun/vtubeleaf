import {
  computeReconstructionFidelity,
  constrainBackHairToPortrait,
  decomposeHeadBaseParts,
  deduplicateHairLayers,
  extractFineFacialLayers,
  sealBackHairHeadCavity,
  splitBackHairLayers,
  splitFrontHairLayers,
} from './decompose.ts';
import {
  buildRigSpecFromLandmarks,
  computeOpaqueBounds,
  estimateLandmarksHeuristic,
  hasNativeAlpha,
  inferLayerRole,
  removeSolidBackground,
  shouldRemoveInteriorHoles,
  snapAnimeEyesAndMouth,
  type DetectedFacialLandmarks,
} from './matting.ts';
import { buildDefaultActionBundle } from './presets.ts';
import {
  DEFAULT_LEAF2D_PARAMETERS,
  DEFAULT_LEAF2D_PHYSICS,
  type Leaf2DBone,
  type Leaf2DDocument,
  type Leaf2DLayerRole,
  type Leaf2DLayerSpec,
  type Vec2,
} from './types.ts';

export type AutoRigLayerInput = {
  id?: string;
  name: string;
  role?: Leaf2DLayerRole;
  bytes: Uint8Array;
  mimeType?: string;
  /** Lock exact 1:1 canvas coordinates without running color-diff alignment (used for diff-extracted sub-layers). */
  skipAutoAlign?: boolean;
  /** True when `bytes` was already matted/extracted upstream so background keying must not re-run. */
  hasPreparedAlpha?: boolean;
};

export type Leaf2DPackage = {
  slug: string;
  name: string;
  entryFile: string;
  document: Leaf2DDocument;
  /** Map of relative resource path -> binary bytes (PNG or UTF-8 JSON). */
  files: Map<string, Uint8Array>;
  /** Optional map of layer ID -> whether the original uploaded image already had native alpha. */
  layerNativeAlpha?: Record<string, boolean>;
};

export function uint8ToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(chunks.join(''));
}

export function base64ToUint8(base64: string): Uint8Array {
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

const ROLE_ORDER: Record<Leaf2DLayerRole, number> = {
  tail: 0,
  wingL: 1,
  wingR: 2,
  backHair: 3,
  hairTailL: 4,
  hairTailR: 5,
  legs: 6,
  neck: 7,
  body: 8,
  earL: 9,
  earR: 10,
  head: 11,
  blush: 12,
  nose: 13,
  eyeL: 14,
  eyeR: 15,
  irisL: 16,
  irisR: 17,
  eyeHighlightL: 18,
  eyeHighlightR: 19,
  eyelidLowerL: 20,
  eyelidLowerR: 21,
  eyelidL: 22,
  eyelidR: 23,
  eyeClosedL: 24,
  eyeClosedR: 25,
  browL: 26,
  browR: 27,
  mouth: 28,
  mouthCavity: 29,
  mouthTongue: 30,
  mouthTeeth: 31,
  mouthOpen: 32,
  hairSideL: 33,
  hairSideR: 34,
  bangs: 35,
  hair: 36,
  accessory: 37,
  custom: 38,
};

export function defaultBoneForRole(role: Leaf2DLayerRole): Leaf2DBone {
  switch (role) {
    case 'legs':
      return 'root';
    case 'neck':
    case 'body':
    case 'wingL':
    case 'wingR':
    case 'tail':
      return 'body';
    default:
      return 'head';
  }
}

export function defaultDepthForRole(role: Leaf2DLayerRole): number {
  switch (role) {
    case 'backHair':
      return -0.22;
    case 'hairTailL':
    case 'hairTailR':
      return -0.16;
    case 'earL':
    case 'earR':
      return -0.08;
    case 'nose':
      return 1.22;
    case 'eyelidLowerL':
    case 'eyelidLowerR':
    case 'eyelidL':
    case 'eyelidR':
    case 'eyeClosedL':
    case 'eyeClosedR':
    case 'browL':
    case 'browR':
      return 1.03;
    case 'bangs':
    case 'hair':
    case 'hairSideL':
    case 'hairSideR':
      return 1.06;
    case 'accessory':
      return 1.15;
    default:
      return 1;
  }
}

function defaultStepForRole(role: Leaf2DLayerRole): number {
  switch (role) {
    case 'nose':
    case 'eyeL':
    case 'eyeR':
    case 'irisL':
    case 'irisR':
    case 'eyeHighlightL':
    case 'eyeHighlightR':
    case 'eyelidLowerL':
    case 'eyelidLowerR':
    case 'eyelidL':
    case 'eyelidR':
    case 'eyeClosedL':
    case 'eyeClosedR':
    case 'browL':
    case 'browR':
    case 'mouth':
    case 'mouthCavity':
    case 'mouthTongue':
    case 'mouthTeeth':
    case 'mouthOpen':
      return 4;
    case 'earL':
    case 'earR':
    case 'neck':
    case 'head':
      return 6;
    case 'bangs':
    case 'hair':
    case 'hairSideL':
    case 'hairSideR':
    case 'body':
      return 8;
    default:
      return 10;
  }
}

async function bytesToCanvas(
  bytes: Uint8Array,
  mimeType = 'image/png',
): Promise<{
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
}> {
  const url = URL.createObjectURL(
    new Blob(
      [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
      { type: mimeType },
    ),
  );
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    // Cap huge inputs to 2048px on the long edge so meshes & textures stay crisp and fast.
    const maxDim = 2048;
    const scale = Math.min(1, maxDim / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(image, 0, 0, width, height);
    return { canvas, ctx, width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png'),
  );
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Attempts local MediaPipe FaceLandmarker inference on a still character canvas.
 * Returns null gracefully if MediaPipe isn't available or doesn't detect a stylized anime face.
 */
async function detectLandmarksWithMediaPipe(
  canvas: HTMLCanvasElement,
): Promise<DetectedFacialLandmarks | null> {
  try {
    const vision = await import('@mediapipe/tasks-vision');
    const fileset = await vision.FilesetResolver.forVisionTasks('/runtime/mediapipe/wasm');
    const landmarker = await vision.FaceLandmarker.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath: '/runtime/mediapipe/face_landmarker.task',
        delegate: 'CPU',
      },
      runningMode: 'IMAGE',
      numFaces: 1,
      minFaceDetectionConfidence: 0.25,
      minFacePresenceConfidence: 0.25,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: false,
    });
    try {
      const detectOnRegion = (
        target: HTMLCanvasElement,
        ox: number,
        oy: number,
        rw: number,
        rh: number,
      ): DetectedFacialLandmarks | null => {
        const result = landmarker.detect(target);
        const pts = result.faceLandmarks?.[0];
        if (!pts || pts.length < 468) return null;
        const pt = (index: number): Vec2 => [ox + pts[index].x * rw, oy + pts[index].y * rh];
        const avg = (indices: number[]): Vec2 => {
          let sx = 0,
            sy = 0;
          for (const i of indices) {
            sx += ox + pts[i].x * rw;
            sy += oy + pts[i].y * rh;
          }
          return [sx / indices.length, sy / indices.length];
        };

        // Note: image-space left side is the character's right eye (MediaPipe indices 33/133/159/145).
        const lOuter = pt(33);
        const lInner = pt(133);
        const lTop = pt(159);
        const lBot = pt(145);
        const eyeLCenter: Vec2 = [(lOuter[0] + lInner[0]) / 2, (lTop[1] + lBot[1]) / 2];
        const eyeLRx = Math.max(6, Math.hypot(lInner[0] - lOuter[0], lInner[1] - lOuter[1]) * 0.62);
        const eyeLRy = Math.max(eyeLRx * 0.62, Math.abs(lBot[1] - lTop[1]) * 0.95);
        const eyeLRot = (Math.atan2(lInner[1] - lOuter[1], lInner[0] - lOuter[0]) * 180) / Math.PI;

        const rInner = pt(362);
        const rOuter = pt(263);
        const rTop = pt(386);
        const rBot = pt(374);
        const eyeRCenter: Vec2 = [(rOuter[0] + rInner[0]) / 2, (rTop[1] + rBot[1]) / 2];
        const eyeRRx = Math.max(6, Math.hypot(rOuter[0] - rInner[0], rOuter[1] - rInner[1]) * 0.62);
        const eyeRRy = Math.max(eyeRRx * 0.62, Math.abs(rBot[1] - rTop[1]) * 0.95);
        const eyeRRot = (Math.atan2(rOuter[1] - rInner[1], rOuter[0] - rInner[0]) * 180) / Math.PI;

        const browLCenter = avg([70, 63, 105, 66, 107]);
        const browRCenter = avg([336, 296, 334, 293, 300]);

        const mLeft = pt(61);
        const mRight = pt(291);
        const mTop = pt(13);
        const mBot = pt(14);
        const mouthCenter: Vec2 = [(mLeft[0] + mRight[0]) / 2, (mTop[1] + mBot[1]) / 2];
        const mouthRx = Math.max(5, Math.hypot(mRight[0] - mLeft[0], mRight[1] - mLeft[1]) * 0.56);
        const mouthRy = Math.max(mouthRx * 0.58, Math.abs(mBot[1] - mTop[1]) * 0.9);
        const mouthRot = (Math.atan2(mRight[1] - mLeft[1], mRight[0] - mLeft[0]) * 180) / Math.PI;

        const forehead = pt(10);
        const chin = pt(152);
        const templeL = pt(234);
        const templeR = pt(454);
        const headCenter: Vec2 = [(templeL[0] + templeR[0]) / 2, (forehead[1] + chin[1]) / 2];
        const headRx = Math.max(24, Math.abs(templeR[0] - templeL[0]) * 0.58);
        const headRy = Math.max(28, Math.abs(chin[1] - forehead[1]) * 0.58);

        const cheekL = pt(50);
        const cheekR = pt(280);

        return {
          eyeL: { center: eyeLCenter, radius: [eyeLRx, eyeLRy], rotation: eyeLRot },
          eyeR: { center: eyeRCenter, radius: [eyeRRx, eyeRRy], rotation: eyeRRot },
          browL: { center: browLCenter, radius: [eyeLRx * 0.95, eyeLRy * 0.55] },
          browR: { center: browRCenter, radius: [eyeRRx * 0.95, eyeRRy * 0.55] },
          mouth: { center: mouthCenter, radius: [mouthRx, mouthRy], rotation: mouthRot },
          cheekL: { center: cheekL, radius: [eyeLRx * 0.65, eyeLRy * 0.55] },
          cheekR: { center: cheekR, radius: [eyeRRx * 0.65, eyeRRy * 0.55] },
          headCenter,
          headRadius: [headRx, headRy],
          neck: [headCenter[0], chin[1] + headRy * 0.22],
          chinY: chin[1],
          confidence: 'mediapipe',
        };
      };

      const full = detectOnRegion(canvas, 0, 0, canvas.width, canvas.height);
      if (full) return full;

      // Full-body portraits often have a small head in the upper 45%: retry zoomed-in on upper body!
      if (canvas.height > canvas.width * 1.15) {
        const cx = Math.round(canvas.width * 0.1);
        const cw = Math.max(64, Math.round(canvas.width * 0.8));
        const ch = Math.max(64, Math.round(canvas.height * 0.45));
        const crop = document.createElement('canvas');
        crop.width = cw;
        crop.height = ch;
        crop.getContext('2d')!.drawImage(canvas, cx, 0, cw, ch, 0, 0, cw, ch);
        return detectOnRegion(crop, cx, 0, cw, ch);
      }
      return null;
    } finally {
      landmarker.close();
    }
  } catch {
    return null;
  }
}

/**
 * Coarse-to-fine alignment of a split part canvas onto a reference canvas when dimensions or
 * framing differ (e.g. Nano Banana 3 layer-split PNGs that crop/rescale parts slightly).
 */
function alignPartToReference(
  partCanvas: HTMLCanvasElement,
  refCanvas: HTMLCanvasElement,
): { scale: number; anchor: Vec2; position: Vec2 } {
  const pw = partCanvas.width;
  const ph = partCanvas.height;
  const rw = refCanvas.width;
  const rh = refCanvas.height;

  const pCtx = partCanvas.getContext('2d', { willReadFrequently: true })!;
  const pData = pCtx.getImageData(0, 0, pw, ph).data;
  const [bx0, by0, bx1, by1] = computeOpaqueBounds(pData, pw, ph, 16);
  const anchor: Vec2 = [(bx0 + bx1) / 2, (by0 + by1) / 2];

  // Fast path: identical dimensions -> test if identity alignment already has low color error.
  const rCtx = refCanvas.getContext('2d', { willReadFrequently: true })!;
  const rData = rCtx.getImageData(0, 0, rw, rh).data;

  // Sample up to 900 opaque pixels from the part for fast coordinate-descent alignment.
  const samplePts: number[] = [];
  const sampleCols: number[] = [];
  const stepX = Math.max(1, Math.floor((bx1 - bx0) / 30));
  const stepY = Math.max(1, Math.floor((by1 - by0) / 30));
  for (let y = by0; y < by1; y += stepY) {
    const row = y * pw;
    for (let x = bx0; x < bx1; x += stepX) {
      const idx = (row + x) * 4;
      if (pData[idx + 3] > 210) {
        samplePts.push(x - anchor[0], y - anchor[1]);
        sampleCols.push(pData[idx], pData[idx + 1], pData[idx + 2]);
      }
    }
  }
  const n = samplePts.length / 2;
  if (n < 20) {
    return {
      scale: rw / Math.max(1, pw),
      anchor,
      position: [(anchor[0] / Math.max(1, pw)) * rw, (anchor[1] / Math.max(1, ph)) * rh],
    };
  }

  const evalAt = (scale: number, px: number, py: number): { loss: number; matchRatio: number } => {
    let total = 0;
    let matched = 0;
    for (let i = 0; i < n; i++) {
      const rx = Math.round(px + samplePts[i * 2] * scale);
      const ry = Math.round(py + samplePts[i * 2 + 1] * scale);
      if (rx < 0 || ry < 0 || rx >= rw || ry >= rh) {
        total += 160;
        continue;
      }
      const rIdx = (ry * rw + rx) * 4;
      const diff =
        Math.abs(rData[rIdx] - sampleCols[i * 3]) +
        Math.abs(rData[rIdx + 1] - sampleCols[i * 3 + 1]) +
        Math.abs(rData[rIdx + 2] - sampleCols[i * 3 + 2]);
      if (diff <= 48) matched++;
      // Cap per-pixel error so pixels occluded by front layers don't pull alignment away!
      total += Math.min(diff, 150);
    }
    return { loss: total / n, matchRatio: matched / n };
  };
  const lossAt = (scale: number, px: number, py: number): number => {
    const res = evalAt(scale, px, py);
    // Favor true multi-region pixel matches while resisting scale collapse into a uniform patch.
    return res.loss - res.matchRatio * 42;
  };

  const baseScale = Math.min(rw / pw, rh / ph);
  let bestScale = pw === rw && ph === rh ? 1 : baseScale;
  let bestPx = pw === rw && ph === rh ? anchor[0] : (anchor[0] / pw) * rw;
  let bestPy = pw === rw && ph === rh ? anchor[1] : (anchor[1] / ph) * rh;
  const idEval = evalAt(bestScale, bestPx, bestPy);
  let bestLoss = idEval.loss - idEval.matchRatio * 42;

  // Same-canvas AI layer edits (e.g. bald head with inpainted forehead/collarbone, or occluded back hair)
  // already share the reference pixel grid: even when 50%+ of the part is occluded in the full portrait,
  // visible regions (eyes, cheeks, collar, hair tips) match cleanly at identity scale = 1.
  if (pw === rw && ph === rh && (idEval.matchRatio >= 0.16 || idEval.loss < 40)) {
    return {
      scale: 1,
      anchor: [Number(anchor[0].toFixed(1)), Number(anchor[1].toFixed(1))],
      position: [Number(anchor[0].toFixed(1)), Number(anchor[1].toFixed(1))],
    };
  }

  // Coarse grid search only when dimensions differ or framing is genuinely unaligned.
  const minScale = baseScale * 0.65;
  const maxScale = baseScale * 1.4;
  for (let s = minScale; s <= maxScale; s += (maxScale - minScale) / 10) {
    for (let dy = -rh * 0.25; dy <= rh * 0.25; dy += rh * 0.05) {
      for (let dx = -rw * 0.25; dx <= rw * 0.25; dx += rw * 0.05) {
        const px = rw * 0.5 + dx;
        const py = rh * 0.5 + dy;
        const l = lossAt(s, px, py);
        if (l < bestLoss) {
          bestLoss = l;
          bestScale = s;
          bestPx = px;
          bestPy = py;
        }
      }
    }
  }

  // Coordinate-descent sub-pixel refinement (bounded within [minScale, maxScale]).
  let stepS = 0.04;
  let stepP = Math.max(4, rw * 0.015);
  for (let round = 0; round < 6; round++) {
    let improved = true;
    while (improved) {
      improved = false;
      for (const ds of [-stepS, stepS]) {
        const s = Math.min(maxScale, Math.max(minScale, bestScale + ds));
        const l = lossAt(s, bestPx, bestPy);
        if (l < bestLoss) {
          bestLoss = l;
          bestScale = s;
          improved = true;
        }
      }
      for (const dx of [-stepP, stepP]) {
        const l = lossAt(bestScale, bestPx + dx, bestPy);
        if (l < bestLoss) {
          bestLoss = l;
          bestPx += dx;
          improved = true;
        }
      }
      for (const dy of [-stepP, stepP]) {
        const l = lossAt(bestScale, bestPx, bestPy + dy);
        if (l < bestLoss) {
          bestLoss = l;
          bestPy += dy;
          improved = true;
        }
      }
    }
    stepS *= 0.5;
    stepP *= 0.5;
  }

  return {
    scale: Number(bestScale.toFixed(4)),
    anchor: [Number(anchor[0].toFixed(1)), Number(anchor[1].toFixed(1))],
    position: [Number(bestPx.toFixed(1)), Number(bestPy.toFixed(1))],
  };
}

function sanitizeSlug(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'AI_Avatar';
}

function createIconCanvas(
  sourceCanvas: HTMLCanvasElement,
  headBox: { X: number; Y: number; Width: number; Height: number },
): HTMLCanvasElement {
  const icon = document.createElement('canvas');
  icon.width = 256;
  icon.height = 256;
  const ctx = icon.getContext('2d')!;
  const side = Math.max(headBox.Width, headBox.Height) * 1.45;
  const cx = headBox.X + headBox.Width / 2;
  const cy = headBox.Y + headBox.Height / 2;
  const sx = Math.max(0, Math.min(sourceCanvas.width - side, cx - side / 2));
  const sy = Math.max(0, Math.min(sourceCanvas.height - side, cy - side / 2));
  const clampedSide = Math.min(side, sourceCanvas.width, sourceCanvas.height);
  ctx.drawImage(sourceCanvas, sx, sy, clampedSide, clampedSide, 0, 0, 256, 256);
  return icon;
}

/**
 * Full 100%-local Auto-Rig pipeline:
 * 1. Decodes all part images & removes solid backgrounds cleanly (preserving native alpha).
 * 2. Aligns parts onto the reference illustration (if provided).
 * 3. Detects facial landmarks via VTubeLeaf's bundled MediaPipe FaceLandmarker + anime heuristic fallback.
 * 4. Synthesizes the complete `.leaf2d.json`, 6 `.exp3.json` expressions, 5 `.motion3.json` motions,
 *    `.cdi3.json` DisplayInfo, and 256x256 `icon.png`.
 */
export async function buildLeaf2DPackage(options: {
  name: string;
  layers: AutoRigLayerInput[];
  reference?: { bytes: Uint8Array; mimeType?: string };
  exactLandmarks?: DetectedFacialLandmarks;
  autoRemoveBackground?: boolean;
  mattingTolerance?: number;
  mouthMode?: 'procedural' | 'squash' | 'layer';
  author?: string;
  generator?: string;
}): Promise<Leaf2DPackage> {
  if (!options.layers.length) throw new Error('At least one layer image is required');

  const autoRemoveBg = options.autoRemoveBackground !== false;
  const tolerance = options.mattingTolerance ?? 36;
  const name = options.name.trim() || 'AI Avatar';
  const slug = sanitizeSlug(name);

  // Prepare reference canvas if supplied.
  let refDecoded:
    | { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; width: number; height: number }
    | undefined;
  if (options.reference) {
    refDecoded = await bytesToCanvas(options.reference.bytes, options.reference.mimeType);
  }

  // Decode & matte each layer.
  const prepared: {
    id: string;
    name: string;
    role: Leaf2DLayerRole;
    canvas: HTMLCanvasElement;
    rgba: Uint8ClampedArray;
    width: number;
    height: number;
    pngBytes: Uint8Array;
    hadNativeAlpha: boolean;
    skipAutoAlign: boolean;
  }[] = [];

  for (let i = 0; i < options.layers.length; i++) {
    const input = options.layers[i];
    const role = input.role ?? inferLayerRole(input.name, i, options.layers.length);
    const decoded = await bytesToCanvas(input.bytes, input.mimeType);
    const imgData = decoded.ctx.getImageData(0, 0, decoded.width, decoded.height);
    let rgba = imgData.data;
    const nativeAlpha =
      !!input.hasPreparedAlpha || hasNativeAlpha(rgba, decoded.width, decoded.height);
    if (autoRemoveBg && !nativeAlpha) {
      rgba = removeSolidBackground(
        rgba,
        decoded.width,
        decoded.height,
        tolerance,
        shouldRemoveInteriorHoles(role),
      );
      decoded.ctx.putImageData(new ImageData(rgba, decoded.width, decoded.height), 0, 0);
    }
    const baseId = input.id?.replace(/[^a-zA-Z0-9_-]/g, '') || `${role}_${i + 1}`;
    const pngBytes = await canvasToPngBytes(decoded.canvas);
    prepared.push({
      id: baseId,
      name: input.name || role,
      role,
      canvas: decoded.canvas,
      rgba,
      width: decoded.width,
      height: decoded.height,
      pngBytes,
      hadNativeAlpha: nativeAlpha,
      skipAutoAlign: !!input.skipAutoAlign,
    });
  }

  // Sort back-to-front by canonical Live2D layer order.
  // When no separate `neck` layer exists (e.g. 4-layer models where collarbone is inside `head`),
  // keep `head` behind `body` so the shirt collar cleanly covers the collarbone!
  const hasSeparateNeck = prepared.some((item) => item.role === 'neck');
  const orderOf = (role: Leaf2DLayerRole) => {
    if (!hasSeparateNeck && role === 'head') return ROLE_ORDER.body - 0.5;
    return ROLE_ORDER[role] ?? 50;
  };
  prepared.sort((a, b) => orderOf(a.role) - orderOf(b.role));

  // Ensure unique layer IDs.
  const usedIds = new Set<string>();
  for (const item of prepared) {
    let candidate = item.id;
    let suffix = 2;
    while (usedIds.has(candidate)) candidate = `${item.id}_${suffix++}`;
    item.id = candidate;
    usedIds.add(candidate);
  }

  const canvasWidth = refDecoded?.width ?? prepared[0].width;
  const canvasHeight = refDecoded?.height ?? prepared[0].height;

  // Build composite reference if user uploaded layers without a separate reference image.
  const compositeCanvas = document.createElement('canvas');
  compositeCanvas.width = canvasWidth;
  compositeCanvas.height = canvasHeight;
  const compositeCtx = compositeCanvas.getContext('2d', { willReadFrequently: true })!;

  const files = new Map<string, Uint8Array>();
  const layerSpecs: Leaf2DLayerSpec[] = [];

  for (const item of prepared) {
    const file = `layers/${item.id}.png`;
    files.set(file, item.pngBytes);

    let scale = 1;
    let anchor: Vec2 = [item.width / 2, item.height / 2];
    let position: Vec2 = [canvasWidth / 2, canvasHeight / 2];
    if (refDecoded && !item.skipAutoAlign) {
      const aligned = alignPartToReference(item.canvas, refDecoded.canvas);
      scale = aligned.scale;
      anchor = aligned.anchor;
      position = aligned.position;
    } else if (item.width !== canvasWidth || item.height !== canvasHeight) {
      scale = Math.min(canvasWidth / item.width, canvasHeight / item.height);
    }

    // Exclude closed eyes, open-mouth sub-layers, and hidden-at-neutral blush from the neutral
    // composite preview, icon thumbnail, and reconstruction fidelity check!
    const isHiddenAtNeutral =
      item.role === 'mouthOpen' ||
      item.role === 'mouthCavity' ||
      item.role === 'mouthTongue' ||
      item.role === 'mouthTeeth' ||
      item.role === 'eyeClosedL' ||
      item.role === 'eyeClosedR' ||
      item.role === 'blush';
    if (!isHiddenAtNeutral) {
      compositeCtx.save();
      compositeCtx.translate(position[0], position[1]);
      compositeCtx.scale(scale, scale);
      compositeCtx.drawImage(item.canvas, -anchor[0], -anchor[1]);
      compositeCtx.restore();
    }

    layerSpecs.push({
      Id: item.id,
      Name: item.name,
      File: file,
      Scale: scale,
      Rotation: 0,
      Anchor: anchor,
      Position: position,
      Step: defaultStepForRole(item.role),
      Bone: defaultBoneForRole(item.role),
      Role: item.role,
      Opacity: 1,
      Depth: defaultDepthForRole(item.role),
      Visible: true,
    });
  }

  const headItem = prepared.find((item) => item.role === 'head') ?? prepared[prepared.length - 1];
  const bodyItem = prepared.find((item) => item.role === 'body');
  const waistItem = prepared.find((item) => item.role === 'legs') ?? bodyItem ?? headItem;
  const hasMouthOpen = prepared.some(
    (item) => item.role === 'mouthOpen' || item.role === 'mouthCavity',
  );

  // Use pixel-exact diff landmarks when available; otherwise run local MediaPipe + anime heuristic.
  let landmarks = options.exactLandmarks;
  if (!landmarks) {
    const isHeadOnly = prepared.length > 1 && headItem.role === 'head';
    const landmarkTargetCanvas = isHeadOnly
      ? headItem.canvas
      : (refDecoded?.canvas ?? compositeCanvas);
    const landmarkTargetRgba = isHeadOnly
      ? headItem.rgba
      : landmarkTargetCanvas
          .getContext('2d', { willReadFrequently: true })!
          .getImageData(0, 0, landmarkTargetCanvas.width, landmarkTargetCanvas.height).data;

    const mpLandmarks = await detectLandmarksWithMediaPipe(landmarkTargetCanvas);
    landmarks = mpLandmarks
      ? snapAnimeEyesAndMouth(
          landmarkTargetRgba,
          landmarkTargetCanvas.width,
          landmarkTargetCanvas.height,
          mpLandmarks,
        )
      : estimateLandmarksHeuristic(
          landmarkTargetRgba,
          landmarkTargetCanvas.width,
          landmarkTargetCanvas.height,
          isHeadOnly,
        );

    // When the user manually imported separate role-tagged facial feature PNGs (`eyeL`, `eyeR`, `mouth`,
    // `browL`, `browR`) aligned with the head canvas, derive exact anchors from those feature layers
    // instead of guessing on a faceless head!
    const measureFeatureLayer = (roles: Leaf2DLayerRole[]) => {
      const layer = prepared.find(
        (item) =>
          roles.includes(item.role) &&
          item.width === headItem.width &&
          item.height === headItem.height,
      );
      if (!layer) return null;
      const [bx, by, bw, bh] = computeOpaqueBounds(layer.rgba, layer.width, layer.height, 40);
      if (bw < 4 || bh < 4) return null;
      return {
        center: [Number((bx + bw * 0.5).toFixed(1)), Number((by + bh * 0.5).toFixed(1))] as Vec2,
        radius: [
          Number(Math.max(6, bw * 0.52).toFixed(1)),
          Number(Math.max(4, bh * 0.52).toFixed(1)),
        ] as Vec2,
      };
    };
    const featEyeL = measureFeatureLayer(['eyeL', 'eyelidL', 'irisL']);
    const featEyeR = measureFeatureLayer(['eyeR', 'eyelidR', 'irisR']);
    const featMouth = measureFeatureLayer(['mouth', 'mouthOpen', 'mouthCavity']);
    const featBrowL = measureFeatureLayer(['browL']);
    const featBrowR = measureFeatureLayer(['browR']);
    if (featEyeL || featEyeR || featMouth || featBrowL || featBrowR) {
      landmarks = {
        ...landmarks,
        eyeL: featEyeL
          ? { ...landmarks.eyeL, center: featEyeL.center, radius: featEyeL.radius }
          : landmarks.eyeL,
        eyeR: featEyeR
          ? { ...landmarks.eyeR, center: featEyeR.center, radius: featEyeR.radius }
          : landmarks.eyeR,
        mouth: featMouth
          ? { ...landmarks.mouth, center: featMouth.center, radius: featMouth.radius }
          : landmarks.mouth,
        browL: featBrowL ?? landmarks.browL,
        browR: featBrowR ?? landmarks.browR,
      };
    }
  }

  const rig = buildRigSpecFromLandmarks({
    headLayerId: headItem.id,
    bodyLayerId: bodyItem?.id,
    waistLayerId: waistItem.id,
    canvasWidth,
    canvasHeight,
    landmarks,
    mouthMode: options.mouthMode ?? (hasMouthOpen ? 'layer' : 'procedural'),
  });

  // Compute scene-space HeadBox for crisp avatar thumbnail framing.
  const headLayerSpec = layerSpecs.find((l) => l.Id === headItem.id)!;
  const headSceneCx =
    headLayerSpec.Position[0] +
    (landmarks.headCenter[0] - headLayerSpec.Anchor[0]) * headLayerSpec.Scale;
  const headSceneCy =
    headLayerSpec.Position[1] +
    (landmarks.headCenter[1] - headLayerSpec.Anchor[1]) * headLayerSpec.Scale;
  const headBox = {
    X: Math.round(headSceneCx - landmarks.headRadius[0] * headLayerSpec.Scale),
    Y: Math.round(headSceneCy - landmarks.headRadius[1] * headLayerSpec.Scale),
    Width: Math.round(landmarks.headRadius[0] * 2 * headLayerSpec.Scale),
    Height: Math.round(landmarks.headRadius[1] * 2 * headLayerSpec.Scale),
  };

  // Generate 256x256 icon.png from the composited character (transparent background!).
  const iconCanvas = createIconCanvas(compositeCanvas, headBox);
  files.set('icon.png', await canvasToPngBytes(iconCanvas));

  // Generate 6 expressions, 5 motions, and DisplayInfo.
  const bundle = buildDefaultActionBundle();
  const encoder = new TextEncoder();
  const cdiFile = `${slug}.cdi3.json`;
  files.set(cdiFile, encoder.encode(JSON.stringify(bundle.displayInfo, null, 2)));

  for (const exp of bundle.expressions) {
    files.set(exp.ref.File, encoder.encode(JSON.stringify(exp.data, null, 2)));
  }
  const motionsMap: Record<string, { File: string; FadeInTime?: number; FadeOutTime?: number }[]> =
    {};
  for (const mot of bundle.motions) {
    files.set(mot.ref.File, encoder.encode(JSON.stringify(mot.data, null, 2)));
    (motionsMap[mot.group] ??= []).push(mot.ref);
  }

  // Compute neutral-pose reconstruction fidelity QA score when a reference illustration was provided.
  let fidelityScore: number | undefined;
  if (refDecoded) {
    const refData = refDecoded.ctx.getImageData(0, 0, canvasWidth, canvasHeight).data;
    const refMatted = hasNativeAlpha(refData, canvasWidth, canvasHeight)
      ? refData
      : removeSolidBackground(refData, canvasWidth, canvasHeight, tolerance, false);
    const compData = compositeCtx.getImageData(0, 0, canvasWidth, canvasHeight).data;
    fidelityScore = computeReconstructionFidelity(refMatted, compData, canvasWidth, canvasHeight);
  }

  const documentObj: Leaf2DDocument = {
    Version: 1,
    Name: name,
    Author: options.author ?? 'VTubeLeaf AI Studio',
    Generator: options.generator ?? 'VTubeLeaf Leaf2D Auto-Rig',
    Canvas: { Width: canvasWidth, Height: canvasHeight },
    HeadBox: headBox,
    ...(fidelityScore !== undefined ? { FidelityScore: fidelityScore } : {}),
    Layers: layerSpecs,
    Rig: rig,
    Physics: DEFAULT_LEAF2D_PHYSICS,
    Parameters: DEFAULT_LEAF2D_PARAMETERS,
    FileReferences: {
      Icon: 'icon.png',
      DisplayInfo: cdiFile,
      Expressions: bundle.expressions.map((e) => e.ref),
      Motions: motionsMap,
    },
  };

  const entryFile = `${slug}.leaf2d.json`;
  files.set(entryFile, encoder.encode(JSON.stringify(documentObj, null, 2)));
  const layerNativeAlpha: Record<string, boolean> = {};
  for (const item of prepared) layerNativeAlpha[item.id] = item.hadNativeAlpha;

  return {
    slug,
    name,
    entryFile,
    document: documentObj,
    files,
    layerNativeAlpha,
  };
}

async function rgbaToPngBytes(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
  return canvasToPngBytes(canvas);
}

async function decodeToTargetSize(
  bytes: Uint8Array,
  mimeType: string,
  targetW: number,
  targetH: number,
): Promise<Uint8ClampedArray<ArrayBuffer>> {
  const decoded = await bytesToCanvas(bytes, mimeType);
  if (decoded.width === targetW && decoded.height === targetH) {
    const data = decoded.ctx.getImageData(0, 0, targetW, targetH).data;
    const copy = new Uint8ClampedArray(data.length);
    copy.set(data);
    return copy;
  }
  const scaled = document.createElement('canvas');
  scaled.width = targetW;
  scaled.height = targetH;
  const sctx = scaled.getContext('2d', { willReadFrequently: true })!;
  sctx.drawImage(decoded.canvas, 0, 0, targetW, targetH);
  const data = sctx.getImageData(0, 0, targetW, targetH).data;
  const copy = new Uint8ClampedArray(data.length);
  copy.set(data);
  return copy;
}

async function tryDecodeToTargetSize(
  bytes: Uint8Array,
  mimeType: string,
  targetW: number,
  targetH: number,
): Promise<Uint8ClampedArray<ArrayBuffer> | undefined> {
  try {
    return await decodeToTargetSize(bytes, mimeType, targetW, targetH);
  } catch {
    return undefined;
  }
}

type Portrait = { bytes: Uint8Array; mimeType: string };

async function mattePortrait(reference: Portrait, w: number, h: number, tolerance: number) {
  const raw = await tryDecodeToTargetSize(reference.bytes, reference.mimeType, w, h);
  return raw && removeSolidBackground(raw, w, h, tolerance, true);
}

/** Decompose aligned structural parts and optional facial edits in the full head's coordinates. */
export async function decomposeFineAiLayers(options: {
  reference?: Portrait;
  backHair?: Portrait;
  body?: Portrait;
  headFull: Portrait;
  frontHair?: Portrait;
  headBlank?: Portrait;
  headNoIris?: Portrait;
  headEyesClosed?: Portrait;
  headMouthOpen?: Portrait;
  tolerance?: number;
}): Promise<{
  layers: AutoRigLayerInput[];
  exactLandmarks?: DetectedFacialLandmarks;
  mouthMode: 'layer' | 'procedural';
}> {
  const tol = options.tolerance ?? 36;
  const headFullDecoded = await bytesToCanvas(options.headFull.bytes, options.headFull.mimeType);
  const W = headFullDecoded.width;
  const H = headFullDecoded.height;
  const headFullRaw = headFullDecoded.ctx.getImageData(0, 0, W, H).data;
  const headFullMatted = hasNativeAlpha(headFullRaw, W, H)
    ? new Uint8ClampedArray(headFullRaw)
    : removeSolidBackground(headFullRaw, W, H, tol, false);

  const layers: AutoRigLayerInput[] = [];
  let exactLandmarks: DetectedFacialLandmarks | undefined;
  let mouthMode: 'layer' | 'procedural' = 'procedural';

  // 1. Facial fine decomposition via zero-drift pixel subtraction!
  // Decode each optional Wave-2 image independently so a single malformed optional PNG never aborts
  // the rest of the rig or prevents graceful fallback to `headFullMatted`.
  let usedBlankHead = false;
  let headSilhouetteMask: Uint8ClampedArray = headFullMatted;
  if (options.headBlank) {
    const headBlankRaw = await tryDecodeToTargetSize(
      options.headBlank.bytes,
      options.headBlank.mimeType,
      W,
      H,
    );
    if (headBlankRaw) {
      const headBlankMatted = hasNativeAlpha(headBlankRaw, W, H)
        ? headBlankRaw
        : removeSolidBackground(headBlankRaw, W, H, tol, false);
      const headNoIrisRaw = options.headNoIris
        ? await tryDecodeToTargetSize(options.headNoIris.bytes, options.headNoIris.mimeType, W, H)
        : undefined;
      const headEyesClosedRaw = options.headEyesClosed
        ? await tryDecodeToTargetSize(
            options.headEyesClosed.bytes,
            options.headEyesClosed.mimeType,
            W,
            H,
          )
        : undefined;
      const headMouthOpenRaw = options.headMouthOpen
        ? await tryDecodeToTargetSize(
            options.headMouthOpen.bytes,
            options.headMouthOpen.mimeType,
            W,
            H,
          )
        : undefined;

      const facial = extractFineFacialLayers({
        width: W,
        height: H,
        headFull: headFullMatted,
        headBlank: headBlankMatted,
        headNoIris: headNoIrisRaw,
        headEyesClosed: headEyesClosedRaw,
        headMouthOpen: headMouthOpenRaw,
      });

      if (facial && facial.layers.length >= 2) {
        usedBlankHead = true;
        const cleanBlank = facial.alignedHeadBlank ?? headBlankMatted;
        headSilhouetteMask = cleanBlank;
        exactLandmarks = facial.landmarks;
        if (facial.hasOpenMouthLayer) mouthMode = 'layer';

        // Further separate blank head into clean jawline-trimmed `head` (`face_base`),
        // `neck` (extended +26px behind chin on body bone), bilateral `earL`/`earR`, and foreground `nose`!
        const headParts = decomposeHeadBaseParts(cleanBlank, W, H, facial.landmarks);

        layers.push({
          id: 'head',
          name: 'Head Base',
          role: 'head',
          bytes: await rgbaToPngBytes(headParts.headRgba, W, H),
          mimeType: 'image/png',
          skipAutoAlign: true,
          hasPreparedAlpha: true,
        });
        for (const hp of headParts.extraLayers) {
          layers.push({
            id: hp.id,
            name: hp.name,
            role: hp.role,
            bytes: await rgbaToPngBytes(hp.rgba, hp.width, hp.height),
            mimeType: 'image/png',
            skipAutoAlign: true,
            hasPreparedAlpha: true,
          });
        }
        for (const fl of facial.layers) {
          layers.push({
            id: fl.id,
            name: fl.name,
            role: fl.role,
            bytes: await rgbaToPngBytes(fl.rgba, fl.width, fl.height),
            mimeType: 'image/png',
            skipAutoAlign: true,
            hasPreparedAlpha: true,
          });
        }
      }
    }
  }

  // Fallback to full head if Wave 2 blank-head diff wasn't available or drifted.
  if (!usedBlankHead) {
    layers.push({
      id: 'head',
      name: 'Head & Face',
      role: 'head',
      bytes: await rgbaToPngBytes(headFullMatted, W, H),
      mimeType: 'image/png',
      skipAutoAlign: true,
      hasPreparedAlpha: true,
    });
  }

  // 2. Body layer
  let bodyMatted: Uint8ClampedArray<ArrayBuffer> | undefined;
  if (options.body) {
    const bodyRaw = await tryDecodeToTargetSize(options.body.bytes, options.body.mimeType, W, H);
    if (bodyRaw) {
      bodyMatted = hasNativeAlpha(bodyRaw, W, H)
        ? bodyRaw
        : removeSolidBackground(bodyRaw, W, H, tol, false);
      layers.push({
        id: 'body',
        name: 'Body & Outfit',
        role: 'body',
        bytes: await rgbaToPngBytes(bodyMatted, W, H),
        mimeType: 'image/png',
        skipAutoAlign: true,
        hasPreparedAlpha: true,
      });
    }
  }

  // Ensure landmarks exist for geometric hair splitting even if Wave 2 fell back.
  const hairLandmarks = exactLandmarks ?? estimateLandmarksHeuristic(headFullMatted, W, H, true);

  // 3 & 4. Back hair + Front hair with automatic duplicate ribbon & top-crown deduplication!
  let backMatted: Uint8ClampedArray<ArrayBuffer> | undefined;
  let frontMatted: Uint8ClampedArray<ArrayBuffer> | undefined;
  if (options.backHair) {
    const backRaw = await tryDecodeToTargetSize(
      options.backHair.bytes,
      options.backHair.mimeType,
      W,
      H,
    );
    if (backRaw) {
      backMatted = hasNativeAlpha(backRaw, W, H)
        ? clearBakedWhiteSkullCutout(backRaw, W, H, hairLandmarks)
        : removeSolidBackground(backRaw, W, H, tol, true);
    }
  }
  if (options.frontHair) {
    const frontRaw = await tryDecodeToTargetSize(
      options.frontHair.bytes,
      options.frontHair.mimeType,
      W,
      H,
    );
    if (frontRaw) {
      frontMatted = hasNativeAlpha(frontRaw, W, H)
        ? frontRaw
        : removeSolidBackground(frontRaw, W, H, tol, true);
    }
  }
  if (backMatted) {
    // Seal any hollow head/face cutout cavity BEFORE top-crown deduplication so crown-tucking
    // can never break open a thin top hair arch before interior cavity detection runs!
    backMatted = sealBackHairHeadCavity(
      backMatted,
      W,
      H,
      hairLandmarks,
      headSilhouetteMask,
      frontMatted,
    );
  }
  if (frontMatted && backMatted) {
    const deduped = deduplicateHairLayers(
      frontMatted,
      backMatted,
      W,
      H,
      hairLandmarks,
      headSilhouetteMask,
    );
    frontMatted = deduped.frontRgba;
    backMatted = deduped.backRgba;
  }

  if (backMatted) {
    if (options.reference && frontMatted && bodyMatted) {
      const portrait = await mattePortrait(options.reference, W, H, tol);
      if (portrait) {
        backMatted = constrainBackHairToPortrait(
          backMatted,
          portrait,
          [headFullMatted, frontMatted, bodyMatted],
          W,
          H,
          hairLandmarks,
        );
      }
    }
    const backParts = splitBackHairLayers(backMatted, W, H, hairLandmarks);
    for (const part of backParts) {
      layers.push({
        id: part.id,
        name: part.name,
        role: part.role,
        bytes: await rgbaToPngBytes(part.rgba, part.width, part.height),
        mimeType: 'image/png',
        skipAutoAlign: true,
        hasPreparedAlpha: true,
      });
    }
  }

  if (frontMatted) {
    const frontParts = splitFrontHairLayers(frontMatted, W, H, hairLandmarks);
    for (const part of frontParts) {
      layers.push({
        id: part.id,
        name: part.name,
        role: part.role,
        bytes: await rgbaToPngBytes(part.rgba, part.width, part.height),
        mimeType: 'image/png',
        skipAutoAlign: true,
        hasPreparedAlpha: true,
      });
    }
  }

  return { layers, exactLandmarks, mouthMode };
}

/**
 * Re-processes a regenerated full `back_hair` image through matting, cavity sealing, crown tucking,
 * and independent twin-tail splitting so regenerating `backHair`, `hairTailL`, or `hairTailR` updates
 * the entire mounted back-hair group atomically without duplicating the whole hair onto a tail slot.
 */
/**
 * When a native-alpha back-hair PNG still contains a baked-in opaque white face cutout (`#FFFFFF`)
 * inside the skull surrounded by non-white hair, clears that white island so `sealBackHairHeadCavity`
 * can fill it seamlessly with shaded inner hair (while preserving genuine white/silver hair!).
 */
function clearBakedWhiteSkullCutout(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
  landmarks: DetectedFacialLandmarks,
): Uint8ClampedArray<ArrayBuffer> {
  const total = width * height;
  if (rgba.length !== total * 4) return rgba;
  let nonWhiteHairPx = 0;
  let whiteHairPx = 0;
  for (let i = 0; i < total; i += 2) {
    const idx = i * 4;
    if (rgba[idx + 3] < 200) continue;
    const r = rgba[idx],
      g = rgba[idx + 1],
      b = rgba[idx + 2];
    if (r >= 248 && g >= 248 && b >= 248) whiteHairPx++;
    else if (r * 0.299 + g * 0.587 + b * 0.114 < 225) nonWhiteHairPx++;
  }
  // If hair itself is white/silver, never touch white pixels!
  if (nonWhiteHairPx < 120 || nonWhiteHairPx < whiteHairPx * 0.5) return rgba;

  const cx = landmarks.headCenter[0];
  const cy = landmarks.headCenter[1];
  const rx = Math.max(24, landmarks.headRadius[0] * 1.05);
  const ry = Math.max(24, landmarks.headRadius[1] * 1.05);
  const x0 = Math.max(0, Math.floor(cx - rx));
  const x1 = Math.min(width - 1, Math.ceil(cx + rx));
  const y0 = Math.max(0, Math.floor(cy - ry));
  const y1 = Math.min(height - 1, Math.ceil(cy + ry));

  const visited = new Uint8Array(total);
  const q = new Int32Array(total);
  let out: Uint8ClampedArray<ArrayBuffer> | null = null;
  for (let y = y0; y <= y1; y++) {
    const row = y * width;
    for (let x = x0; x <= x1; x++) {
      const start = row + x;
      if (visited[start]) continue;
      const s4 = start * 4;
      if (rgba[s4 + 3] < 220 || rgba[s4] < 248 || rgba[s4 + 1] < 248 || rgba[s4 + 2] < 248) {
        continue;
      }
      let qh = 0,
        qt = 0,
        touchesExterior = false,
        touchesDarkHair = 0;
      visited[start] = 1;
      q[qt++] = start;
      while (qh < qt) {
        const p = q[qh++];
        const px = p % width;
        const py = (p - px) / width;
        if (px === 0 || px === width - 1 || py === 0 || py === height - 1) touchesExterior = true;
        const nbs = [
          px > 0 ? p - 1 : -1,
          px + 1 < width ? p + 1 : -1,
          py > 0 ? p - width : -1,
          py + 1 < height ? p + width : -1,
        ];
        for (let k = 0; k < 4; k++) {
          const np = nbs[k];
          if (np < 0) continue;
          const n4 = np * 4;
          if (rgba[n4 + 3] < 40) {
            touchesExterior = true;
            continue;
          }
          if (visited[np]) continue;
          if (rgba[n4] >= 246 && rgba[n4 + 1] >= 246 && rgba[n4 + 2] >= 246) {
            visited[np] = 1;
            q[qt++] = np;
          } else if (rgba[n4] * 0.299 + rgba[n4 + 1] * 0.587 + rgba[n4 + 2] * 0.114 < 215) {
            touchesDarkHair++;
          }
        }
      }
      if (!touchesExterior && qt >= 48 && touchesDarkHair >= 16) {
        if (!out) out = new Uint8ClampedArray(rgba);
        for (let i = 0; i < qt; i++) {
          out[q[i] * 4 + 3] = 0;
        }
      }
    }
  }
  return out ?? rgba;
}

function buildExtractionLandmarksFromDoc(doc: Leaf2DDocument): DetectedFacialLandmarks {
  const h = doc.Rig.Head;
  // Un-invert the 1.15× deformation sphere inflation and neck-fade offset applied in
  // `buildRigSpecFromLandmarks` so regenerating identical art yields the exact same hair split!
  const origRx = h.Sphere.Radius[0] / 1.15;
  const origRy = h.Sphere.Radius[1] / 1.15;
  const origChinY = h.NeckFade[0] - origRy * 0.03;
  return {
    eyeL: { center: h.EyeL.Center, radius: h.EyeL.Radius, rotation: h.EyeL.Rotation ?? 0 },
    eyeR: { center: h.EyeR.Center, radius: h.EyeR.Radius, rotation: h.EyeR.Rotation ?? 0 },
    browL: h.BrowL
      ? { center: h.BrowL.Center, radius: h.BrowL.Radius }
      : {
          center: [h.EyeL.Center[0], h.EyeL.Center[1] - h.EyeL.Radius[1] * 1.45],
          radius: [h.EyeL.Radius[0] * 0.95, h.EyeL.Radius[1] * 0.55],
        },
    browR: h.BrowR
      ? { center: h.BrowR.Center, radius: h.BrowR.Radius }
      : {
          center: [h.EyeR.Center[0], h.EyeR.Center[1] - h.EyeR.Radius[1] * 1.45],
          radius: [h.EyeR.Radius[0] * 0.95, h.EyeR.Radius[1] * 0.55],
        },
    mouth: { center: h.Mouth.Center, radius: h.Mouth.Radius, rotation: h.Mouth.Rotation ?? 0 },
    cheekL: h.CheekL
      ? { center: h.CheekL.Center, radius: h.CheekL.Radius }
      : {
          center: [
            h.EyeL.Center[0] - h.EyeL.Radius[0] * 0.1,
            h.EyeL.Center[1] + h.EyeL.Radius[1] * 1.28,
          ],
          radius: [h.EyeL.Radius[0] * 0.68, h.EyeL.Radius[1] * 0.55],
        },
    cheekR: h.CheekR
      ? { center: h.CheekR.Center, radius: h.CheekR.Radius }
      : {
          center: [
            h.EyeR.Center[0] + h.EyeR.Radius[0] * 0.1,
            h.EyeR.Center[1] + h.EyeR.Radius[1] * 1.28,
          ],
          radius: [h.EyeR.Radius[0] * 0.68, h.EyeR.Radius[1] * 0.55],
        },
    headCenter: h.Sphere.Center,
    headRadius: [origRx, origRy],
    neck: doc.Rig.Neck.Point,
    chinY: origChinY,
    confidence: 'heuristic',
  };
}

/**
 * Re-runs the full back-hair post-processing pipeline (`removeSolidBackground` -> `sealBackHairHeadCavity`
 * -> `deduplicateHairLayers` -> `splitBackHairLayers`) in the mounted head texture's coordinate frame
 * so regenerating or rematting `backHair`, `hairTailL`, or `hairTailR` updates every mounted sibling
 * atomically, preserves newly generated tails even on bob/single-tail layouts, and removes duplicate bows!
 */
export async function resplitBackHairForPackage(
  rawBytes: Uint8Array,
  mimeType: string,
  pkg: Leaf2DPackage,
  tolerance = 36,
  removeBackground = true,
  reference?: Portrait,
): Promise<{
  updates: Map<string, Uint8Array>;
  hadNativeAlpha: boolean;
}> {
  const doc = pkg.document;
  const headLayer = doc.Layers.find((l) => l.Id === doc.Rig.Head.Layer || l.Role === 'head');
  const bangsLayer = doc.Layers.find((l) => l.Role === 'bangs' || l.Role === 'hair');
  const headBytes = headLayer ? pkg.files.get(headLayer.File) : undefined;
  const bangsBytes = bangsLayer ? pkg.files.get(bangsLayer.File) : undefined;

  // Match the head layer's actual texture dimensions (where `doc.Rig.Head` landmarks live!) so scaled
  // pre-aligned parts stay in their exact expected texture coordinate system!
  let W = doc.Canvas.Width;
  let H = doc.Canvas.Height;
  let headRgba: Uint8ClampedArray<ArrayBuffer> | undefined;
  if (headBytes) {
    try {
      const headDecoded = await bytesToCanvas(headBytes, 'image/png');
      W = headDecoded.width;
      H = headDecoded.height;
      headRgba = new Uint8ClampedArray(
        headDecoded.ctx.getImageData(0, 0, W, H).data,
      ) as Uint8ClampedArray<ArrayBuffer>;
    } catch {
      headRgba = undefined;
    }
  }

  const backRaw = await decodeToTargetSize(rawBytes, mimeType, W, H);
  const hadNativeAlpha = hasNativeAlpha(backRaw, W, H);
  const landmarks = buildExtractionLandmarksFromDoc(doc);
  let backMatted =
    !removeBackground || hadNativeAlpha
      ? clearBakedWhiteSkullCutout(backRaw, W, H, landmarks)
      : removeSolidBackground(backRaw, W, H, tolerance, true);

  const bangsRgba = bangsBytes
    ? await tryDecodeToTargetSize(bangsBytes, 'image/png', W, H)
    : undefined;

  backMatted = sealBackHairHeadCavity(backMatted, W, H, landmarks, headRgba, bangsRgba);
  let cleanedBangs: Uint8ClampedArray<ArrayBuffer> | undefined;
  if (bangsRgba) {
    const dedup = deduplicateHairLayers(bangsRgba, backMatted, W, H, landmarks, headRgba);
    backMatted = dedup.backRgba;
    // Check whether deduplication stripped any duplicate ribbon/bow from mounted bangs.
    for (let i = 3; i < bangsRgba.length; i += 4) {
      if (dedup.frontRgba[i] !== bangsRgba[i]) {
        cleanedBangs = dedup.frontRgba;
        break;
      }
    }
  }
  if (reference && removeBackground && headRgba && bangsRgba) {
    const portrait = await mattePortrait(reference, W, H, tolerance);
    if (portrait) {
      const covers = [headRgba, cleanedBangs ?? bangsRgba];
      for (const layer of doc.Layers) {
        if (!['body', 'neck', 'earL', 'earR', 'hairSideL', 'hairSideR'].includes(layer.Role))
          continue;
        const bytes = pkg.files.get(layer.File);
        const rgba = bytes && (await tryDecodeToTargetSize(bytes, 'image/png', W, H));
        if (rgba) covers.push(rgba);
      }
      backMatted = constrainBackHairToPortrait(backMatted, portrait, covers, W, H, landmarks);
    }
  }
  const parts = splitBackHairLayers(backMatted, W, H, landmarks);
  const byRole = new Map<Leaf2DLayerRole, Uint8ClampedArray<ArrayBuffer>>();
  for (const p of parts) byRole.set(p.role, p.rgba);

  const mountedRoles = new Set(doc.Layers.map((l) => l.Role));
  // If regenerating produced a tail partition whose role is NOT currently mounted (e.g. turning a
  // single-tail or bob layout into twin-tails), merge its pixels back into `backHair` so zero hair vanishes!
  const centerRgba = byRole.get('backHair');
  if (centerRgba) {
    for (const tailRole of ['hairTailL', 'hairTailR'] as const) {
      if (mountedRoles.has(tailRole)) continue;
      const orphan = byRole.get(tailRole);
      if (!orphan) continue;
      for (let i = 0; i < centerRgba.length; i += 4) {
        const oa = orphan[i + 3];
        if (oa === 0) continue;
        const ca = centerRgba[i + 3];
        if (oa >= ca) {
          centerRgba[i] = orphan[i];
          centerRgba[i + 1] = orphan[i + 1];
          centerRgba[i + 2] = orphan[i + 2];
          centerRgba[i + 3] = oa;
        }
      }
      byRole.delete(tailRole);
    }
  }

  const emptyPng = await rgbaToPngBytes(new Uint8ClampedArray(W * H * 4), W, H);
  const updates = new Map<string, Uint8Array>();
  for (const l of doc.Layers) {
    if (l.Role !== 'backHair' && l.Role !== 'hairTailL' && l.Role !== 'hairTailR') continue;
    const rgba = byRole.get(l.Role);
    updates.set(l.File, rgba ? await rgbaToPngBytes(rgba, W, H) : emptyPng);
  }
  if (cleanedBangs && bangsLayer) {
    updates.set(bangsLayer.File, await rgbaToPngBytes(cleanedBangs, W, H));
  }
  return { updates, hadNativeAlpha };
}

/**
 * Re-runs front-hair matting, ribbon deduplication against mounted back hair, and detached side-lock
 * splitting atomically across mounted `bangs`, `hairSideL`, and `hairSideR` layers!
 */
export async function resplitFrontHairForPackage(
  rawBytes: Uint8Array,
  mimeType: string,
  pkg: Leaf2DPackage,
  tolerance = 36,
  removeBackground = true,
): Promise<{
  updates: Map<string, Uint8Array>;
  hadNativeAlpha: boolean;
}> {
  const doc = pkg.document;
  const headLayer = doc.Layers.find((l) => l.Id === doc.Rig.Head.Layer || l.Role === 'head');
  const backLayer = doc.Layers.find((l) => l.Role === 'backHair');
  const headBytes = headLayer ? pkg.files.get(headLayer.File) : undefined;
  const backBytes = backLayer ? pkg.files.get(backLayer.File) : undefined;

  let W = doc.Canvas.Width;
  let H = doc.Canvas.Height;
  let headRgba: Uint8ClampedArray<ArrayBuffer> | undefined;
  if (headBytes) {
    try {
      const headDecoded = await bytesToCanvas(headBytes, 'image/png');
      W = headDecoded.width;
      H = headDecoded.height;
      headRgba = new Uint8ClampedArray(
        headDecoded.ctx.getImageData(0, 0, W, H).data,
      ) as Uint8ClampedArray<ArrayBuffer>;
    } catch {
      headRgba = undefined;
    }
  }

  const frontRaw = await decodeToTargetSize(rawBytes, mimeType, W, H);
  const hadNativeAlpha = hasNativeAlpha(frontRaw, W, H);
  let frontMatted =
    !removeBackground || hadNativeAlpha
      ? frontRaw
      : removeSolidBackground(frontRaw, W, H, tolerance, true);

  const landmarks = buildExtractionLandmarksFromDoc(doc);
  const backRgba = backBytes
    ? await tryDecodeToTargetSize(backBytes, 'image/png', W, H)
    : undefined;
  if (backRgba) {
    frontMatted = deduplicateHairLayers(frontMatted, backRgba, W, H, landmarks, headRgba).frontRgba;
  }

  const parts = splitFrontHairLayers(frontMatted, W, H, landmarks);
  const byRole = new Map<Leaf2DLayerRole, Uint8ClampedArray<ArrayBuffer>>();
  for (const p of parts) byRole.set(p.role, p.rgba);

  const mountedRoles = new Set(doc.Layers.map((l) => l.Role));
  const bangsRgba = byRole.get('bangs');
  if (bangsRgba) {
    for (const sideRole of ['hairSideL', 'hairSideR'] as const) {
      if (mountedRoles.has(sideRole)) continue;
      const orphan = byRole.get(sideRole);
      if (!orphan) continue;
      for (let i = 0; i < bangsRgba.length; i += 4) {
        const oa = orphan[i + 3];
        if (oa === 0) continue;
        if (oa >= bangsRgba[i + 3]) {
          bangsRgba[i] = orphan[i];
          bangsRgba[i + 1] = orphan[i + 1];
          bangsRgba[i + 2] = orphan[i + 2];
          bangsRgba[i + 3] = oa;
        }
      }
      byRole.delete(sideRole);
    }
  }

  const emptyPng = await rgbaToPngBytes(new Uint8ClampedArray(W * H * 4), W, H);
  const updates = new Map<string, Uint8Array>();
  for (const l of doc.Layers) {
    if (l.Role !== 'bangs' && l.Role !== 'hair' && l.Role !== 'hairSideL' && l.Role !== 'hairSideR')
      continue;
    const roleKey: Leaf2DLayerRole = l.Role === 'hair' ? 'bangs' : l.Role;
    const rgba = byRole.get(roleKey);
    updates.set(l.File, rgba ? await rgbaToPngBytes(rgba, W, H) : emptyPng);
  }
  return { updates, hadNativeAlpha };
}

/**
 * Re-runs optional solid-background matting on a raw layer image with a custom tolerance.
 * Used by the Live2D Studio's real-time per-layer cutout slider!
 */
export async function reprocessLayerImage(
  bytes: Uint8Array,
  mimeType = 'image/png',
  options?: {
    removeBackground?: boolean;
    tolerance?: number;
    role?: Leaf2DLayerRole;
    removeInteriorHoles?: boolean;
  },
): Promise<{ pngBytes: Uint8Array; width: number; height: number; hadNativeAlpha: boolean }> {
  const decoded = await bytesToCanvas(bytes, mimeType);
  const imgData = decoded.ctx.getImageData(0, 0, decoded.width, decoded.height);
  const hadNativeAlpha = hasNativeAlpha(imgData.data, decoded.width, decoded.height);
  if (options?.removeBackground !== false && !hadNativeAlpha) {
    const clearHoles = options?.removeInteriorHoles ?? shouldRemoveInteriorHoles(options?.role);
    const matted = removeSolidBackground(
      imgData.data,
      decoded.width,
      decoded.height,
      options?.tolerance ?? 36,
      clearHoles,
    );
    decoded.ctx.putImageData(new ImageData(matted, decoded.width, decoded.height), 0, 0);
  }
  const pngBytes = await canvasToPngBytes(decoded.canvas);
  return { pngBytes, width: decoded.width, height: decoded.height, hadNativeAlpha };
}

/**
 * Runs local MediaPipe + heuristic anime landmark detection on a single head/portrait image.
 */
export async function detectLandmarksOnImage(
  bytes: Uint8Array,
  mimeType = 'image/png',
  isHeadOnly = false,
): Promise<DetectedFacialLandmarks> {
  const decoded = await bytesToCanvas(bytes, mimeType);
  const rgba = decoded.ctx.getImageData(0, 0, decoded.width, decoded.height).data;
  const mp = await detectLandmarksWithMediaPipe(decoded.canvas);
  if (mp) return snapAnimeEyesAndMouth(rgba, decoded.width, decoded.height, mp);
  return estimateLandmarksHeuristic(rgba, decoded.width, decoded.height, isHeadOnly);
}

/**
 * Appends a new transparent layer PNG to an existing Leaf2DPackage, scaled to the canvas.
 */
export async function appendLayerToPackage(
  pkg: Leaf2DPackage,
  input: AutoRigLayerInput,
  options?: { removeBackground?: boolean; tolerance?: number },
): Promise<{ pkg: Leaf2DPackage; layer: Leaf2DLayerSpec; hadNativeAlpha: boolean }> {
  const role =
    input.role ??
    inferLayerRole(input.name, pkg.document.Layers.length, pkg.document.Layers.length + 1);
  const processed = await reprocessLayerImage(input.bytes, input.mimeType, {
    ...options,
    role,
  });
  const usedIds = new Set(pkg.document.Layers.map((l) => l.Id));
  const baseId =
    input.id?.replace(/[^a-zA-Z0-9_-]/g, '') || `${role}_${pkg.document.Layers.length + 1}`;
  let id = baseId;
  let suffix = 2;
  while (usedIds.has(id)) id = `${baseId}_${suffix++}`;

  const file = `layers/${id}.png`;
  const cw = pkg.document.Canvas.Width;
  const ch = pkg.document.Canvas.Height;
  const scale =
    processed.width === cw && processed.height === ch
      ? 1
      : Math.min(cw / processed.width, ch / processed.height);

  const layer: Leaf2DLayerSpec = {
    Id: id,
    Name: input.name || role,
    File: file,
    Scale: scale,
    Rotation: 0,
    Anchor: [processed.width / 2, processed.height / 2],
    Position: [cw / 2, ch / 2],
    Step: role === 'head' ? 6 : role === 'bangs' || role === 'hair' || role === 'body' ? 8 : 10,
    Bone: defaultBoneForRole(role),
    Role: role,
    Opacity: 1,
    Depth: defaultDepthForRole(role),
    Visible: true,
  };

  const nextFiles = new Map(pkg.files);
  nextFiles.set(file, processed.pngBytes);
  const nextDoc: Leaf2DDocument = structuredClone(pkg.document);
  nextDoc.Layers.push(layer);
  const nextPkg: Leaf2DPackage = {
    ...pkg,
    document: nextDoc,
    files: nextFiles,
  };
  await syncLeaf2DPackage(nextPkg, false);
  return { pkg: nextPkg, layer, hadNativeAlpha: processed.hadNativeAlpha };
}

/**
 * Re-serializes the `.leaf2d.json` entry inside `pkg.files` and optionally regenerates `icon.png`
 * from all currently visible layers (for clean Library thumbnails after editing).
 */
export async function syncLeaf2DPackage(
  pkg: Leaf2DPackage,
  regenerateIcon = false,
): Promise<Leaf2DPackage> {
  const nextFiles = new Map(pkg.files);
  const doc: Leaf2DDocument = structuredClone(pkg.document);
  doc.Name = pkg.name.trim() || doc.Name || 'AI Avatar';

  if (regenerateIcon && typeof document !== 'undefined') {
    const cw = doc.Canvas.Width;
    const ch = doc.Canvas.Height;
    const composite = document.createElement('canvas');
    composite.width = cw;
    composite.height = ch;
    const ctx = composite.getContext('2d')!;
    for (const layer of doc.Layers) {
      if (layer.Visible === false || (layer.Opacity ?? 1) <= 0.01) continue;
      const bytes = nextFiles.get(layer.File);
      if (!bytes) continue;
      try {
        const decoded = await bytesToCanvas(bytes, 'image/png');
        ctx.save();
        ctx.globalAlpha = layer.Opacity ?? 1;
        ctx.translate(layer.Position[0], layer.Position[1]);
        ctx.rotate(((layer.Rotation ?? 0) * Math.PI) / 180);
        ctx.scale(layer.Scale, layer.Scale);
        ctx.drawImage(decoded.canvas, -layer.Anchor[0], -layer.Anchor[1]);
        ctx.restore();
      } catch {
        // Ignore broken layer during thumbnail composite.
      }
    }
    const headLayer = doc.Layers.find((l) => l.Id === doc.Rig.Head.Layer) ?? doc.Layers[0];
    if (headLayer) {
      const cx =
        headLayer.Position[0] +
        (doc.Rig.Head.Sphere.Center[0] - headLayer.Anchor[0]) * headLayer.Scale;
      const cy =
        headLayer.Position[1] +
        (doc.Rig.Head.Sphere.Center[1] - headLayer.Anchor[1]) * headLayer.Scale;
      const rx = doc.Rig.Head.Sphere.Radius[0] * headLayer.Scale;
      const ry = doc.Rig.Head.Sphere.Radius[1] * headLayer.Scale;
      doc.HeadBox = {
        X: Math.round(cx - rx),
        Y: Math.round(cy - ry),
        Width: Math.round(rx * 2),
        Height: Math.round(ry * 2),
      };
    }
    const fallbackHeadBox = doc.HeadBox ?? {
      X: Math.round(cw * 0.2),
      Y: Math.round(ch * 0.08),
      Width: Math.round(cw * 0.6),
      Height: Math.round(cw * 0.6),
    };
    const iconCanvas = createIconCanvas(composite, fallbackHeadBox);
    const iconFile = doc.FileReferences?.Icon || 'icon.png';
    nextFiles.set(iconFile, await canvasToPngBytes(iconCanvas));
  }

  // Prune any orphaned image/texture files (including non-`layers/` paths from imported packages)
  // that are no longer referenced by any layer, icon, expression, motion, or reference image.
  const keepFiles = new Set<string>([pkg.entryFile]);
  for (const l of doc.Layers) keepFiles.add(l.File);
  if (doc.Reference?.File) keepFiles.add(doc.Reference.File);
  if (doc.FileReferences?.Icon) keepFiles.add(doc.FileReferences.Icon);
  if (doc.FileReferences?.DisplayInfo) keepFiles.add(doc.FileReferences.DisplayInfo);
  for (const exp of doc.FileReferences?.Expressions ?? []) keepFiles.add(exp.File);
  for (const group of Object.values(doc.FileReferences?.Motions ?? {})) {
    for (const m of group) {
      keepFiles.add(m.File);
      if (m.Sound) keepFiles.add(m.Sound);
    }
  }
  for (const key of Array.from(nextFiles.keys())) {
    if (!keepFiles.has(key)) {
      nextFiles.delete(key);
    }
  }

  const encoder = new TextEncoder();
  nextFiles.set(pkg.entryFile, encoder.encode(JSON.stringify(doc, null, 2)));
  pkg.document = doc;
  pkg.files = nextFiles;
  return pkg;
}

/**
 * Loads an existing Leaf2D model from VTubeLeaf's managed library into an editable `Leaf2DPackage`.
 */
export async function loadLeaf2DPackageFromResources(
  model: { name: string; entry: string; files: string[] },
  readBytes: (resource: string) => Promise<Uint8Array>,
): Promise<Leaf2DPackage> {
  const files = new Map<string, Uint8Array>();
  for (const rel of model.files) {
    files.set(rel, await readBytes(rel));
  }
  const entryBytes = files.get(model.entry);
  if (!entryBytes) throw new Error(`Missing model entry: ${model.entry}`);
  const rawDoc = JSON.parse(new TextDecoder().decode(entryBytes)) as Leaf2DDocument;
  const slug = model.entry.replace(/\.leaf2d\.json$/i, '') || sanitizeSlug(model.name);
  return {
    slug,
    name: rawDoc.Name || model.name,
    entryFile: model.entry,
    document: rawDoc,
    files,
  };
}
