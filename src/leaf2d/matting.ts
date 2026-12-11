import type { Leaf2DLayerRole, Leaf2DRigSpec, Rect4, Vec2 } from './types.ts';

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/**
 * Checks whether an RGBA image already has meaningful transparency (e.g. from Nano Banana 3 outputLayers).
 */
export function hasNativeAlpha(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): boolean {
  const total = width * height;
  if (total <= 0) return false;
  let transparent = 0;
  let borderTransparent = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const isRowBorder = y === 0 || y === height - 1;
    for (let x = 0; x < width; x++) {
      if (rgba[(row + x) * 4 + 3] < 240) {
        transparent++;
        if (isRowBorder || x === 0 || x === width - 1) {
          borderTransparent++;
        }
      }
    }
  }
  // Distinguish pre-keyed exterior transparency from interior translucency (e.g. semi-transparent
  // glass/watercolor pixels inside a subject framed by a 100% opaque solid chroma/white backdrop).
  if (borderTransparent === 0) return false;
  const perimeterThreshold = Math.max(4, Math.floor((width + height) * 0.25));
  return (
    borderTransparent >= perimeterThreshold ||
    (borderTransparent >= 4 && transparent / total > 0.015)
  );
}

/**
 * Whether a layer role represents hair/wings/tail where enclosed interior solid-background holes
 * (such as the face cavity or curl gaps in back hair) should also be keyed out.
 * Keeps `head` (eye sclera) and `body` (white shirts/collars) strictly border-flood-only.
 */
export function shouldRemoveInteriorHoles(role?: Leaf2DLayerRole): boolean {
  return (
    role === 'backHair' ||
    role === 'bangs' ||
    role === 'hair' ||
    role === 'hairSideL' ||
    role === 'hairSideR' ||
    role === 'hairTailL' ||
    role === 'hairTailR' ||
    role === 'wingL' ||
    role === 'wingR' ||
    role === 'tail'
  );
}

/**
 * Removes a uniform solid background (such as #FFFFFF or chroma green/blue/magenta) using border
 * flood-fill + optional interior hole clearing (for hair layers) + soft anti-aliased edge
 * feathering + RGB color decontamination so edges have zero halo.
 * Preserves interior highlights (like white eyes or cream blouses) enclosed by dark anime outlines!
 */
export function removeSolidBackground(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  tolerance = 36,
  removeInteriorHoles = false,
): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(rgba.length);
  out.set(rgba);
  if (hasNativeAlpha(out, width, height)) return out;

  // Estimate background color by clustering actual RGB triples around the perimeter + corners.
  // Never take independent per-channel medians across corners (which can hallucinate a phantom color
  // absent from the image when bottom-edge clothing occupies the bottom corners).
  const clusterRadius = Math.max(18, tolerance * 0.65);
  type BgCluster = {
    weight: number;
    borderCount: number;
    sumR: number;
    sumG: number;
    sumB: number;
    seedR: number;
    seedG: number;
    seedB: number;
  };
  const clusters: BgCluster[] = [];
  const addSample = (r: number, g: number, b: number, weight: number, onBorder: boolean) => {
    let best: BgCluster | null = null;
    let bestDist = clusterRadius;
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i];
      const cr = c.sumR / c.weight;
      const cg = c.sumG / c.weight;
      const cb = c.sumB / c.weight;
      const d = Math.hypot(r - cr, g - cg, b - cb);
      if (d <= bestDist) {
        bestDist = d;
        best = c;
      }
    }
    if (best) {
      best.weight += weight;
      if (onBorder) best.borderCount++;
      best.sumR += r * weight;
      best.sumG += g * weight;
      best.sumB += b * weight;
    } else {
      clusters.push({
        weight,
        borderCount: onBorder ? 1 : 0,
        sumR: r * weight,
        sumG: g * weight,
        sumB: b * weight,
        seedR: r,
        seedG: g,
        seedB: b,
      });
    }
  };
  const borderStepX = Math.max(1, Math.floor(width / 128));
  const borderStepY = Math.max(1, Math.floor(height / 128));
  for (let x = 0; x < width; x += borderStepX) {
    const topIdx = x * 4;
    addSample(out[topIdx], out[topIdx + 1], out[topIdx + 2], 2, true);
    const botIdx = ((height - 1) * width + x) * 4;
    addSample(out[botIdx], out[botIdx + 1], out[botIdx + 2], 1, true);
  }
  for (let y = 0; y < height; y += borderStepY) {
    const sideWeight = y < height * 0.72 ? 1.5 : 1;
    const leftIdx = y * width * 4;
    addSample(out[leftIdx], out[leftIdx + 1], out[leftIdx + 2], sideWeight, true);
    const rightIdx = (y * width + (width - 1)) * 4;
    addSample(out[rightIdx], out[rightIdx + 1], out[rightIdx + 2], sideWeight, true);
  }
  const samplePatch = (x0: number, y0: number, weight: number) => {
    for (let y = y0; y < Math.min(height, y0 + 6); y++) {
      for (let x = x0; x < Math.min(width, x0 + 6); x++) {
        const idx = (y * width + x) * 4;
        addSample(out[idx], out[idx + 1], out[idx + 2], weight, false);
      }
    }
  };
  samplePatch(0, 0, 1.5);
  samplePatch(Math.max(0, width - 6), 0, 1.5);
  samplePatch(0, Math.max(0, height - 6), 0.75);
  samplePatch(Math.max(0, width - 6), Math.max(0, height - 6), 0.75);

  clusters.sort((a, b) => b.weight - a.weight);
  const chosen = clusters.find((c) => c.borderCount > 0) ?? clusters[0];
  let bgR = chosen ? Math.round(chosen.sumR / chosen.weight) : 255;
  let bgG = chosen ? Math.round(chosen.sumG / chosen.weight) : 255;
  let bgB = chosen ? Math.round(chosen.sumB / chosen.weight) : 255;

  const colorDist = (buf: Uint8ClampedArray, idx: number) => {
    const dr = buf[idx] - bgR;
    const dg = buf[idx + 1] - bgG;
    const db = buf[idx + 2] - bgB;
    return Math.sqrt(dr * dr + dg * dg + db * db);
  };

  // Validate that the chosen centroid actually seeds border pixels; if not, snap to its observed border seed.
  let centroidSeedsBorder = false;
  for (let x = 0; x < width && !centroidSeedsBorder; x += borderStepX) {
    if (
      colorDist(out, x * 4) <= tolerance ||
      colorDist(out, ((height - 1) * width + x) * 4) <= tolerance
    ) {
      centroidSeedsBorder = true;
    }
  }
  for (let y = 0; y < height && !centroidSeedsBorder; y += borderStepY) {
    if (
      colorDist(out, y * width * 4) <= tolerance ||
      colorDist(out, (y * width + (width - 1)) * 4) <= tolerance
    ) {
      centroidSeedsBorder = true;
    }
  }
  if (!centroidSeedsBorder && chosen) {
    bgR = chosen.seedR;
    bgG = chosen.seedG;
    bgB = chosen.seedB;
  }

  // Measure actual background noise/spread along the border so clean PNGs don't over-flood into
  // near-white clothing or dark-green garments, while noisy JPEGs still key cleanly.
  const bgMax = Math.max(bgR, bgG, bgB);
  const bgMin = Math.min(bgR, bgG, bgB);
  const bgSat = bgMax - bgMin;
  let bgNoiseMax = 0;
  let bgBorderCount = 0;
  const accumBorderNoise = (idx: number) => {
    const d = colorDist(out, idx);
    if (d <= tolerance) {
      bgBorderCount++;
      if (d > bgNoiseMax) bgNoiseMax = d;
    }
  };
  for (let x = 0; x < width; x += borderStepX) {
    accumBorderNoise(x * 4);
    accumBorderNoise(((height - 1) * width + x) * 4);
  }
  for (let y = 0; y < height; y += borderStepY) {
    accumBorderNoise(y * width * 4);
    accumBorderNoise((y * width + (width - 1)) * 4);
  }
  const cleanNeutralBg = bgSat <= 5 && bgNoiseMax <= 4 && bgBorderCount > 0;

  // Detect pure chroma-key backdrops (e.g. green/blue/magenta screen) so JPEG 4:2:0 chroma bleed
  // adjacent to the border is flood-cleared and despilled WITHOUT eating differently colored garments.
  const chromaMode: 'none' | 'green' | 'blue' | 'magenta' =
    bgG - Math.max(bgR, bgB) >= 70
      ? 'green'
      : bgB - Math.max(bgR, bgG) >= 70
        ? 'blue'
        : Math.min(bgR, bgB) - bgG >= 70
          ? 'magenta'
          : 'none';
  const chromaSpillScore = (r: number, g: number, b: number): number => {
    if (chromaMode === 'green') return g - Math.max(r, b);
    if (chromaMode === 'blue') return b - Math.max(r, g);
    if (chromaMode === 'magenta') return Math.min(r, b) - g;
    return 0;
  };
  const isBgColor = (buf: Uint8ClampedArray, idx: number, tol: number): boolean => {
    const d = colorDist(buf, idx);
    const r = buf[idx];
    const g = buf[idx + 1];
    const b = buf[idx + 2];
    if (d <= tol) {
      // On a clean pure-white/neutral backdrop, protect subtly tinted unoutlined cream/pastel garments
      // from being flooded away while preserving neutral JPEG gray noise.
      if (cleanNeutralBg && d > 12) {
        const pxSat = Math.max(r, g, b) - Math.min(r, g, b);
        if (pxSat >= 10) return false;
      }
      return true;
    }
    if (chromaMode === 'none') return false;
    // Bound chroma-key flood eligibility by measured distance to the actual backdrop color so a
    // dark-green garment (e.g. RGB(20,140,40), dist ~123 from RGB(0,255,0)) is NEVER keyed away!
    const maxChromaDist = Math.max(tol * 1.6, bgNoiseMax + 44);
    if (d > maxChromaDist) return false;
    const spill = chromaSpillScore(r, g, b);
    if (spill < 56) return false;
    if (chromaMode === 'green') return g >= 110 && Math.abs(r - b) <= 90;
    if (chromaMode === 'blue') return b >= 110 && Math.abs(r - g) <= 90;
    return Math.min(r, b) >= 110 && Math.abs(r - b) <= 90;
  };

  // BFS flood-fill from all 4 borders through pixels matching the background color.
  const visited = new Uint8Array(width * height);
  const isBg = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;

  const trySeed = (x: number, y: number) => {
    const pos = y * width + x;
    if (visited[pos]) return;
    visited[pos] = 1;
    if (isBgColor(out, pos * 4, tolerance)) {
      isBg[pos] = 1;
      queue[tail++] = pos;
    }
  };
  for (let x = 0; x < width; x++) {
    trySeed(x, 0);
    trySeed(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    trySeed(0, y);
    trySeed(width - 1, y);
  }

  while (head < tail) {
    const pos = queue[head++];
    const x = pos % width;
    const y = (pos - x) / width;
    const neighbors = [
      x > 0 ? pos - 1 : -1,
      x + 1 < width ? pos + 1 : -1,
      y > 0 ? pos - width : -1,
      y + 1 < height ? pos + width : -1,
    ];
    for (let k = 0; k < 4; k++) {
      const next = neighbors[k];
      if (next < 0 || visited[next]) continue;
      visited[next] = 1;
      if (isBgColor(out, next * 4, tolerance)) {
        isBg[next] = 1;
        queue[tail++] = next;
      }
    }
  }

  // Optional interior background-cavity pass for hair/wing/tail layers (e.g. face cutout & curl gaps
  // inside back hair). Require a strict background color match on BOTH neutral and chroma backdrops
  // so enclosed silver hair (RGB 253,253,253) or dark-green garments (RGB 20,140,40) are preserved!
  if (removeInteriorHoles) {
    const isChromaBg = bgSat >= 55;
    const holeTol = isChromaBg ? Math.min(tolerance, Math.max(18, bgNoiseMax + 16)) : 3;
    const meanLimit = isChromaBg ? Math.min(tolerance * 0.6, Math.max(14, bgNoiseMax + 10)) : 2.5;
    const compQueue = new Int32Array(width * height);
    for (let start = 0; start < visited.length; start++) {
      if (visited[start]) continue;
      const d0 = colorDist(out, start * 4);
      if (d0 > holeTol) continue;
      let cHead = 0;
      let cTail = 0;
      let distSum = 0;
      visited[start] = 1;
      compQueue[cTail++] = start;
      while (cHead < cTail) {
        const pos = compQueue[cHead++];
        distSum += colorDist(out, pos * 4);
        const x = pos % width;
        const y = (pos - x) / width;
        const neighbors = [
          x > 0 ? pos - 1 : -1,
          x + 1 < width ? pos + 1 : -1,
          y > 0 ? pos - width : -1,
          y + 1 < height ? pos + width : -1,
        ];
        for (let k = 0; k < 4; k++) {
          const next = neighbors[k];
          if (next < 0 || visited[next]) continue;
          if (colorDist(out, next * 4) <= holeTol) {
            visited[next] = 1;
            compQueue[cTail++] = next;
          }
        }
      }
      if (cTail >= 24 && distSum / cTail <= meanLimit) {
        for (let i = 0; i < cTail; i++) {
          isBg[compQueue[i]] = 1;
        }
      }
    }
  }

  // Zero out definite background pixels.
  for (let pos = 0; pos < isBg.length; pos++) {
    if (isBg[pos]) out[pos * 4 + 3] = 0;
  }

  // Anti-aliased 2-pixel fringe matting & color decontamination advancing inward from the confirmed
  // matte boundary (never re-processing the same ring twice; despills chroma bleed on key backdrops).
  const orig = new Uint8ClampedArray(out);
  const softLimit = tolerance * 2.6;
  const matteFrontier = new Uint8Array(isBg);
  const processed = new Uint8Array(isBg);
  const ring = new Uint8Array(width * height);
  for (let pass = 0; pass < 2; pass++) {
    ring.fill(0);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const pos = row + x;
        if (processed[pos]) continue;
        if (
          (x > 0 && matteFrontier[pos - 1]) ||
          (x + 1 < width && matteFrontier[pos + 1]) ||
          (y > 0 && matteFrontier[pos - width]) ||
          (y + 1 < height && matteFrontier[pos + width])
        ) {
          ring[pos] = 1;
        }
      }
    }
    const nextFrontier: number[] = [];
    for (let pos = 0; pos < ring.length; pos++) {
      if (!ring[pos]) continue;
      processed[pos] = 1;
      const idx = pos * 4;
      const r0 = orig[idx];
      const g0 = orig[idx + 1];
      const b0 = orig[idx + 2];
      const d = colorDist(orig, idx);
      const spill = chromaSpillScore(r0, g0, b0);
      const hasChromaSpill = chromaMode !== 'none' && spill > 20;

      // Also detect linear anti-aliasing blends C = alpha * FG + (1 - alpha) * BG along high-contrast
      // edges (such as a dark outline anti-aliased onto white, where RGB(128,128,128) is 220 away from white!).
      let aaAlpha: number | null = null;
      let aaFgR = r0;
      let aaFgG = g0;
      let aaFgB = b0;
      if (pass === 0 && d >= softLimit && !hasChromaSpill) {
        const px = pos % width;
        const py = (pos - px) / width;
        let fgR = 0;
        let fgG = 0;
        let fgB = 0;
        let fgCount = 0;
        for (let oy = -2; oy <= 2; oy++) {
          const ny = py + oy;
          if (ny < 0 || ny >= height) continue;
          const nrow = ny * width;
          for (let ox = -2; ox <= 2; ox++) {
            const nx = px + ox;
            if (nx < 0 || nx >= width) continue;
            const npos = nrow + nx;
            if (isBg[npos] || ring[npos]) continue;
            const nidx = npos * 4;
            if (orig[nidx + 3] < 220) continue;
            fgR += orig[nidx];
            fgG += orig[nidx + 1];
            fgB += orig[nidx + 2];
            fgCount++;
          }
        }
        if (fgCount >= 2) {
          fgR /= fgCount;
          fgG /= fgCount;
          fgB /= fgCount;
          const vx = fgR - bgR;
          const vy = fgG - bgG;
          const vz = fgB - bgB;
          const len2 = vx * vx + vy * vy + vz * vz;
          if (len2 >= 90 * 90) {
            const wx = r0 - bgR;
            const wy = g0 - bgG;
            const wz = b0 - bgB;
            const t = (wx * vx + wy * vy + wz * vz) / len2;
            if (t >= 0.08 && t <= 0.88) {
              const pr = wx - t * vx;
              const pg = wy - t * vy;
              const pb = wz - t * vz;
              const perpDist = Math.hypot(pr, pg, pb);
              if (perpDist <= 22) {
                aaAlpha = t;
                aaFgR = clamp(fgR, 0, 255);
                aaFgG = clamp(fgG, 0, 255);
                aaFgB = clamp(fgB, 0, 255);
              }
            }
          }
        }
      }

      if (d < softLimit || hasChromaSpill || aaAlpha !== null) {
        let alpha =
          aaAlpha !== null
            ? aaAlpha
            : d < softLimit
              ? clamp((d - tolerance * 0.45) / Math.max(1, softLimit - tolerance * 0.45), 0, 1)
              : 1;
        if (hasChromaSpill) {
          const spillAlpha = clamp(1 - (spill - 18) / 54, 0, 1);
          alpha = Math.min(alpha, spillAlpha);
        }
        if (pass === 1) {
          // On the inner 2nd ring, require clearer background proximity so true dark outlines stay solid.
          alpha = Math.min(1, alpha + 0.12);
          if (d >= softLimit * 0.88 && !hasChromaSpill) continue;
        }
        out[idx + 3] = Math.round(orig[idx + 3] * alpha);
        if (alpha > 0.08 && alpha < 0.99) {
          // Recover true foreground color F from blended pixel C = alpha * F + (1 - alpha) * BG.
          let fr = aaAlpha !== null ? aaFgR : clamp((r0 - (1 - alpha) * bgR) / alpha, 0, 255);
          let fg = aaAlpha !== null ? aaFgG : clamp((g0 - (1 - alpha) * bgG) / alpha, 0, 255);
          let fb = aaAlpha !== null ? aaFgB : clamp((b0 - (1 - alpha) * bgB) / alpha, 0, 255);
          if (chromaMode === 'green' && fg > Math.max(fr, fb)) {
            fg = Math.max(fr, fb) + (fg - Math.max(fr, fb)) * 0.25;
          } else if (chromaMode === 'blue' && fb > Math.max(fr, fg)) {
            fb = Math.max(fr, fg) + (fb - Math.max(fr, fg)) * 0.25;
          } else if (chromaMode === 'magenta' && Math.min(fr, fb) > fg) {
            const cap = fg + (Math.min(fr, fb) - fg) * 0.25;
            fr = Math.min(fr, cap);
            fb = Math.min(fb, cap);
          }
          out[idx] = Math.round(fr);
          out[idx + 1] = Math.round(fg);
          out[idx + 2] = Math.round(fb);
        }
        if (alpha < 0.92) {
          nextFrontier.push(pos);
        }
      }
    }
    matteFrontier.fill(0);
    for (let i = 0; i < nextFrontier.length; i++) {
      matteFrontier[nextFrontier[i]] = 1;
    }
  }

  return out;
}

/** Computes the tight opaque bounding box [x0, y0, x1, y1] of an RGBA buffer. */
export function computeOpaqueBounds(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  alphaThreshold = 12,
): Rect4 {
  let x0 = width;
  let y0 = height;
  let x1 = 0;
  let y1 = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (rgba[(row + x) * 4 + 3] > alphaThreshold) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 <= x0 || y1 <= y0) return [0, 0, width, height];
  return [x0, y0, x1 + 1, y1 + 1];
}

export type DetectedFacialLandmarks = {
  eyeL: { center: Vec2; radius: Vec2; rotation: number };
  eyeR: { center: Vec2; radius: Vec2; rotation: number };
  browL: { center: Vec2; radius: Vec2 };
  browR: { center: Vec2; radius: Vec2 };
  mouth: { center: Vec2; radius: Vec2; rotation: number };
  cheekL: { center: Vec2; radius: Vec2 };
  cheekR: { center: Vec2; radius: Vec2 };
  headCenter: Vec2;
  headRadius: Vec2;
  neck: Vec2;
  chinY: number;
  confidence: 'mediapipe' | 'heuristic';
};

/**
 * Pure-pixel heuristic anime facial landmark estimator.
 * Works completely offline on both full-character portraits and isolated bald/face layers by
 * analyzing opaque silhouette geometry + bilateral dark-eye/iris symmetry.
 */
export function estimateLandmarksHeuristic(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  isHeadOnlyLayer: boolean,
): DetectedFacialLandmarks {
  const [bx0, by0, bx1, by1] = computeOpaqueBounds(rgba, width, height, 20);
  const bw = Math.max(16, bx1 - bx0);
  const bh = Math.max(16, by1 - by0);

  // Estimate head box within the opaque silhouette.
  let hx0 = bx0;
  let hx1 = bx1;
  let hy0 = by0;
  let hy1 = by1;

  if (!isHeadOnlyLayer) {
    // Support BOTH bust-up portraits (head = 30-45% height) AND tall full-body illustrations
    // (head = 10-20% height, possibly with a hat or wide ballgown!) by finding the uppermost
    // warm/pale anime face skin band in the upper 48% of the opaque silhouette.
    const upperYEnd = Math.min(height, Math.floor(by0 + bh * 0.48));
    const skinRows: { y: number; cx: number; span: number }[] = [];
    for (let y = Math.floor(by0 + bh * 0.04); y < upperYEnd; y += 2) {
      const row = y * width;
      // Track contiguous horizontal skin runs (allowing small eye/nose gaps) so a raised
      // hand/arm beside the head does NOT skew the face center!
      let bestStart = 0;
      let bestEnd = 0;
      let bestCount = 0;
      let curStart = -1;
      let curEnd = -1;
      let curCount = 0;
      let gap = 0;
      for (let x = bx0; x < bx1; x += 2) {
        const idx = (row + x) * 4;
        const a = rgba[idx + 3];
        const r = rgba[idx];
        const g = rgba[idx + 1];
        const b = rgba[idx + 2];
        const isLightSkin =
          a > 160 && r > 185 && g > 140 && b > 120 && r >= g - 6 && r >= b + 4 && r + g + b < 745;
        const isDeepSkin =
          a > 160 &&
          r >= 72 &&
          r <= 200 &&
          g >= 42 &&
          b >= 26 &&
          r > g + 8 &&
          g >= b + 4 &&
          r - b <= 120 &&
          (r - g) / Math.max(1, r) <= 0.48;
        const isSkin = isLightSkin || isDeepSkin;
        if (isSkin) {
          if (curStart < 0) curStart = x;
          curEnd = x;
          curCount++;
          gap = 0;
        } else if (curStart >= 0) {
          gap += 2;
          if (gap > Math.max(12, bw * 0.04)) {
            if (curCount > bestCount) {
              bestCount = curCount;
              bestStart = curStart;
              bestEnd = curEnd;
            }
            curStart = -1;
            curCount = 0;
            gap = 0;
          }
        }
      }
      if (curStart >= 0 && curCount > bestCount) {
        bestCount = curCount;
        bestStart = curStart;
        bestEnd = curEnd;
      }
      const span = bestEnd - bestStart;
      if (bestCount >= 6 && span >= 16 && span <= bw * 0.72) {
        skinRows.push({ y, cx: (bestStart + bestEnd) / 2, span });
      }
    }

    // Group skin rows into vertical contiguous bands and pick the topmost face-sized cluster.
    const clusters: { y0: number; y1: number; cxSum: number; maxSpan: number; rows: number }[] = [];
    for (const r of skinRows) {
      const prev = clusters[clusters.length - 1];
      if (prev && r.y - prev.y1 <= Math.max(12, bh * 0.025)) {
        prev.y1 = r.y;
        prev.cxSum += r.cx;
        prev.maxSpan = Math.max(prev.maxSpan, r.span);
        prev.rows++;
      } else {
        clusters.push({ y0: r.y, y1: r.y, cxSum: r.cx, maxSpan: r.span, rows: 1 });
      }
    }
    const faceCluster = clusters.find((c) => c.rows >= 4 && c.y1 - c.y0 >= Math.max(16, bh * 0.05));

    if (faceCluster) {
      const faceH = Math.max(28, (faceCluster.y1 - faceCluster.y0) * 1.18);
      const faceW = Math.max(faceCluster.maxSpan * 1.25, faceH * 0.85);
      const cxEst = faceCluster.cxSum / faceCluster.rows;
      hx0 = cxEst - faceW / 2;
      hx1 = cxEst + faceW / 2;
      hy0 = Math.max(by0, faceCluster.y0 - faceH * 0.25);
      hy1 = faceCluster.y1 + faceH * 0.08;
    } else {
      // Fallback for non-skin/styled silhouettes: derive horizontal head center strictly from the
      // upper-body occupied silhouette so an asymmetric lower skirt/cape never shifts the rig into
      // empty air!
      const isTallFullBody = bh / Math.max(1, bw) > 1.35;
      const headH = bh * (isTallFullBody ? 0.17 : 0.34);
      hy0 = by0 + headH * (isTallFullBody ? 0.35 : 0.1);
      hy1 = hy0 + headH;
      let upperSumX = 0;
      let upperCount = 0;
      let upperMinX = width;
      let upperMaxX = 0;
      const uY0 = Math.max(0, Math.floor(by0));
      const uY1 = Math.min(height, Math.ceil(hy1));
      for (let y = uY0; y < uY1; y += 2) {
        const row = y * width;
        for (let x = Math.max(0, Math.floor(bx0)); x < Math.min(width, Math.ceil(bx1)); x += 2) {
          if (rgba[(row + x) * 4 + 3] > 90) {
            upperSumX += x;
            upperCount++;
            if (x < upperMinX) upperMinX = x;
            if (x > upperMaxX) upperMaxX = x;
          }
        }
      }
      const cxEst = upperCount >= 16 ? upperSumX / upperCount : (bx0 + bx1) / 2;
      const upperSpan = upperMaxX > upperMinX ? upperMaxX - upperMinX : bw * 0.55;
      const headW = Math.min(Math.max(24, upperSpan), Math.min(bw * 0.55, headH * 0.88));
      hx0 = cxEst - headW / 2;
      hx1 = cxEst + headW / 2;
    }
  } else {
    // Isolated head+neck(+optional collarbone) layer: find the FIRST local neck narrowing minimum
    // below the widest cheek/ear row, stopping once the silhouette widens into shoulders/collarbone!
    // (Prevents a rounded collarbone vignette bottom from being mistaken for the neck!)
    let maxHeadW = 0;
    let maxHeadY = Math.round(by0 + bh * 0.36);
    const midY0 = Math.floor(by0 + bh * 0.16);
    const midY1 = Math.floor(by0 + bh * 0.54);
    for (let y = midY0; y < midY1; y += 2) {
      let lx = width;
      let rx = 0;
      const row = y * width;
      for (let x = bx0; x < bx1; x += 2) {
        if (rgba[(row + x) * 4 + 3] > 90) {
          if (x < lx) lx = x;
          if (x > rx) rx = x;
        }
      }
      if (rx > lx && rx - lx > maxHeadW) {
        maxHeadW = rx - lx;
        maxHeadY = y;
      }
    }
    let neckY = Math.round(by0 + bh * 0.76);
    let minNeckW = Infinity;
    let enteredNeck = false;
    const scanStart = Math.max(maxHeadY + 6, Math.floor(by0 + bh * 0.42));
    const scanEnd = Math.floor(by0 + bh * 0.88);
    for (let y = scanStart; y < scanEnd; y += 2) {
      let lx = width;
      let rx = 0;
      const row = y * width;
      for (let x = bx0; x < bx1; x += 2) {
        if (rgba[(row + x) * 4 + 3] > 90) {
          if (x < lx) lx = x;
          if (x > rx) rx = x;
        }
      }
      const span = rx - lx;
      if (span <= 8) continue;
      if (span < minNeckW) {
        minNeckW = span;
        neckY = y;
        if (maxHeadW > 24 && span < maxHeadW * 0.56) {
          enteredNeck = true;
        }
      } else if (enteredNeck && span > minNeckW * 1.14 + 6) {
        // Widening into collarbone/shoulders: stop here!
        break;
      }
    }
    if (enteredNeck && maxHeadW > 24) {
      hy1 = Math.max(by0 + bh * 0.48, neckY - Math.max(6, (neckY - by0) * 0.08));
    } else {
      hy1 = by0 + bh * 0.74;
    }
    // Recompute horizontal head bounds strictly ABOVE the detected neck so an asymmetric collar
    // or shoulder remnant below `hy1` never pulls the face center/eyes/mouth sideways.
    let headMinX = width;
    let headMaxX = 0;
    const headScanEnd = Math.min(height, Math.ceil(hy1));
    for (let y = Math.max(0, Math.floor(by0)); y < headScanEnd; y++) {
      const row = y * width;
      for (let x = Math.max(0, Math.floor(bx0)); x < Math.min(width, Math.ceil(bx1)); x++) {
        if (rgba[(row + x) * 4 + 3] > 90) {
          if (x < headMinX) headMinX = x;
          if (x > headMaxX) headMaxX = x;
        }
      }
    }
    if (headMaxX - headMinX >= 16) {
      hx0 = headMinX;
      hx1 = headMaxX + 1;
    }
  }

  const headW = Math.max(24, hx1 - hx0);
  const headH = Math.max(24, hy1 - hy0);
  const cx = (hx0 + hx1) / 2;

  // Refine eye vertical & horizontal centers by finding dark symmetric eyelash/iris clusters inside the mid-lower face band!
  const searchY0 = Math.max(0, Math.floor(hy0 + headH * 0.36));
  const searchY1 = Math.min(height - 1, Math.floor(hy0 + headH * 0.76));
  const searchXHalf = Math.floor(headW * 0.38);

  let bestScore = -1;
  let bestEyeY = hy0 + headH * 0.56;
  let bestHalfSpan = headW * 0.22;

  for (let y = searchY0; y <= searchY1; y += 2) {
    const row = y * width;
    for (let dx = Math.floor(headW * 0.13); dx <= searchXHalf; dx += 2) {
      const lx = Math.round(cx - dx);
      const rx = Math.round(cx + dx);
      if (lx < 4 || rx >= width - 4) continue;
      // Measure bilateral darkness + local contrast (anime eyelashes/irises are dark surrounded by bright sclera/skin).
      let darkL = 0;
      let darkR = 0;
      for (let oy = -3; oy <= 3; oy += 2) {
        const rIdx = clamp(y + oy, 0, height - 1) * width;
        for (let ox = -4; ox <= 4; ox += 2) {
          const iL = (rIdx + clamp(lx + ox, 0, width - 1)) * 4;
          const iR = (rIdx + clamp(rx + ox, 0, width - 1)) * 4;
          if (rgba[iL + 3] > 180) {
            const lumL = (rgba[iL] * 0.299 + rgba[iL + 1] * 0.587 + rgba[iL + 2] * 0.114) / 255;
            if (lumL < 0.45) darkL += 0.45 - lumL;
          }
          if (rgba[iR + 3] > 180) {
            const lumR = (rgba[iR] * 0.299 + rgba[iR + 1] * 0.587 + rgba[iR + 2] * 0.114) / 255;
            if (lumR < 0.45) darkR += 0.45 - lumR;
          }
        }
      }
      // Favor strong bilateral symmetry (both eyes equally dark).
      const score = Math.min(darkL, darkR) * 2 + (darkL + darkR) * 0.15;
      if (score > bestScore) {
        bestScore = score;
        bestEyeY = y;
        bestHalfSpan = dx;
      }
    }
  }

  // Fallback to canonical anime proportions if the image has very low contrast.
  const eyeY = bestScore > 0.35 ? bestEyeY : hy0 + headH * 0.56;
  const eyeHalfSpan = bestScore > 0.35 ? bestHalfSpan : headW * 0.21;
  const eyeRx = Math.max(6, eyeHalfSpan * 0.46);
  const eyeRy = Math.max(5, eyeRx * 0.72);
  const chinY = hy1;
  const mouthY = eyeY + (chinY - eyeY) * 0.58;
  const mouthRx = Math.max(5, eyeHalfSpan * 0.34);
  const mouthRy = Math.max(4, mouthRx * 0.65);

  const eyeLCenter: Vec2 = [cx - eyeHalfSpan, eyeY];
  const eyeRCenter: Vec2 = [cx + eyeHalfSpan, eyeY];

  return snapAnimeEyesAndMouth(rgba, width, height, {
    eyeL: { center: eyeLCenter, radius: [eyeRx, eyeRy], rotation: 0 },
    eyeR: { center: eyeRCenter, radius: [eyeRx, eyeRy], rotation: 0 },
    browL: {
      center: [eyeLCenter[0], eyeY - eyeRy * 1.48],
      radius: [eyeRx * 0.95, eyeRy * 0.55],
    },
    browR: {
      center: [eyeRCenter[0], eyeY - eyeRy * 1.48],
      radius: [eyeRx * 0.95, eyeRy * 0.55],
    },
    mouth: {
      center: [cx, mouthY],
      radius: [mouthRx, mouthRy],
      rotation: 0,
    },
    cheekL: {
      center: [eyeLCenter[0] - eyeRx * 0.12, eyeY + eyeRy * 1.25],
      radius: [eyeRx * 0.65, eyeRy * 0.55],
    },
    cheekR: {
      center: [eyeRCenter[0] + eyeRx * 0.12, eyeY + eyeRy * 1.25],
      radius: [eyeRx * 0.65, eyeRy * 0.55],
    },
    headCenter: [cx, hy0 + headH * 0.5],
    headRadius: [headW * 0.54, headH * 0.56],
    neck: [cx, isHeadOnlyLayer ? Math.min(by1 - 4, chinY + headH * 0.14) : chinY + headH * 0.1],
    chinY,
    confidence: 'heuristic',
  });
}

/**
 * Pixel-level anime facial landmark refinement:
 * MediaPipe is trained on real human proportions (longer nose / lower mouth) and often places
 * anime eyes slightly high on the upper lash and the mouth slightly below the drawn smile line.
 * This pass snaps the mouth Y onto the actual drawn lip stroke between eyes and chin and centers
 * each eye vertically on its iris + lash mass, keeping stylized anime faces pixel-accurate.
 */
export function snapAnimeEyesAndMouth(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  lm: DetectedFacialLandmarks,
): DetectedFacialLandmarks {
  const refineEye = (eye: { center: Vec2; radius: Vec2; rotation: number }) => {
    const cx = eye.center[0];
    const cy = eye.center[1];
    const rx = eye.radius[0];
    const ry = eye.radius[1];
    const x0 = Math.max(0, Math.floor(cx - rx * 0.72));
    const x1 = Math.min(width - 1, Math.ceil(cx + rx * 0.72));
    const y0 = Math.max(0, Math.floor(cy - ry * 0.65));
    const y1 = Math.min(height - 1, Math.ceil(cy + ry * 1.15));
    let wSum = 0;
    let ySum = 0;
    for (let y = y0; y <= y1; y++) {
      const row = y * width;
      for (let x = x0; x <= x1; x++) {
        const idx = (row + x) * 4;
        if (rgba[idx + 3] < 180) continue;
        const r = rgba[idx];
        const g = rgba[idx + 1];
        const b = rgba[idx + 2];
        const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
        const sat = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
        // Weight both dark lashes/pupils and colored irises while ignoring bright skin/sclera.
        const darkW = lum < 0.58 ? (0.58 - lum) * 1.4 : 0;
        const irisW = sat > 0.18 && lum < 0.82 ? sat * 1.2 : 0;
        const w = darkW + irisW;
        if (w > 0.05) {
          wSum += w;
          ySum += y * w;
        }
      }
    }
    if (wSum > 6) {
      const nextY = clamp(ySum / wSum, cy - ry * 0.35, cy + ry * 0.55);
      return { ...eye, center: [cx, Number(nextY.toFixed(1))] as Vec2 };
    }
    return eye;
  };

  const eyeL = refineEye(lm.eyeL);
  const eyeR = refineEye(lm.eyeR);
  const eyeY = (eyeL.center[1] + eyeR.center[1]) * 0.5;
  const eyeRy = (eyeL.radius[1] + eyeR.radius[1]) * 0.5;
  const mx = lm.mouth.center[0];
  const my = lm.mouth.center[1];
  const mRx = lm.mouth.radius[0];

  // Search horizontal rows strictly below the nose and cleanly above the chin outline (never on neck!).
  const eyeSpan = Math.max(
    24,
    Math.hypot(eyeR.center[0] - eyeL.center[0], eyeR.center[1] - eyeL.center[1]),
  );
  const maxY = Math.max(0, height - 1);
  const maxX = Math.max(0, width - 1);
  const canonicalChinMin = Math.min(maxY, eyeY + eyeSpan * 0.62);
  const canonicalChinMax = Math.min(maxY, eyeY + eyeSpan * 1.15);
  // Use canonical bounds strictly to constrain the mouth search window; retain a valid supplied
  // chin (e.g. MediaPipe landmark on a long-faced character) instead of overwriting it!
  const searchChinY = clamp(
    lm.chinY,
    Math.min(canonicalChinMin, canonicalChinMax),
    Math.max(canonicalChinMin, canonicalChinMax),
  );
  const hasValidSuppliedChin =
    Number.isFinite(lm.chinY) &&
    lm.chinY > eyeY + Math.max(4, eyeSpan * 0.45) &&
    lm.chinY <= maxY &&
    (lm.confidence === 'mediapipe' || lm.chinY <= eyeY + eyeSpan * 2.2);
  const preservedChinY = hasValidSuppliedChin ? lm.chinY : searchChinY;
  const chinBound = searchChinY - Math.max(10, eyeRy * 0.5);
  const searchTop = Math.max(0, Math.floor(eyeY + Math.max(eyeRy * 1.45, eyeSpan * 0.42)));
  const searchBot = Math.min(
    Math.max(0, height - 3),
    Math.floor(Math.min(chinBound, eyeY + eyeSpan * 0.88)),
  );
  const halfW = Math.max(6, Math.round(mRx * 0.72));
  const sx0 = Math.max(1, Math.floor(mx - halfW));
  const sx1 = Math.min(Math.max(1, width - 2), Math.ceil(mx + halfW));

  let bestScore = 0;
  let bestMouthY = clamp(my, 0, maxY);
  const targetY = eyeY + (searchChinY - eyeY) * 0.56;
  if (searchTop <= searchBot && sx0 <= sx1) {
    for (let y = searchTop; y <= searchBot; y++) {
      let rowContrast = 0;
      let darkCount = 0;
      let validCols = 0;
      for (let x = sx0; x <= sx1; x++) {
        const idx = (y * width + x) * 4;
        if (rgba[idx + 3] < 180) continue;
        const lum = (rgba[idx] * 0.299 + rgba[idx + 1] * 0.587 + rgba[idx + 2] * 0.114) / 255;
        // Compare with local skin ~4px above and below to pick thin horizontal smile lines (not blush!).
        const upIdx = (Math.max(0, y - 4) * width + x) * 4;
        const dnIdx = (Math.min(maxY, y + 4) * width + x) * 4;
        const upLum =
          (rgba[upIdx] * 0.299 + rgba[upIdx + 1] * 0.587 + rgba[upIdx + 2] * 0.114) / 255;
        const dnLum =
          (rgba[dnIdx] * 0.299 + rgba[dnIdx + 1] * 0.587 + rgba[dnIdx + 2] * 0.114) / 255;
        const surround = (upLum + dnLum) * 0.5;
        const dip = surround - lum;
        validCols++;
        if (dip > 0.06 && surround > 0.68) {
          rowContrast += dip;
          darkCount++;
        }
      }
      if (validCols > 4 && darkCount >= 3) {
        // Gentle proximity prior toward canonical anime mouth height.
        const distPenalty = 1 / (1 + Math.abs(y - targetY) / Math.max(24, eyeRy * 2));
        const score = (rowContrast / validCols) * (0.65 + 0.35 * distPenalty);
        if (score > bestScore) {
          bestScore = score;
          bestMouthY = y;
        }
      }
    }
  }

  // Keep valid source landmarks whenever the search interval is empty or has insufficient visual evidence,
  // and always clamp coordinates strictly inside the image bounds.
  const nextMouthY =
    bestScore > 0.025
      ? clamp(bestMouthY, 0, maxY)
      : searchTop <= searchBot && (my < 0 || my > maxY)
        ? clamp(my, searchTop, searchBot)
        : clamp(my, 0, maxY);
  const clampedEyeL = {
    ...eyeL,
    center: [clamp(eyeL.center[0], 0, maxX), clamp(eyeL.center[1], 0, maxY)] as Vec2,
  };
  const clampedEyeR = {
    ...eyeR,
    center: [clamp(eyeR.center[0], 0, maxX), clamp(eyeR.center[1], 0, maxY)] as Vec2,
  };
  return {
    ...lm,
    eyeL: clampedEyeL,
    eyeR: clampedEyeR,
    chinY: Number(clamp(preservedChinY, 0, maxY).toFixed(1)),
    mouth: {
      ...lm.mouth,
      center: [Number(clamp(mx, 0, maxX).toFixed(1)), Number(nextMouthY.toFixed(1))],
    },
  };
}

/**
 * Classifies an uploaded layer's role based on its filename or vertical/opacity geometry.
 */
export function inferLayerRole(name: string, index: number, total: number): Leaf2DLayerRole {
  const lower = name.toLowerCase();
  if (/back.?hair|twin|ponytail|后发|双马尾|馬尾/.test(lower)) return 'backHair';
  if (/bang|front.?hair|fringe|前发|刘海|前髪/.test(lower)) return 'bangs';
  if (/side.?hair.*l|左.*侧发/.test(lower)) return 'hairSideL';
  if (/side.?hair.*r|右.*侧发/.test(lower)) return 'hairSideR';
  if (/hair|髪|发/.test(lower)) return 'hair';
  if (/head|face|顔|脸|头/.test(lower)) return 'head';
  if (/body|torso|cloth|outfit|胴|身|衣/.test(lower)) return 'body';
  if (/leg|skirt|脚|裙/.test(lower)) return 'legs';
  if (/wing.*l|左.*翼|左.*羽/.test(lower)) return 'wingL';
  if (/wing.*r|右.*翼|右.*羽/.test(lower)) return 'wingR';
  if (/tail|尾/.test(lower)) return 'tail';
  if (/mouth.?open|张嘴/.test(lower)) return 'mouthOpen';
  if (/mouth|口|嘴/.test(lower)) return 'mouth';
  if (/blush|cheek|腮红|チーク/.test(lower)) return 'blush';
  if (/acc|ribbon|pin|hat|饰|发夹|蝴蝶结/.test(lower)) return 'accessory';

  if (total === 1) return 'head';
  if (total === 2) return index === 0 ? 'body' : 'head';
  if (total === 3) return (['backHair', 'body', 'head'] as const)[index] ?? 'custom';
  if (index === 0) return 'backHair';
  if (index === 1) return 'head';
  if (index === 2) return 'body';
  if (index === 3) return 'bangs';
  return 'accessory';
}

/** Builds a complete `Leaf2DRigSpec` from detected landmarks and layer layout. */
export function buildRigSpecFromLandmarks(options: {
  headLayerId: string;
  bodyLayerId?: string;
  waistLayerId: string;
  canvasWidth: number;
  canvasHeight: number;
  landmarks: DetectedFacialLandmarks;
  mouthMode?: 'procedural' | 'squash' | 'layer';
}): Leaf2DRigSpec {
  const {
    landmarks: lm,
    canvasWidth,
    canvasHeight,
    headLayerId,
    bodyLayerId,
    waistLayerId,
  } = options;
  const eyeSpan = Math.hypot(
    lm.eyeR.center[0] - lm.eyeL.center[0],
    lm.eyeR.center[1] - lm.eyeL.center[1],
  );
  const headW = Math.max(lm.headRadius[0] * 2, eyeSpan * 2.2);
  const headH = Math.max(lm.headRadius[1] * 2, headW * 1.08);
  const cx = lm.headCenter[0];
  const cy = lm.headCenter[1];

  const waistY = Math.min(canvasHeight * 0.84, lm.neck[1] + headH * 1.45);
  const chestTopY = lm.neck[1] + headH * 0.16;
  const chestBotY = Math.min(canvasHeight * 0.78, lm.neck[1] + headH * 1.12);

  return {
    Waist: { Layer: waistLayerId, Point: [cx, waistY] },
    Neck: { Layer: headLayerId, Point: [lm.neck[0], lm.neck[1]] },
    Head: {
      Layer: headLayerId,
      Sphere: { Center: [cx, cy], Radius: [lm.headRadius[0] * 1.15, lm.headRadius[1] * 1.15] },
      NeckFade: [lm.chinY + headH * 0.015, lm.neck[1] + headH * 0.18],
      EyeL: {
        Center: lm.eyeL.center,
        Radius: lm.eyeL.radius,
        Rotation: lm.eyeL.rotation,
        Lid: 0.28,
        Falloff: 1.72,
      },
      EyeR: {
        Center: lm.eyeR.center,
        Radius: lm.eyeR.radius,
        Rotation: lm.eyeR.rotation,
        Lid: 0.28,
        Falloff: 1.72,
      },
      BrowL: { Center: lm.browL.center, Radius: lm.browL.radius },
      BrowR: { Center: lm.browR.center, Radius: lm.browR.radius },
      Mouth: {
        Center: lm.mouth.center,
        Radius: lm.mouth.radius,
        Rotation: lm.mouth.rotation,
        Lid: -0.2,
        Falloff: 1.4,
        Mode: options.mouthMode ?? 'procedural',
        InteriorColor: '#8b3545',
        TongueColor: '#e87f8f',
        LipColor: '#5c3735',
      },
      CheekL: { Center: lm.cheekL.center, Radius: lm.cheekL.radius, Color: '#ff7b94' },
      CheekR: { Center: lm.cheekR.center, Radius: lm.cheekR.radius, Color: '#ff7b94' },
    },
    Body: {
      Layer: bodyLayerId ?? waistLayerId,
      Sphere: {
        Center: [cx, (chestTopY + chestBotY) * 0.5],
        Radius: [
          Math.max(headW * 0.85, canvasWidth * 0.24),
          Math.max(headH * 0.95, canvasHeight * 0.24),
        ],
      },
      BreathY: [chestBotY, chestTopY],
      ArmL: {
        Pivot: [cx - headW * 0.65, chestTopY + headH * 0.18],
        Center: [cx - headW * 0.95, chestTopY + headH * 0.78],
        Radius: [headW * 0.45, headH * 0.75],
      },
      ArmR: {
        Pivot: [cx + headW * 0.65, chestTopY + headH * 0.18],
        Center: [cx + headW * 0.95, chestTopY + headH * 0.78],
        Radius: [headW * 0.45, headH * 0.75],
      },
    },
    Hair: {
      Sphere: {
        Center: [cx, cy - headH * 0.06],
        Radius: [lm.headRadius[0] * 1.28, lm.headRadius[1] * 1.28],
      },
      Depth: 1.12,
      Bangs: {
        Pivot: [cx, cy - headH * 0.5],
        RegionX: [cx - headW * 0.48, cx + headW * 0.48],
        RegionY: [cy - headH * 0.45, lm.eyeL.center[1] + lm.eyeL.radius[1] * 0.6],
        Amplitude: Math.max(6, headW * 0.036),
      },
      SideL: {
        Pivot: [cx - headW * 0.44, cy - headH * 0.18],
        Length: headH * 0.85,
        Amplitude: 0.1,
        Power: 1.35,
        Axis: 'rotate',
        RegionX: [cx - headW * 0.18, cx - headW * 0.36],
        RegionY: [cy - headH * 0.15, cy + headH * 0.15],
        Param: 'ParamHairSide',
      },
      SideR: {
        Pivot: [cx + headW * 0.44, cy - headH * 0.18],
        Length: headH * 0.85,
        Amplitude: 0.1,
        Power: 1.35,
        Axis: 'rotate',
        RegionX: [cx + headW * 0.18, cx + headW * 0.36],
        RegionY: [cy - headH * 0.15, cy + headH * 0.15],
        Param: 'ParamHairSide',
      },
      TailL: {
        Pivot: [cx - headW * 0.56, cy - headH * 0.28],
        Length: headH * 1.85,
        Amplitude: 0.15,
        Power: 1.4,
        Axis: 'rotate',
        RegionX: [cx, cx - headW * 0.25],
        RegionY: [cy - headH * 0.35, cy - headH * 0.05],
        Param: 'ParamHairBack',
      },
      TailR: {
        Pivot: [cx + headW * 0.56, cy - headH * 0.28],
        Length: headH * 1.85,
        Amplitude: 0.15,
        Power: 1.4,
        Axis: 'rotate',
        RegionX: [cx, cx + headW * 0.25],
        RegionY: [cy - headH * 0.35, cy - headH * 0.05],
        Param: 'ParamHairBack',
      },
    },
  };
}
