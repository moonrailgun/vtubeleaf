import type { Leaf2DLayerSpec, Rect4, Vec2 } from './types.ts';

export const DEG = Math.PI / 180;

/** 2D affine transform [a, b, c, d, e, f]: x' = a*x + c*y + e, y' = b*x + d*y + f */
export type Affine2D = [number, number, number, number, number, number];

export const Mat2D = {
  identity(): Affine2D {
    return [1, 0, 0, 1, 0, 0];
  },
  mul(m: Affine2D, n: Affine2D): Affine2D {
    return [
      m[0] * n[0] + m[2] * n[1],
      m[1] * n[0] + m[3] * n[1],
      m[0] * n[2] + m[2] * n[3],
      m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4],
      m[1] * n[4] + m[3] * n[5] + m[5],
    ];
  },
  translate(x: number, y: number): Affine2D {
    return [1, 0, 0, 1, x, y];
  },
  rotate(rad: number): Affine2D {
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return [c, s, -s, c, 0, 0];
  },
  scale(s: number): Affine2D {
    return [s, 0, 0, s, 0, 0];
  },
  rotateAround(px: number, py: number, rad: number): Affine2D {
    return Mat2D.mul(
      Mat2D.translate(px, py),
      Mat2D.mul(Mat2D.rotate(rad), Mat2D.translate(-px, -py)),
    );
  },
  apply(m: Affine2D, x: number, y: number): Vec2 {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  },
  invert(m: Affine2D): Affine2D {
    const det = m[0] * m[3] - m[1] * m[2];
    if (Math.abs(det) < 1e-12) return Mat2D.identity();
    const a = m[3] / det;
    const b = -m[1] / det;
    const c = -m[2] / det;
    const d = m[0] / det;
    return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
  },
};

export function layerMatrix(
  layer: Pick<Leaf2DLayerSpec, 'Position' | 'Rotation' | 'Scale' | 'Anchor'>,
): Affine2D {
  return Mat2D.mul(
    Mat2D.translate(layer.Position[0], layer.Position[1]),
    Mat2D.mul(
      Mat2D.rotate(layer.Rotation * DEG),
      Mat2D.mul(Mat2D.scale(layer.Scale), Mat2D.translate(-layer.Anchor[0], -layer.Anchor[1])),
    ),
  );
}

export type LayerMesh = {
  /** Rest vertex positions in part-image pixel coordinates (length = vertexCount * 2). */
  rest: Float32Array;
  /** Normalized texture coordinates (length = vertexCount * 2). */
  uv: Float32Array;
  /** Triangle index list (3 indices per triangle). */
  triangles: Uint16Array;
  /** Wireframe segment index pairs (2 indices per edge). */
  lines: Uint16Array;
  /** Number of vertices. */
  vertexCount: number;
  /** Tight opaque bounding box [x0, y0, x1, y1] in part-image pixels. */
  bbox: Rect4;
  /** Grid step actually used (may be coarsened if vertex count would exceed WebGL 16-bit index limit). */
  step: number;
};

/**
 * Builds an adaptive opaque-tight triangle mesh from an RGBA pixel buffer.
 * Keeps only cells containing opaque pixels plus a 1-cell border margin so silhouette edges never clip.
 * Automatically coarsens `step` if vertices would exceed 65,000 (WebGL 16-bit index safety).
 */
export function buildLayerMesh(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  requestedStep = 10,
  alphaThreshold = 4,
): LayerMesh {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;

  // Scan ALL pixels (no even-coordinate stride blind spot) and track inclusive bounds so even
  // 1-pixel-wide hair strands or odd-row artwork on 512px+ layers are never dropped as empty!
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

  // Fallback for an empty layer: emit a minimal 1-cell quad so GPU calls remain safe.
  if (x1 < x0 || y1 < y0) {
    return {
      rest: new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
      uv: new Float32Array([
        0,
        0,
        1 / Math.max(1, width),
        0,
        0,
        1 / Math.max(1, height),
        1 / Math.max(1, width),
        1 / Math.max(1, height),
      ]),
      triangles: new Uint16Array([0, 1, 2, 1, 3, 2]),
      lines: new Uint16Array([0, 1, 0, 2, 1, 3, 2, 3, 1, 2]),
      vertexCount: 4,
      bbox: [0, 0, 1, 1],
      step: Math.max(2, requestedStep),
    };
  }

  // Convert inclusive [x0..x1, y0..y1] to exclusive [x0..x1+1, y0..y1+1] before adding 4px margin.
  x0 = Math.max(0, x0 - 4);
  y0 = Math.max(0, y0 - 4);
  x1 = Math.min(width, x1 + 5);
  y1 = Math.min(height, y1 + 5);

  let step = Math.max(4, Math.round(requestedStep));
  let nx = Math.max(1, Math.ceil((x1 - x0) / step));
  let ny = Math.max(1, Math.ceil((y1 - y0) / step));
  // Keep per-layer vertex count fast (<= 9,500 vertices -> <= ~18k triangles max) so even 1024x1536
  // full-body illustrations deform smoothly at 60 FPS without starving the WebView main thread.
  while ((nx + 1) * (ny + 1) > 9500) {
    step += 2;
    nx = Math.max(1, Math.ceil((x1 - x0) / step));
    ny = Math.max(1, Math.ceil((y1 - y0) / step));
  }

  const occupied = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    const cy0 = y0 + j * step;
    const cy1 = Math.min(height, cy0 + step);
    for (let i = 0; i < nx; i++) {
      const cx0 = x0 + i * step;
      const cx1 = Math.min(width, cx0 + step);
      let hit = 0;
      for (let y = cy0; y < cy1 && !hit; y++) {
        const row = y * width;
        for (let x = cx0; x < cx1; x++) {
          if (rgba[(row + x) * 4 + 3] > alphaThreshold) {
            hit = 1;
            break;
          }
        }
      }
      occupied[j * nx + i] = hit;
    }
  }

  // Dilate occupied cells by 1 in every direction so soft alpha fringes never get clipped.
  const used = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      let hit = 0;
      for (let dj = -1; dj <= 1 && !hit; dj++) {
        const b = j + dj;
        if (b < 0 || b >= ny) continue;
        for (let di = -1; di <= 1; di++) {
          const a = i + di;
          if (a >= 0 && a < nx && occupied[b * nx + a]) {
            hit = 1;
            break;
          }
        }
      }
      used[j * nx + i] = hit;
    }
  }

  // Compact vertex list to ONLY vertices referenced by active cells — cuts CPU warp cost by 30-60%!
  const vw = nx + 1;
  const vh = ny + 1;
  const remap = new Int32Array(vw * vh).fill(-1);
  let vertexCount = 0;
  let cellCount = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (!used[j * nx + i]) continue;
      cellCount++;
      const a = j * vw + i;
      const b = a + 1;
      const c = a + vw;
      const d = c + 1;
      if (remap[a] === -1) remap[a] = vertexCount++;
      if (remap[b] === -1) remap[b] = vertexCount++;
      if (remap[c] === -1) remap[c] = vertexCount++;
      if (remap[d] === -1) remap[d] = vertexCount++;
    }
  }

  const rest = new Float32Array(vertexCount * 2);
  const uv = new Float32Array(vertexCount * 2);
  for (let j = 0; j < vh; j++) {
    const py = Math.min(y1, y0 + j * step);
    const v = py / height;
    for (let i = 0; i < vw; i++) {
      const idx = remap[j * vw + i];
      if (idx === -1) continue;
      const px = Math.min(x1, x0 + i * step);
      const k = idx * 2;
      rest[k] = px;
      rest[k + 1] = py;
      uv[k] = px / width;
      uv[k + 1] = v;
    }
  }

  const triangles = new Uint16Array(cellCount * 6);
  const lines = new Uint16Array(cellCount * 10);
  let ti = 0;
  let li = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (!used[j * nx + i]) continue;
      const a = remap[j * vw + i];
      const b = remap[j * vw + i + 1];
      const c = remap[(j + 1) * vw + i];
      const d = remap[(j + 1) * vw + i + 1];
      triangles[ti++] = a;
      triangles[ti++] = b;
      triangles[ti++] = c;
      triangles[ti++] = b;
      triangles[ti++] = d;
      triangles[ti++] = c;

      lines[li++] = a;
      lines[li++] = b;
      lines[li++] = a;
      lines[li++] = c;
      lines[li++] = b;
      lines[li++] = d;
      lines[li++] = c;
      lines[li++] = d;
      lines[li++] = b;
      lines[li++] = c;
    }
  }

  return {
    rest,
    uv,
    triangles,
    lines,
    vertexCount,
    bbox: [x0, y0, x1, y1],
    step,
  };
}
