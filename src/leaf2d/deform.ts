import { DEG, Mat2D, layerMatrix, type Affine2D } from './mesh.ts';
import type {
  Leaf2DBone,
  Leaf2DBrowSpec,
  Leaf2DDocument,
  Leaf2DEllipseSpec,
  Leaf2DLayerSpec,
  Leaf2DSphereSpec,
  Leaf2DSwaySpec,
  Vec2,
} from './types.ts';

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));

/** Smoothstep that also works when e0 > e1 (decreasing ramp). */
export function smoothstep(e0: number, e1: number, x: number): number {
  const span = e1 - e0;
  if (Math.abs(span) < 1e-9) return x >= e0 ? 1 : 0;
  const t = clamp((x - e0) / span);
  return t * t * (3 - 2 * t);
}

/**
 * Computes hierarchical bone matrices (`root`, `body`, `head`) in scene coordinates.
 */
export function computeBones(
  doc: Leaf2DDocument,
  params: Record<string, number>,
  layerMap: Map<string, Leaf2DLayerSpec>,
  rootOffset: Vec2 = [0, 0],
): Record<Leaf2DBone, Affine2D> {
  const resolvePoint = (layerId: string, pt: Vec2): Vec2 => {
    const layer = layerMap.get(layerId);
    if (!layer) return [pt[0], pt[1]];
    return Mat2D.apply(layerMatrix(layer), pt[0], pt[1]);
  };

  const waist = resolvePoint(doc.Rig.Waist.Layer, doc.Rig.Waist.Point);
  const neck = resolvePoint(doc.Rig.Neck.Layer, doc.Rig.Neck.Point);

  const bodyX = params.ParamBodyAngleX ?? 0;
  const bodyY = params.ParamBodyAngleY ?? 0;
  const bodyZ = params.ParamBodyAngleZ ?? 0;
  const angleX = params.ParamAngleX ?? 0;
  const angleY = params.ParamAngleY ?? 0;
  const angleZ = params.ParamAngleZ ?? 0;
  const breath = params.ParamBreath ?? 0;

  // Subtle, natural 2.5D weight calibrated to stay graceful and on-model across full parameter range.
  const canvasScale = Math.max(1, doc.Canvas.Height) / 1400;
  const root = Mat2D.translate(
    rootOffset[0] + bodyX * 0.65 * canvasScale,
    rootOffset[1] - bodyY * 0.35 * canvasScale,
  );
  const body = Mat2D.mul(root, Mat2D.rotateAround(waist[0], waist[1], bodyZ * 0.48 * DEG));
  const head = Mat2D.mul(
    body,
    Mat2D.mul(
      Mat2D.translate(angleX * 0.22 * canvasScale, (-breath * 2.8 - angleY * 0.14) * canvasScale),
      Mat2D.rotateAround(neck[0], neck[1], angleZ * 0.52 * DEG),
    ),
  );
  return { root, body, head };
}

function invertAffine2D(m: Affine2D): Affine2D {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) return [1, 0, 0, 1, 0, 0];
  const inv = 1 / det;
  return [
    m[3] * inv,
    -m[1] * inv,
    -m[2] * inv,
    m[0] * inv,
    (m[2] * m[5] - m[3] * m[4]) * inv,
    (m[1] * m[4] - m[0] * m[5]) * inv,
  ];
}

function resolveDefaultLayerDepth(
  layer: Leaf2DLayerSpec,
  hairRig: Leaf2DDocument['Rig']['Hair'],
): number {
  const role = layer.Role;
  return (
    layer.Depth ??
    (role === 'backHair' || role === 'hairTailL' || role === 'hairTailR'
      ? -0.32
      : role === 'earL' || role === 'earR'
        ? -0.22
        : role === 'nose'
          ? 1.22
          : role === 'bangs' || role === 'hair' || role === 'hairSideL' || role === 'hairSideR'
            ? (hairRig?.Depth ?? 1.12)
            : 1)
  );
}

function getHeadRoleFlags(doc: Leaf2DDocument) {
  let hasSeparateNeck = false;
  let hasSeparateEars = false;
  let hasSeparateEyeL = false;
  let hasSeparateEyeR = false;
  let hasSeparateIrisL = false;
  let hasSeparateIrisR = false;
  let hasSeparateBrowL = false;
  let hasSeparateBrowR = false;
  let hasSeparateMouth = false;
  for (const l of doc.Layers) {
    const r = l.Role;
    if (r === 'neck') hasSeparateNeck = true;
    else if (r === 'earL' || r === 'earR') hasSeparateEars = true;
    else if (r === 'eyeL' || r === 'eyelidL') hasSeparateEyeL = true;
    else if (r === 'eyeR' || r === 'eyelidR') hasSeparateEyeR = true;
    else if (r === 'irisL') hasSeparateIrisL = true;
    else if (r === 'irisR') hasSeparateIrisR = true;
    else if (r === 'browL') hasSeparateBrowL = true;
    else if (r === 'browR') hasSeparateBrowR = true;
    else if (r === 'mouth' || r === 'mouthOpen' || r === 'mouthCavity') hasSeparateMouth = true;
  }
  return {
    hasSeparateNeck,
    hasSeparateEars,
    hasSeparateEyeL,
    hasSeparateEyeR,
    hasSeparateIrisL,
    hasSeparateIrisR,
    hasSeparateBrowL,
    hasSeparateBrowR,
    hasSeparateMouth,
  };
}

/**
 * Applies tilted elliptical eye/mouth squash, optional smile curvature, and eyeball gaze shift.
 * Mutates `out` in-place to avoid allocating per-vertex arrays.
 */
function applyEllipse(
  x: number,
  y: number,
  ellipse: Leaf2DEllipseSpec,
  open: number,
  keep: number,
  gazeX: number,
  gazeY: number,
  smile: number,
  out: [number, number],
) {
  const rad = (ellipse.Rotation ?? 0) * DEG;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const cx = ellipse.Center[0];
  const cy = ellipse.Center[1];
  const rx = Math.max(1, ellipse.Radius[0]);
  const ry = Math.max(1, ellipse.Radius[1]);
  const dx = x - cx;
  const dy = y - cy;
  let u = dx * c + dy * s;
  let v = -dx * s + dy * c;
  const nu = u / rx;
  const nv = v / ry;
  const d = Math.hypot(nu, nv);
  const falloff = ellipse.Falloff ?? 1.75;
  if (d > falloff + 0.05) {
    out[0] = x;
    out[1] = y;
    return;
  }

  // Iris / pupil gaze shift strictly inside the eye opening so eyelashes never smear.
  if (gazeX !== 0 || gazeY !== 0) {
    const inner = smoothstep(0.95, 0.35, d);
    u += gazeX * rx * 0.14 * inner;
    v -= gazeY * ry * 0.16 * inner;
  }

  const clampedOpen = clamp(open, 0, 1.25);
  const close = 1 - clampedOpen;

  // Eye smile curves the lower lid gently upward when open; smoothly hands off to the curved
  // shut-eye centerline as the eye closes so vertical vertex ordering stays strictly monotonic
  // (zero inverted triangles even at open=0, smile=1!).
  if (smile > 0.001) {
    const openSmileFactor = smoothstep(0.05, 0.55, clampedOpen);
    if (openSmileFactor > 1e-4) {
      const lowerWeight = smoothstep(-0.2, 0.75, nv) * smoothstep(falloff * 0.9, 0.65, d);
      const arch = Math.max(0, 1 - nu * nu * 0.85);
      v -= smile * ry * 0.24 * openSmileFactor * lowerWeight * arch;
    }
  }

  if (Math.abs(close) > 1e-4) {
    const w = smoothstep(falloff, 0.95, d);
    const lidBaseV = (ellipse.Lid ?? 0.32) * ry;
    if (close > 0) {
      // Purely horizontal (`nu`-only) smile arch on the shut-lid centerline guarantees ∂v_out/∂v > 0
      // everywhere across the squashed eye region!
      const smileArc =
        smile > 0.001
          ? smile *
            ry *
            0.18 *
            Math.max(0, 1 - nu * nu * 0.85) *
            smoothstep(1.35, 0.55, Math.abs(nu))
          : 0;
      const lidTargetV = lidBaseV - smileArc;
      v = lidTargetV + (v - lidTargetV) * (1 - close * w * keep);
    } else {
      // Surprised / wide open (> 1.0): gently open vertically around center.
      v = lidBaseV + (v - lidBaseV) * (1 - close * w * 0.38);
    }
  }

  out[0] = cx + u * c - v * s;
  out[1] = cy + u * s + v * c;
}

/** Smooth localized vertical eyebrow warp (lift/furrow + subtle expressive tilt). */
function applyBrow(
  x: number,
  y: number,
  brow: Leaf2DBrowSpec,
  amount: number,
  side: -1 | 1,
  out: [number, number],
) {
  if (Math.abs(amount) < 1e-4) {
    out[0] = x;
    out[1] = y;
    return;
  }
  const rx = Math.max(1, brow.Radius[0]);
  const ry = Math.max(1, brow.Radius[1]);
  const nu = (x - brow.Center[0]) / rx;
  const nv = (y - brow.Center[1]) / ry;
  const d = Math.hypot(nu, nv);
  if (d > 1.6) {
    out[0] = x;
    out[1] = y;
    return;
  }
  const w = smoothstep(1.55, 0.35, d);
  // Inner brow moves slightly more than outer edge for expressive sad/angry/happy brows.
  const innerBias = 1 + clamp(-nu * side, -0.5, 0.5) * 0.35;
  out[0] = x;
  out[1] = y - amount * ry * 0.42 * w * innerBias;
}

/** Mouth smile/frown corner warp + gentle chin/lower-lip drop for procedural open mouth. */
function applyMouthProcedural(
  x: number,
  y: number,
  mouth: Leaf2DEllipseSpec,
  open: number,
  form: number,
  mouthX: number,
  out: [number, number],
) {
  const rad = (mouth.Rotation ?? 0) * DEG;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const cx = mouth.Center[0];
  const cy = mouth.Center[1];
  const rx = Math.max(1, mouth.Radius[0]);
  const ry = Math.max(1, mouth.Radius[1]);
  const dx = x - cx;
  const dy = y - cy;
  let u = dx * c + dy * s;
  let v = -dx * s + dy * c;
  const nu = u / rx;
  const nv = v / ry;
  const d = Math.hypot(nu, nv);
  const falloff = mouth.Falloff ?? 1.45;
  if (d > falloff + 0.5) {
    out[0] = x;
    out[1] = y;
    return;
  }

  // Horizontal mouth shift.
  if (Math.abs(mouthX) > 1e-4) {
    const w = smoothstep(falloff, 0.4, d);
    u += mouthX * rx * 0.2 * w;
  }

  // Smile / pout corner lift and horizontal widening.
  if (Math.abs(form) > 1e-4) {
    const w = smoothstep(falloff, 0.35, d);
    const corner = Math.min(1.2, nu * nu);
    v -= form * ry * 0.28 * corner * w;
    u *= 1 + form * 0.08 * w;
  }

  // Opening the mouth gently drops the lower lip & chin below the mouth line without stretching upper face.
  if (open > 1e-4) {
    const belowLip = smoothstep(-0.25, 0.45, nv);
    const horiz = smoothstep(falloff * 1.15, 0.3, Math.abs(nu));
    const chinBound = smoothstep(falloff * 1.45, 0.8, nv);
    v += open * ry * 0.42 * belowLip * horiz * chinBound;
  }

  out[0] = cx + u * c - v * s;
  out[1] = cy + u * s + v * c;
}

/**
 * True 3D skull ellipsoid projection + anime 2.5D perspective foreshortening + ear negative-Z
 * occlusion + anime 3/4 cheek contour sculpting.
 * Replaces flat 2D linear translation with genuine multi-depth head rotation!
 */
function applySkull3D(
  x: number,
  y: number,
  sphere: Leaf2DSphereSpec,
  thx: number,
  thy: number,
  depth: number,
  mode: 'head' | 'facial' | 'hair' | 'body',
  out: [number, number],
  hasSeparateEars = false,
) {
  const rx = Math.max(1, sphere.Radius[0]);
  const ry = Math.max(1, sphere.Radius[1]);
  const u = (x - sphere.Center[0]) / rx;
  const v = (y - sphere.Center[1]) / ry;
  const r2 = u * u + v * v;

  // C∞ smooth ellipsoid-Gaussian dome: matches spherical 3D curvature across the face without
  // the square-root cliff (dz/dr = -∞) at r=1.2 that would otherwise kink the lower jawline on wide turns!
  let z = Math.exp(-r2 * 0.42);

  if (mode === 'head' || mode === 'facial') {
    // Nose bridge protrudes subtly forward (~+18% parallax relief).
    const noseBump = Math.exp(-((u / 0.26) ** 2 + ((v - 0.14) / 0.28) ** 2)) * 0.18;
    z += noseBump;
  }

  if (mode === 'head') {
    const sinYaw = Math.sin(thx);
    const turnSign = Math.sign(sinYaw);
    // Fade yaw-side ear recess smoothly to zero at `yaw = 0` so pitching never snaps across zero yaw!
    const yawFade = smoothstep(0, 0.08, Math.abs(sinYaw));
    if (!hasSeparateEars && yawFade > 1e-5) {
      // Only the FAR ear tucks gently behind cheek when ears aren't separated onto their own layers.
      // Wide radial transition + bounded depth step preserves positive triangle winding even on wide ellipses!
      const earLat = smoothstep(0.72, 1.28, Math.abs(u));
      const earVert = smoothstep(-0.22, 0.06, v) * smoothstep(0.56, 0.28, v);
      const farMask = smoothstep(-0.08, 0.42, u * turnSign);
      const farEarW = earLat * earVert * farMask * yawFade;
      z *= 1 - 0.35 * farEarW;
    }
  }

  if (mode === 'hair' && depth > 0) {
    const sinYaw = Math.sin(thx);
    const turnSign = Math.sign(sinYaw);
    // Smooth yaw-magnitude fade guarantees C1 continuity across `yaw = 0` even at ±30° pitch!
    const yawFade = smoothstep(0, 0.08, Math.abs(sinYaw));
    if (yawFade > 1e-5) {
      const nearMask = smoothstep(0.05, 0.55, -u * turnSign);
      const sideLock = smoothstep(0.45, 0.85, Math.abs(u));
      z *= 1 - 0.2 * nearMask * sideLock * yawFade;
    }
  }

  const zEff = z * clamp(depth, -0.8, 1.55);

  const cosX = Math.cos(thx);
  const sinX = Math.sin(thx);
  const cosY = Math.cos(thy);
  const sinY = Math.sin(thy);

  // Rotate 3D ellipsoid point (u, v, zEff) by yaw (thx) and pitch (thy).
  const x1 = u * cosX + zEff * sinX;
  const z1 = -u * sinX + zEff * cosX;
  const y2 = v * cosY - z1 * sinY;
  const z2 = v * sinY + z1 * cosY;

  // Calibrated gentle perspective prevents diagonal eye shear on combined AngleX + AngleY
  // while keeping crisp 2.5D far-side foreshortening (~10-14%)!
  const focal = mode === 'body' ? 7.5 : 6.2;
  const persp = focal / (focal - clamp(z2 - zEff, -0.85, 0.95) * 0.36);

  let dx = (x1 * persp - u) * rx;
  let dy = (y2 * persp - v) * ry;

  // Subtle, continuous anime 3/4 cheek contour sculpting (tapers smoothly through chin — zero jaw kink!).
  if (mode === 'head' && Math.abs(sinX) > 1e-4) {
    const turnSign = Math.sign(sinX);
    const farSide = smoothstep(0.28, 0.82, u * turnSign);
    const cheekBand = smoothstep(-0.05, 0.3, v) * smoothstep(1.18, 0.52, v);
    const nearSide = smoothstep(0.32, 0.85, -u * turnSign);
    dx -= turnSign * rx * 0.022 * Math.abs(sinX) * farSide * cheekBand;
    dx -= turnSign * rx * 0.008 * Math.abs(sinX) * nearSide * cheekBand;
    dy -= ry * 0.006 * Math.abs(sinX) * farSide * cheekBand;
  }

  // Balanced anime chin volume on pitch up/down.
  if (mode === 'head' && Math.abs(sinY) > 1e-4) {
    const chinZone = smoothstep(0.32, 0.78, v) * smoothstep(0.95, 0.2, Math.abs(u));
    if (sinY > 0) {
      dy -= ry * 0.08 * sinY * chinZone;
      dx += u * rx * 0.03 * sinY * chinZone;
    } else {
      dy -= ry * 0.03 * sinY * chinZone;
    }
  }

  // Smoothly attenuate outside far skull radius on hair/body so outer tips never snap harshly.
  if (mode === 'hair' || mode === 'body') {
    const outerFade = smoothstep(2.4, 0.9, Math.sqrt(r2));
    dx *= 0.28 + 0.72 * outerFade;
    dy *= 0.28 + 0.72 * outerFade;
  }

  out[0] = dx;
  out[1] = dy;
}

/**
 * Eyelid-cover blink deformation for separated sclera & eyelashes:
 * Lowers the upper eyelid smoothly down over the un-squashed iris (instead of crushing the iris flat),
 * while lifting the lower lid slightly and curving into a joyful "^" arc when smiling.
 */
function applyEyelidCover(
  x: number,
  y: number,
  eye: Leaf2DEllipseSpec,
  open: number,
  smile: number,
  out: [number, number],
) {
  const rad = (eye.Rotation ?? 0) * DEG;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const cx = eye.Center[0];
  const cy = eye.Center[1];
  const rx = Math.max(1, eye.Radius[0]);
  const ry = Math.max(1, eye.Radius[1]);
  const dx = x - cx;
  const dy = y - cy;
  const u = dx * c + dy * s;
  let v = -dx * s + dy * c;
  const nu = u / rx;
  const nv = v / ry;
  const d = Math.hypot(nu, nv);
  const falloff = eye.Falloff ?? 1.75;
  if (d > falloff + 0.1) {
    out[0] = x;
    out[1] = y;
    return;
  }

  const clampedOpen = clamp(open, 0, 1.25);
  const close = 1 - clampedOpen;
  const w = smoothstep(falloff, 0.85, d);
  const lidV = (eye.Lid ?? 0.34) * ry;
  const arch = Math.max(0, 1 - nu * nu * 0.82);

  if (smile > 0.001) {
    const lowerW = smoothstep(-0.15, 0.65, nv) * smoothstep(falloff, 0.55, d);
    v -= smile * ry * 0.34 * lowerW * arch;
  }

  if (Math.abs(close) > 1e-4) {
    if (close > 0) {
      // Upper lid travels ~82% of the distance down; lower lid rises ~22% up -> natural anime blink!
      const isUpper = smoothstep(0.35, -0.35, nv);
      const upperFactor = 1 - close * w * 0.94;
      const lowerFactor = 1 - close * w * 0.72;
      const factor = lowerFactor + (upperFactor - lowerFactor) * isUpper;
      v = lidV + (v - lidV) * factor;
      // Smoothly interpolate eyelid crescent curvature through smile so no jump occurs at smile=0.25!
      const smileBlend = smoothstep(0.12, 0.42, smile);
      const curveSign = 0.08 * (1 - smileBlend) + -0.22 * smile * smileBlend;
      v += close * ry * curveSign * arch * w;
    } else {
      // Wide surprised open (> 1.0): lift upper eyelid cleanly without distorting lower lash.
      const isUpper = smoothstep(0.2, -0.5, nv);
      v += close * ry * 0.42 * isUpper * w;
    }
  }

  out[0] = cx + u * c - v * s;
  out[1] = cy + u * s + v * c;
}

/**
 * True A / I / U / E / O vowel lip-flap morphing for dedicated open-mouth art meshes:
 * Upper lip stays anchored while lower lip drops smoothly; corners lift quadratically for happy
 * smiles ("A"/"E"/"I") or pull inward & round vertically for cute "O"/"U" vowels!
 */
function applyMouthVowelMorph(
  x: number,
  y: number,
  mouth: Leaf2DEllipseSpec,
  open: number,
  form: number,
  mouthX: number,
  out: [number, number],
) {
  const cx = mouth.Center[0];
  const cy = mouth.Center[1];
  const rx = Math.max(1, mouth.Radius[0]);
  const ry = Math.max(1, mouth.Radius[1]);
  let u = x - cx;
  let v = y - cy;
  const nu = clamp(u / rx, -1.6, 1.6);
  const nv = v / ry;

  const oShape = clamp(-form, 0, 1) * clamp((open - 0.15) / 0.55, 0, 1);
  // Horizontal vowel width: wide for happy A/E/I (+18%), narrow & pursed for O/U (-24%)!
  const sx = clamp(0.9 + form * 0.18 + open * 0.06 - oShape * 0.22, 0.58, 1.3);
  u = u * sx + mouthX * rx * 0.24;

  // Dual-flap vertical opening anchored continuously at `junctionV = -0.15 * ry` with strictly
  // positive vertical derivative on both branches so mouth meshes NEVER invert winding!
  const upperAnchor = -ry * 0.45;
  const junctionV = -0.15 * ry;
  const upperScale = 0.45 + open * 0.55;
  const openScale = clamp(0.14 + open * 0.96 + oShape * 0.2, 0.12, 1.24);
  const junctionOut = upperAnchor + (junctionV - upperAnchor) * upperScale - open * ry * 0.08;
  if (nv < -0.15) {
    // Upper lip rises gently on wide open
    v = junctionOut + (v - junctionV) * upperScale;
  } else {
    // Lower lip & tongue drop smoothly below the continuous junction without crossing upper rows!
    v = junctionOut + (v - junctionV) * openScale;
  }

  // Quadratic lip-corner smile / pout curvature!
  const cornerCurve = nu * nu;
  v -= form * ry * 0.36 * cornerCurve * clamp(0.45 + open * 0.65, 0.45, 1.1);

  out[0] = cx + u;
  out[1] = cy + v;
}

/**
 * 2-segment S-curve pendulum hair wave: blends root-to-tip primary sway with phase-lagged
 * lower-strand tip whip so hair flows organically like silk instead of rotating like a stiff rod!
 */
function applyHairWave(
  x: number,
  y: number,
  sway: Leaf2DSwaySpec,
  primary: number,
  tip: number,
  out: [number, number],
) {
  if (Math.abs(primary) < 1e-5 && Math.abs(tip) < 1e-5) {
    out[0] = x;
    out[1] = y;
    return;
  }
  let mask = 1;
  if (sway.RegionX) mask *= smoothstep(sway.RegionX[0], sway.RegionX[1], x);
  if (sway.RegionY) mask *= smoothstep(sway.RegionY[0], sway.RegionY[1], y);
  if (mask <= 1e-5) {
    out[0] = x;
    out[1] = y;
    return;
  }
  const len = Math.max(1, sway.Length);
  const power = Math.max(0, sway.Power ?? 1.3);
  const dist =
    sway.Axis === 'shiftX' || sway.Axis === 'shiftY'
      ? clamp((y - sway.Pivot[1]) / len, 0, 1.35)
      : clamp(Math.hypot(x - sway.Pivot[0], y - sway.Pivot[1]) / len, 0, 1.35);

  const rootWeight = mask * Math.pow(Math.max(0, dist), power);
  // Secondary S-curve whip peaks smoothly along the mid-to-lower strand!
  const sWave = mask * Math.pow(Math.max(0, dist), power + 0.85);
  const tipLag = (tip - primary * 0.45) * 0.72;

  if (sway.Axis === 'shiftX') {
    out[0] = x + (primary * rootWeight + tipLag * sWave) * sway.Amplitude;
    out[1] = y;
  } else if (sway.Axis === 'shiftY') {
    out[0] = x;
    out[1] = y + (primary * rootWeight + tipLag * sWave) * sway.Amplitude;
  } else {
    const angle = (primary * rootWeight + tipLag * sWave) * sway.Amplitude;
    rotatePointInPlace(x, y, sway.Pivot[0], sway.Pivot[1], angle, out);
    // Subtle lateral S-whip displacement scaled continuously by authored Amplitude (0 => exact rest!).
    const ampScale = clamp(sway.Amplitude / 0.16, -2, 2);
    out[0] += tipLag * sWave * len * 0.085 * ampScale;
  }
}

function rotatePointInPlace(
  x: number,
  y: number,
  px: number,
  py: number,
  angle: number,
  out: [number, number],
) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const dx = x - px;
  const dy = y - py;
  out[0] = px + dx * c - dy * s;
  out[1] = py + dx * s + dy * c;
}

function applySway(
  x: number,
  y: number,
  sway: Leaf2DSwaySpec,
  value: number,
  out: [number, number],
) {
  if (Math.abs(value) < 1e-5) {
    out[0] = x;
    out[1] = y;
    return;
  }
  let mask = 1;
  if (sway.RegionX) mask *= smoothstep(sway.RegionX[0], sway.RegionX[1], x);
  if (sway.RegionY) mask *= smoothstep(sway.RegionY[0], sway.RegionY[1], y);
  if (mask <= 1e-5) {
    out[0] = x;
    out[1] = y;
    return;
  }
  const len = Math.max(1, sway.Length);
  const power = Math.max(0, sway.Power ?? 1.3);
  const dist =
    sway.Axis === 'shiftX' || sway.Axis === 'shiftY'
      ? clamp((y - sway.Pivot[1]) / len, 0, 1.35)
      : clamp(Math.hypot(x - sway.Pivot[0], y - sway.Pivot[1]) / len, 0, 1.35);
  const weight = mask * Math.pow(Math.max(0, dist), power);
  if (sway.Axis === 'shiftX') {
    out[0] = x + value * sway.Amplitude * weight;
    out[1] = y;
  } else if (sway.Axis === 'shiftY') {
    out[0] = x;
    out[1] = y + value * sway.Amplitude * weight;
  } else {
    rotatePointInPlace(x, y, sway.Pivot[0], sway.Pivot[1], value * sway.Amplitude * weight, out);
  }
}

export type LayerDeformContext = {
  doc: Leaf2DDocument;
  layer: Leaf2DLayerSpec;
  layerMap: Map<string, Leaf2DLayerSpec>;
  bones: Record<Leaf2DBone, Affine2D>;
  params: Record<string, number>;
  /** World transform from part image pixels into scene pixels (bone * layerMatrix). */
  matrix: Affine2D;
  /** Scale-normalized head parallax factor so hair/accessories match head turn on screen. */
  headParallaxRatio: number;
};

/**
 * Evaluates a single point in the head layer's part-image space into deformed scene coordinates.
 * Used to anchor procedural overlays (cheek blush, open mouth interior) seamlessly onto the turning face.
 */
export function transformHeadPointToScene(
  x: number,
  y: number,
  doc: Leaf2DDocument,
  headLayer: Leaf2DLayerSpec,
  bones: Record<Leaf2DBone, Affine2D>,
  params: Record<string, number>,
): Vec2 {
  const headRig = doc.Rig.Head;
  const thx = (params.ParamAngleX ?? 0) * DEG * 0.46;
  const thy = (params.ParamAngleY ?? 0) * DEG * 0.34;
  const {
    hasSeparateEyeL,
    hasSeparateEyeR,
    hasSeparateBrowL,
    hasSeparateBrowR,
    hasSeparateMouth,
    hasSeparateEars,
    hasSeparateNeck,
  } = getHeadRoleFlags(doc);

  // Apply the exact same head-mesh facial morphs before 3D skull projection so procedural blush,
  // chin shadow, and mouth overlays stay glued to the actual deformed skin surface!
  let mx = x;
  let my = y;
  const tmp: [number, number] = [0, 0];
  const eyeLOpen = params.ParamEyeLOpen ?? 1;
  const eyeROpen = params.ParamEyeROpen ?? 1;
  const eyeLSmile = params.ParamEyeLSmile ?? 0;
  const eyeRSmile = params.ParamEyeRSmile ?? 0;
  const eyeBallX = params.ParamEyeBallX ?? 0;
  const eyeBallY = params.ParamEyeBallY ?? 0;
  const browLY = params.ParamBrowLY ?? 0;
  const browRY = params.ParamBrowRY ?? 0;
  const mouthOpen = params.ParamMouthOpenY ?? 0;
  const mouthForm = params.ParamMouthForm ?? 0;
  const mouthX = params.ParamMouthX ?? 0;
  if (!hasSeparateEyeL) {
    applyEllipse(mx, my, headRig.EyeL, eyeLOpen, 0.9, eyeBallX, eyeBallY, eyeLSmile, tmp);
    mx = tmp[0];
    my = tmp[1];
  }
  if (!hasSeparateEyeR) {
    applyEllipse(mx, my, headRig.EyeR, eyeROpen, 0.9, eyeBallX, eyeBallY, eyeRSmile, tmp);
    mx = tmp[0];
    my = tmp[1];
  }
  if (headRig.BrowL && !hasSeparateBrowL) {
    applyBrow(mx, my, headRig.BrowL, browLY, -1, tmp);
    mx = tmp[0];
    my = tmp[1];
  }
  if (headRig.BrowR && !hasSeparateBrowR) {
    applyBrow(mx, my, headRig.BrowR, browRY, 1, tmp);
    mx = tmp[0];
    my = tmp[1];
  }
  if (headRig.Mouth.Mode === 'squash' && !hasSeparateMouth) {
    applyEllipse(mx, my, headRig.Mouth, mouthOpen, 0.88, mouthX * 0.4, 0, mouthForm * 0.5, tmp);
    mx = tmp[0];
    my = tmp[1];
  } else if (hasSeparateMouth) {
    applyMouthProcedural(mx, my, headRig.Mouth, mouthOpen * 0.55, 0, 0, tmp);
    mx = tmp[0];
    my = tmp[1];
  } else if (headRig.Mouth.Mode !== 'layer') {
    applyMouthProcedural(mx, my, headRig.Mouth, mouthOpen, mouthForm, mouthX, tmp);
    mx = tmp[0];
    my = tmp[1];
  }

  const disp: [number, number] = [0, 0];
  const neckW = hasSeparateNeck ? 1 : smoothstep(headRig.NeckFade[1], headRig.NeckFade[0], my);
  applySkull3D(
    mx,
    my,
    headRig.Sphere,
    thx,
    thy,
    headLayer.Depth ?? 1,
    'head',
    disp,
    hasSeparateEars,
  );
  let qx = mx + disp[0] * neckW;
  let qy = my + disp[1] * neckW;
  if (headLayer.Sway?.length) {
    for (let s = 0; s < headLayer.Sway.length; s++) {
      const spec = headLayer.Sway[s];
      const paramId = spec.Param ?? headLayer.PhysicsParam ?? 'ParamHairBack';
      applySway(qx, qy, spec, params[paramId] ?? 0, tmp);
      qx = tmp[0];
      qy = tmp[1];
    }
  }
  const m = Mat2D.mul(bones[headLayer.Bone] ?? bones.head, layerMatrix(headLayer));
  return Mat2D.apply(m, qx, qy);
}

/**
 * Deforms all vertices of one layer in-place from `rest` (part pixels) into `out` (scene pixels).
 * Zero allocations in the hot vertex loop.
 */
export function deformLayerVertices(
  rest: Float32Array,
  out: Float32Array,
  ctx: LayerDeformContext,
): void {
  const { doc, layer, bones, params } = ctx;
  const m = ctx.matrix;
  const m0 = m[0],
    m1 = m[1],
    m2 = m[2],
    m3 = m[3],
    m4 = m[4],
    m5 = m[5];

  const angleX = params.ParamAngleX ?? 0;
  const angleY = params.ParamAngleY ?? 0;
  const eyeLOpen = params.ParamEyeLOpen ?? 1;
  const eyeROpen = params.ParamEyeROpen ?? 1;
  const eyeLSmile = params.ParamEyeLSmile ?? 0;
  const eyeRSmile = params.ParamEyeRSmile ?? 0;
  const eyeBallX = params.ParamEyeBallX ?? 0;
  const eyeBallY = params.ParamEyeBallY ?? 0;
  const browLY = params.ParamBrowLY ?? 0;
  const browRY = params.ParamBrowRY ?? 0;
  const mouthOpen = params.ParamMouthOpenY ?? 0;
  const mouthForm = params.ParamMouthForm ?? 0;
  const mouthX = params.ParamMouthX ?? 0;
  const bodyX = params.ParamBodyAngleX ?? 0;
  const bodyY = params.ParamBodyAngleY ?? 0;
  const breath = params.ParamBreath ?? 0;
  const armLA = params.ParamArmLA ?? 0;
  const armRA = params.ParamArmRA ?? 0;
  const hairFront = params.ParamHairFront ?? 0;
  const hairFrontTip = params.ParamHairFrontTip ?? hairFront * 0.7;
  const hairSide = params.ParamHairSide ?? 0;
  const hairSideTip = params.ParamHairSideTip ?? hairSide * 0.7;
  const hairBack = params.ParamHairBack ?? 0;
  const hairBackTip = params.ParamHairBackTip ?? hairBack * 0.7;
  const bustY = params.ParamBustY ?? 0;
  const eyeBounce = params.ParamEyeBounce ?? 0;
  const eyeJiggleX = params.ParamEyeJiggleX ?? 0;
  const eyeJiggleY = params.ParamEyeJiggleY ?? 0;
  const eyeHlX = params.ParamEyeHighlightX ?? eyeJiggleX;
  const eyeHlY = params.ParamEyeHighlightY ?? eyeJiggleY;

  const thx = angleX * DEG * 0.46;
  const thy = angleY * DEG * 0.34;
  const headRig = doc.Rig.Head;
  const bodyRig = doc.Rig.Body;
  const hairRig = doc.Rig.Hair;

  const role = layer.Role;
  const {
    hasSeparateNeck,
    hasSeparateEars,
    hasSeparateEyeL,
    hasSeparateEyeR,
    hasSeparateIrisL,
    hasSeparateIrisR,
    hasSeparateBrowL,
    hasSeparateBrowR,
    hasSeparateMouth,
  } = getHeadRoleFlags(doc);
  const depth = resolveDefaultLayerDepth(layer, hairRig);
  const sways = layer.Sway;
  const isFacialRole =
    role === 'head' ||
    role === 'earL' ||
    role === 'earR' ||
    role === 'nose' ||
    role === 'eyeL' ||
    role === 'eyeR' ||
    role === 'irisL' ||
    role === 'irisR' ||
    role === 'eyeHighlightL' ||
    role === 'eyeHighlightR' ||
    role === 'eyelidLowerL' ||
    role === 'eyelidLowerR' ||
    role === 'eyelidL' ||
    role === 'eyelidR' ||
    role === 'eyeClosedL' ||
    role === 'eyeClosedR' ||
    role === 'browL' ||
    role === 'browR' ||
    role === 'mouth' ||
    role === 'mouthCavity' ||
    role === 'mouthTongue' ||
    role === 'mouthTeeth' ||
    role === 'mouthOpen';
  const headSphere = isFacialRole ? headRig.Sphere : (hairRig?.Sphere ?? headRig.Sphere);
  const parallaxDepth = isFacialRole ? depth : depth * ctx.headParallaxRatio;
  // Precompute sibling references for seamless multi-layer attachment seams (neck <-> head/body,
  // ear <-> cheek, tail <-> backHair / bangs / head).
  const headLayerSpec =
    ctx.layerMap?.get(headRig.Layer) ?? doc.Layers.find((l) => l.Id === headRig.Layer);
  const headSurfaceDepth = headLayerSpec ? resolveDefaultLayerDepth(headLayerSpec, hairRig) : 1;
  const bodyLayerSpec = doc.Layers.find((l) => l.Role === 'body');
  const bodySurfaceDepth = bodyLayerSpec ? resolveDefaultLayerDepth(bodyLayerSpec, hairRig) : 1;
  const backHairLayerSpec = doc.Layers.find((l) => l.Role === 'backHair');
  const bangsLayerSpec = doc.Layers.find((l) => l.Role === 'bangs' || l.Role === 'hair');
  const hairSphereForParallax = hairRig?.Sphere ?? headRig.Sphere;
  const computeParallaxRatioFor = (targetSpec: Leaf2DLayerSpec): number =>
    headLayerSpec && targetSpec.Scale > 0 && hairSphereForParallax.Radius[0] > 0
      ? (headLayerSpec.Scale * headRig.Sphere.Radius[0]) /
        (targetSpec.Scale * hairSphereForParallax.Radius[0])
      : 1;
  const backHairRootDepth =
    backHairLayerSpec != null
      ? (() => {
          const bd =
            resolveDefaultLayerDepth(backHairLayerSpec, hairRig) *
            computeParallaxRatioFor(backHairLayerSpec);
          return bd > 0 ? -bd * 0.55 : bd;
        })()
      : null;
  const fallbackTailAttachDepth =
    backHairRootDepth === null
      ? Math.min(
          headSurfaceDepth,
          bangsLayerSpec != null
            ? resolveDefaultLayerDepth(bangsLayerSpec, hairRig) *
                computeParallaxRatioFor(bangsLayerSpec)
            : headSurfaceDepth,
        ) * 0.92
      : null;

  // For `neck` 3-tier Body -> Neck -> Head FK, map each neck rest point into common scene rest
  // space -> sibling local space so mismatched layer Positions, Scales, Spheres, or defaults still
  // meet with 0px endpoint error!
  let neckToHeadLocal: Affine2D | undefined;
  let neckToBodyLocal: Affine2D | undefined;
  let neckHeadWorldMat: Affine2D | undefined;
  let neckBodyWorldMat: Affine2D | undefined;
  let neckFadeTop = headRig.NeckFade[0];
  let neckFadeBot = headRig.NeckFade[1];
  if (role === 'neck') {
    const neckRestMat = layerMatrix(layer);
    const headRestMat = headLayerSpec ? layerMatrix(headLayerSpec) : neckRestMat;
    const bodyRestMat = bodyLayerSpec ? layerMatrix(bodyLayerSpec) : neckRestMat;
    neckToHeadLocal = Mat2D.mul(invertAffine2D(headRestMat), neckRestMat);
    neckToBodyLocal = Mat2D.mul(invertAffine2D(bodyRestMat), neckRestMat);
    neckHeadWorldMat = Mat2D.mul(bones[headLayerSpec?.Bone ?? 'head'] ?? bones.head, headRestMat);
    neckBodyWorldMat = Mat2D.mul(bones[bodyLayerSpec?.Bone ?? 'body'] ?? bones.body, bodyRestMat);
    neckFadeTop = headRig.NeckFade[0];
    neckFadeBot = headRig.NeckFade[1];
  }

  const tmp: [number, number] = [0, 0];
  const disp: [number, number] = [0, 0];
  const dispAlt: [number, number] = [0, 0];

  const tailL = hairRig?.TailL;
  const tailR = hairRig?.TailR;

  // Precompute tight face feature AABB so non-face vertices (torso/dress/limbs) skip trig math.
  const eyeLMaxR = Math.max(headRig.EyeL.Radius[0], headRig.EyeL.Radius[1]);
  const eyeRMaxR = Math.max(headRig.EyeR.Radius[0], headRig.EyeR.Radius[1]);
  const mouthMaxR = Math.max(headRig.Mouth.Radius[0], headRig.Mouth.Radius[1]);
  const eyeLMargin = eyeLMaxR * ((headRig.EyeL.Falloff ?? 1.75) + 0.65);
  const eyeRMargin = eyeRMaxR * ((headRig.EyeR.Falloff ?? 1.75) + 0.65);
  const mouthMargin = mouthMaxR * ((headRig.Mouth.Falloff ?? 1.45) + 1.0);
  const faceMinX = Math.min(
    headRig.EyeL.Center[0] - eyeLMargin,
    headRig.EyeR.Center[0] - eyeRMargin,
    headRig.Mouth.Center[0] - mouthMargin,
    headRig.BrowL ? headRig.BrowL.Center[0] - headRig.BrowL.Radius[0] * 2 : Infinity,
  );
  const faceMaxX = Math.max(
    headRig.EyeL.Center[0] + eyeLMargin,
    headRig.EyeR.Center[0] + eyeRMargin,
    headRig.Mouth.Center[0] + mouthMargin,
    headRig.BrowR ? headRig.BrowR.Center[0] + headRig.BrowR.Radius[0] * 2 : -Infinity,
  );
  const faceMinY = Math.min(
    headRig.EyeL.Center[1] - eyeLMargin,
    headRig.EyeR.Center[1] - eyeRMargin,
    headRig.BrowL ? headRig.BrowL.Center[1] - headRig.BrowL.Radius[1] * 2.4 : Infinity,
    headRig.BrowR ? headRig.BrowR.Center[1] - headRig.BrowR.Radius[1] * 2.4 : Infinity,
  );
  const faceMaxY = Math.max(
    headRig.EyeL.Center[1] + eyeLMargin,
    headRig.EyeR.Center[1] + eyeRMargin,
    headRig.Mouth.Center[1] + mouthMargin,
  );

  for (let i = 0, len = rest.length; i < len; i += 2) {
    let x = rest[i];
    let y = rest[i + 1];

    if (role === 'head') {
      if (x >= faceMinX && x <= faceMaxX && y >= faceMinY && y <= faceMaxY) {
        if (!hasSeparateEyeL) {
          applyEllipse(x, y, headRig.EyeL, eyeLOpen, 0.9, eyeBallX, eyeBallY, eyeLSmile, tmp);
          x = tmp[0];
          y = tmp[1];
        }
        if (!hasSeparateEyeR) {
          applyEllipse(x, y, headRig.EyeR, eyeROpen, 0.9, eyeBallX, eyeBallY, eyeRSmile, tmp);
          x = tmp[0];
          y = tmp[1];
        }
        if (headRig.BrowL && !hasSeparateBrowL) {
          applyBrow(x, y, headRig.BrowL, browLY, -1, tmp);
          x = tmp[0];
          y = tmp[1];
        }
        if (headRig.BrowR && !hasSeparateBrowR) {
          applyBrow(x, y, headRig.BrowR, browRY, 1, tmp);
          x = tmp[0];
          y = tmp[1];
        }
        if (headRig.Mouth.Mode === 'squash' && !hasSeparateMouth) {
          // In squash mode, ParamMouthOpenY=0 closes the open-mouth art, 1 keeps it open.
          applyEllipse(x, y, headRig.Mouth, mouthOpen, 0.88, mouthX * 0.4, 0, mouthForm * 0.5, tmp);
          x = tmp[0];
          y = tmp[1];
        } else if (hasSeparateMouth) {
          // Blank faceless head base: subtle natural jaw/chin drop when speaking without smearing skin.
          applyMouthProcedural(x, y, headRig.Mouth, mouthOpen * 0.55, 0, 0, tmp);
          x = tmp[0];
          y = tmp[1];
        } else if (headRig.Mouth.Mode !== 'layer') {
          applyMouthProcedural(x, y, headRig.Mouth, mouthOpen, mouthForm, mouthX, tmp);
          x = tmp[0];
          y = tmp[1];
        }
      }
      const neckW = hasSeparateNeck ? 1 : smoothstep(headRig.NeckFade[1], headRig.NeckFade[0], y);
      if (neckW > 1e-4) {
        // Evaluate 3D skull projection on the MORPHED coordinates `(x, y)` so composing skull turn
        // over a closed eye preserves positive triangle orientation (zero inverted eye triangles!).
        applySkull3D(x, y, headRig.Sphere, thx, thy, depth, 'head', disp, hasSeparateEars);
        x += disp[0] * neckW;
        y += disp[1] * neckW;
      }
    } else if (role === 'neck') {
      // Unified Body -> Neck -> Head 3-tier smooth FK bend in common rest coordinates:
      // Lower endpoint matches the actual posed `body` surface; upper endpoint matches `head`!
      if (neckToHeadLocal && neckToBodyLocal && neckHeadWorldMat && neckBodyWorldMat) {
        const hx0 = neckToHeadLocal[0] * x + neckToHeadLocal[2] * y + neckToHeadLocal[4];
        const hy0 = neckToHeadLocal[1] * x + neckToHeadLocal[3] * y + neckToHeadLocal[5];
        const bx0 = neckToBodyLocal[0] * x + neckToBodyLocal[2] * y + neckToBodyLocal[4];
        const by0 = neckToBodyLocal[1] * x + neckToBodyLocal[3] * y + neckToBodyLocal[5];

        const tRaw = clamp((neckFadeBot - hy0) / Math.max(1, neckFadeBot - neckFadeTop), 0, 1);
        // Linear-weighted bend keeps slope bounded across neckFade without shifting endpoints!
        const tBend = 0.85 * tRaw + 0.15 * (tRaw * tRaw * (3 - 2 * tRaw));

        let bodyXLocal = bx0;
        let bodyYLocal = by0;
        if (bodyRig?.BreathY) {
          const bw = smoothstep(bodyRig.BreathY[0], bodyRig.BreathY[1], bodyYLocal);
          bodyYLocal -= (breath * 4.6 + bustY * 3.2) * bw;
        }
        if (bodyRig?.Sphere) {
          applySkull3D(
            bx0,
            by0,
            bodyRig.Sphere,
            bodyX * DEG * 0.65,
            bodyY * DEG * 0.45,
            bodySurfaceDepth * 0.72,
            'body',
            disp,
          );
          bodyXLocal += disp[0];
          bodyYLocal += disp[1];
        }
        const bx =
          neckBodyWorldMat[0] * bodyXLocal + neckBodyWorldMat[2] * bodyYLocal + neckBodyWorldMat[4];
        const by =
          neckBodyWorldMat[1] * bodyXLocal + neckBodyWorldMat[3] * bodyYLocal + neckBodyWorldMat[5];

        let hx = hx0;
        let hy = hy0;
        if (tBend > 1e-4) {
          applySkull3D(
            hx0,
            hy0,
            headRig.Sphere,
            thx,
            thy,
            headSurfaceDepth,
            'head',
            dispAlt,
            hasSeparateEars,
          );
          hx += dispAlt[0];
          hy += dispAlt[1];
        }
        const wx = neckHeadWorldMat[0] * hx + neckHeadWorldMat[2] * hy + neckHeadWorldMat[4];
        const wy = neckHeadWorldMat[1] * hx + neckHeadWorldMat[3] * hy + neckHeadWorldMat[5];
        out[i] = bx + (wx - bx) * tBend;
        out[i + 1] = by + (wy - by) * tBend;
        continue;
      }
    } else if (role === 'earL' || role === 'earR') {
      // Pin inner ear root vertices to the actual posed cheek surface displacement and blend smoothly
      // into recessed ear parallax (`-0.02..-0.12`) toward the outer ear rim -> ZERO ear-cheek gap
      // at ±30° on ANY canvas scale!
      const uEar = (rest[i] - headSphere.Center[0]) / Math.max(1, headSphere.Radius[0]);
      const outward =
        role === 'earL' ? smoothstep(-0.78, -1.16, uEar) : smoothstep(0.78, 1.16, uEar);
      const rimDepth = clamp(
        parallaxDepth > 0 ? -Math.min(0.12, parallaxDepth * 0.12) : parallaxDepth,
        -0.12,
        -0.02,
      );
      applySkull3D(
        rest[i],
        rest[i + 1],
        headSphere,
        thx,
        thy,
        headSurfaceDepth,
        'head',
        disp,
        true,
      );
      applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, rimDepth, 'facial', dispAlt);
      x += disp[0] + (dispAlt[0] - disp[0]) * outward;
      y += disp[1] + (dispAlt[1] - disp[1]) * outward;
    } else if (role === 'nose') {
      applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, parallaxDepth, 'facial', disp);
      x += disp[0];
      y += disp[1];
    } else if (role === 'eyeL' || role === 'eyeR') {
      const eye = role === 'eyeL' ? headRig.EyeL : headRig.EyeR;
      const open = role === 'eyeL' ? eyeLOpen : eyeROpen;
      const smile = role === 'eyeL' ? eyeLSmile : eyeRSmile;
      const hasIris = role === 'eyeL' ? hasSeparateIrisL : hasSeparateIrisR;
      if (hasIris) {
        applyEyelidCover(x, y, eye, open, smile, tmp);
      } else {
        applyEllipse(x, y, eye, open, 0.92, eyeBallX, eyeBallY, smile, tmp);
      }
      x = tmp[0];
      y = tmp[1];
      applySkull3D(x, y, headSphere, thx, thy, parallaxDepth, 'facial', disp);
      x += disp[0];
      y += disp[1];
    } else if (role === 'irisL' || role === 'irisR') {
      const eye = role === 'irisL' ? headRig.EyeL : headRig.EyeR;
      const open = role === 'irisL' ? eyeLOpen : eyeROpen;
      // Crisp, un-squashed iris gliding inside the lowering sclera clipping mask + jelly-eye bounce!
      const jellyScale = 1 + eyeBounce * 0.04;
      const jellyYScale = 1 - eyeBounce * 0.03;
      const cx = eye.Center[0];
      const cy = eye.Center[1];
      x = cx + (x - cx) * jellyScale + eyeBallX * eye.Radius[0] * 0.28 + eyeJiggleX * 2.0;
      y = cy + (y - cy) * jellyYScale - eyeBallY * eye.Radius[1] * 0.24 - eyeJiggleY * 1.6;
      const blinkFollow = (1 - clamp(open, 0, 1)) * eye.Radius[1] * 0.14;
      y += blinkFollow;
      applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, parallaxDepth, 'facial', disp);
      x += disp[0];
      y += disp[1];
    } else if (role === 'eyeHighlightL' || role === 'eyeHighlightR') {
      const eye = role === 'eyeHighlightL' ? headRig.EyeL : headRig.EyeR;
      const open = role === 'eyeHighlightL' ? eyeLOpen : eyeROpen;
      // Specular cornea glints lag slightly behind gaze with liquid low-damping jelly bounce!
      const twinkle = 1 + eyeBounce * 0.065;
      const cx = eye.Center[0];
      const cy = eye.Center[1];
      x = cx + (x - cx) * twinkle + eyeBallX * eye.Radius[0] * 0.22 + eyeHlX * 2.8;
      y = cy + (y - cy) * twinkle - eyeBallY * eye.Radius[1] * 0.18 - eyeHlY * 2.4;
      y += (1 - clamp(open, 0, 1)) * eye.Radius[1] * 0.12;
      applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, parallaxDepth, 'facial', disp);
      x += disp[0];
      y += disp[1];
    } else if (role === 'eyelidLowerL' || role === 'eyelidLowerR') {
      const eye = role === 'eyelidLowerL' ? headRig.EyeL : headRig.EyeR;
      const open = role === 'eyelidLowerL' ? eyeLOpen : eyeROpen;
      const smile = role === 'eyelidLowerL' ? eyeLSmile : eyeRSmile;
      // Lower eyelash rim lifts gently into a joyful curve on smile/squint and rises softly on blink!
      const nu = clamp((x - eye.Center[0]) / Math.max(1, eye.Radius[0]), -1.4, 1.4);
      const arch = Math.max(0, 1 - nu * nu * 0.72);
      const smileLift = smile * Math.min(6, eye.Radius[1] * 0.34) * arch;
      const blinkLift = (1 - clamp(open, 0, 1)) * eye.Radius[1] * 0.24 * arch;
      y -= smileLift + blinkLift;
      applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, parallaxDepth, 'facial', disp);
      x += disp[0];
      y += disp[1];
    } else if (role === 'eyelidL' || role === 'eyelidR') {
      const eye = role === 'eyelidL' ? headRig.EyeL : headRig.EyeR;
      const open = role === 'eyelidL' ? eyeLOpen : eyeROpen;
      const smile = role === 'eyelidL' ? eyeLSmile : eyeRSmile;
      applyEyelidCover(x, y, eye, open, smile, tmp);
      x = tmp[0];
      y = tmp[1];
      applySkull3D(x, y, headSphere, thx, thy, parallaxDepth, 'facial', disp);
      x += disp[0];
      y += disp[1];
    } else if (role === 'eyeClosedL' || role === 'eyeClosedR') {
      const eye = role === 'eyeClosedL' ? headRig.EyeL : headRig.EyeR;
      const smile = role === 'eyeClosedL' ? eyeLSmile : eyeRSmile;
      if (smile > 0.001) {
        const nu = (x - eye.Center[0]) / Math.max(1, eye.Radius[0]);
        const arch = Math.max(0, 1 - nu * nu * 0.85);
        y -= smile * eye.Radius[1] * 0.26 * arch;
      }
      applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, parallaxDepth, 'facial', disp);
      x += disp[0];
      y += disp[1];
    } else if (role === 'browL' || role === 'browR') {
      const brow = role === 'browL' ? headRig.BrowL : headRig.BrowR;
      const val = role === 'browL' ? browLY : browRY;
      const side: -1 | 1 = role === 'browL' ? -1 : 1;
      if (brow && Math.abs(val) > 1e-4) {
        y -= val * Math.max(7, brow.Radius[1] * 0.65);
        rotatePointInPlace(x, y, brow.Center[0], brow.Center[1], -side * val * 0.1, tmp);
        x = tmp[0];
        y = tmp[1];
      }
      applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, parallaxDepth, 'facial', disp);
      x += disp[0];
      y += disp[1];
    } else if (
      role === 'mouth' ||
      role === 'mouthCavity' ||
      role === 'mouthTongue' ||
      role === 'mouthTeeth' ||
      role === 'mouthOpen'
    ) {
      const mouth = headRig.Mouth;
      if (role === 'mouthOpen' || role === 'mouthCavity') {
        applyMouthVowelMorph(x, y, mouth, mouthOpen, mouthForm, mouthX, tmp);
        x = tmp[0];
        y = tmp[1];
      } else if (role === 'mouthTeeth') {
        // Upper teeth stay crisp and anchored to the upper lip without rubber-stretching vertically!
        const cx = mouth.Center[0];
        const rx = Math.max(1, mouth.Radius[0]);
        const ry = Math.max(1, mouth.Radius[1]);
        const oShape = clamp(-mouthForm, 0, 1) * clamp((mouthOpen - 0.15) / 0.55, 0, 1);
        const sx = clamp(0.9 + mouthForm * 0.18 + mouthOpen * 0.06 - oShape * 0.22, 0.58, 1.3);
        x = cx + (x - cx) * sx + mouthX * rx * 0.24;
        y -= mouthOpen * ry * 0.08 + mouthForm * ry * 0.06;
      } else if (role === 'mouthTongue') {
        // Tongue glides smoothly with the lower jaw strictly inside the mouthCavity stencil mask!
        const cx = mouth.Center[0];
        const cy = mouth.Center[1];
        const rx = Math.max(1, mouth.Radius[0]);
        const ry = Math.max(1, mouth.Radius[1]);
        const oShape = clamp(-mouthForm, 0, 1) * clamp((mouthOpen - 0.15) / 0.55, 0, 1);
        const sx = clamp(0.9 + mouthForm * 0.16 - oShape * 0.2, 0.62, 1.24);
        x = cx + (x - cx) * sx + mouthX * rx * 0.2;
        const upperAnchor = cy - ry * 0.45;
        const openScale = clamp(0.2 + mouthOpen * 0.84 + oShape * 0.16, 0.18, 1.15);
        y = upperAnchor + (y - upperAnchor) * openScale;
      } else {
        applyMouthProcedural(x, y, mouth, mouthOpen * 0.3, mouthForm, mouthX, tmp);
        x = tmp[0];
        y = tmp[1];
      }
      applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, parallaxDepth, 'facial', disp);
      x += disp[0];
      y += disp[1];
    } else if (
      role === 'bangs' ||
      role === 'hair' ||
      role === 'hairSideL' ||
      role === 'hairSideR'
    ) {
      if (hairRig?.Bangs && (role === 'bangs' || role === 'hair')) {
        const B = hairRig.Bangs;
        const vy = smoothstep(B.RegionY[0], B.RegionY[1], y);
        const hx =
          smoothstep(B.RegionX[0], B.RegionX[0] + 45, x) *
          smoothstep(B.RegionX[1], B.RegionX[1] - 45, x);
        const wb = vy * hx;
        const tipWave = vy * vy * hx;
        x +=
          (hairFront * wb + (hairFrontTip - hairFront * 0.4) * 0.6 * tipWave) * (B.Amplitude ?? 14);
        y += Math.abs(hairFront) * 2.2 * wb;
      }
      if (hairRig?.SideL && (role === 'bangs' || role === 'hair' || role === 'hairSideL')) {
        applyHairWave(x, y, hairRig.SideL, hairSide, hairSideTip, tmp);
        x = tmp[0];
        y = tmp[1];
      }
      if (hairRig?.SideR && (role === 'bangs' || role === 'hair' || role === 'hairSideR')) {
        applyHairWave(x, y, hairRig.SideR, hairSide * 0.94, hairSideTip * 0.94, tmp);
        x = tmp[0];
        y = tmp[1];
      }
      if (role === 'hair' && tailL) {
        applyHairWave(x, y, tailL, hairBack, hairBackTip, tmp);
        x = tmp[0];
        y = tmp[1];
      }
      if (role === 'hair' && tailR) {
        applyHairWave(x, y, tailR, hairBack * 0.92, hairBackTip * 0.92, tmp);
        x = tmp[0];
        y = tmp[1];
      }
      applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, parallaxDepth, 'hair', disp);
      x += disp[0];
      y += disp[1];
    } else if (role === 'backHair' || role === 'hairTailL' || role === 'hairTailR') {
      if (tailL && (role === 'backHair' || role === 'hairTailL')) {
        applyHairWave(x, y, tailL, hairBack, hairBackTip, tmp);
        x = tmp[0];
        y = tmp[1];
      }
      if (tailR && (role === 'backHair' || role === 'hairTailR')) {
        applyHairWave(x, y, tailR, hairBack * 0.92, hairBackTip * 0.92, tmp);
        x = tmp[0];
        y = tmp[1];
      }
      // Keep backHair and twin-tails pinned seamlessly at the tail root!
      // When a dedicated `backHair` exists, blend from `backHair`'s depth at the pivot into the
      // tail's authored depth; when `backHair` is absent (e.g. bundled Leafy), pin the tail root
      // to the posed bangs/head attachment surface so ±30° yaw never detaches the ponytail cap!
      let backDepth = parallaxDepth > 0 ? -parallaxDepth * 0.55 : parallaxDepth;
      if (role === 'hairTailL' || role === 'hairTailR') {
        const tailSpec = role === 'hairTailL' ? tailL : tailR;
        if (tailSpec) {
          const dRoot =
            Math.hypot(rest[i] - tailSpec.Pivot[0], rest[i + 1] - tailSpec.Pivot[1]) /
            Math.max(1, tailSpec.Length);
          if (backHairRootDepth !== null) {
            const blend = smoothstep(0.02, 0.38, dRoot);
            backDepth = backHairRootDepth + (backDepth - backHairRootDepth) * blend;
            applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, backDepth, 'hair', disp);
            x += disp[0];
            y += disp[1];
          } else if (fallbackTailAttachDepth !== null) {
            const blend = smoothstep(0.04, 0.36, dRoot);
            applySkull3D(
              rest[i],
              rest[i + 1],
              headSphere,
              thx,
              thy,
              fallbackTailAttachDepth,
              bangsLayerSpec ? 'hair' : 'head',
              disp,
              hasSeparateEars,
            );
            applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, backDepth, 'hair', dispAlt);
            x += disp[0] + (dispAlt[0] - disp[0]) * blend;
            y += disp[1] + (dispAlt[1] - disp[1]) * blend;
          } else {
            applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, backDepth, 'hair', disp);
            x += disp[0];
            y += disp[1];
          }
        } else {
          applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, backDepth, 'hair', disp);
          x += disp[0];
          y += disp[1];
        }
      } else {
        applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, backDepth, 'hair', disp);
        x += disp[0];
        y += disp[1];
      }
    } else if (role === 'body') {
      if (bodyRig?.ArmL && Math.abs(armLA) > 1e-4) {
        const A = bodyRig.ArmL;
        const d = Math.hypot(
          (x - A.Center[0]) / Math.max(1, A.Radius[0]),
          (y - A.Center[1]) / Math.max(1, A.Radius[1]),
        );
        const w = smoothstep(1.15, 0.55, d);
        if (w > 0) {
          rotatePointInPlace(x, y, A.Pivot[0], A.Pivot[1], armLA * 0.25 * w, tmp);
          x = tmp[0];
          y = tmp[1];
        }
      }
      if (bodyRig?.ArmR && Math.abs(armRA) > 1e-4) {
        const A = bodyRig.ArmR;
        const d = Math.hypot(
          (x - A.Center[0]) / Math.max(1, A.Radius[0]),
          (y - A.Center[1]) / Math.max(1, A.Radius[1]),
        );
        const w = smoothstep(1.15, 0.55, d);
        if (w > 0) {
          rotatePointInPlace(x, y, A.Pivot[0], A.Pivot[1], -armRA * 0.25 * w, tmp);
          x = tmp[0];
          y = tmp[1];
        }
      }
      if (bodyRig?.BreathY) {
        const bw = smoothstep(bodyRig.BreathY[0], bodyRig.BreathY[1], y);
        y -= (breath * 4.6 + bustY * 3.2) * bw;
      }
      if (bodyRig?.Sphere) {
        applySkull3D(
          rest[i],
          rest[i + 1],
          bodyRig.Sphere,
          bodyX * DEG * 0.65,
          bodyY * DEG * 0.45,
          depth * 0.72,
          'body',
          disp,
        );
        x += disp[0];
        y += disp[1];
      }
    } else if (role === 'accessory' || role === 'blush') {
      if (layer.Bone === 'head') {
        applySkull3D(rest[i], rest[i + 1], headSphere, thx, thy, parallaxDepth, 'hair', disp);
        x += disp[0];
        y += disp[1];
      }
    }

    // Apply any explicit per-layer declarative sway specs (wings, tails, ribbons, skirts, custom).
    if (sways?.length) {
      for (let s = 0; s < sways.length; s++) {
        const spec = sways[s];
        const paramId = spec.Param ?? layer.PhysicsParam ?? 'ParamHairBack';
        applySway(x, y, spec, params[paramId] ?? 0, tmp);
        x = tmp[0];
        y = tmp[1];
      }
    }

    out[i] = m0 * x + m2 * y + m4;
    out[i + 1] = m1 * x + m3 * y + m5;
  }

  void bones;
}
