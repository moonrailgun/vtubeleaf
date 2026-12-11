import type { Parameter } from '../state.ts';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export type MotionCurve = {
  Target: string;
  Id: string;
  FadeInTime?: number;
  FadeOutTime?: number;
  Segments: number[];
};

export type CubismMotionJson = {
  Version?: number;
  Meta?: {
    Duration?: number;
    Fps?: number;
    Loop?: boolean;
    FadeInTime?: number;
    FadeOutTime?: number;
  };
  Curves?: MotionCurve[];
};

export type CubismExpressionJson = {
  Type?: string;
  FadeInTime?: number;
  FadeOutTime?: number;
  Parameters?: { Id: string; Value: number; Blend?: string }[];
};

/** Evaluates a Cubism 3/4 motion3.json curve at `time` seconds. */
export function evaluateMotionCurve(segments: number[], time: number): number {
  if (!segments || segments.length < 2) return 0;
  let t0 = segments[0];
  let v0 = segments[1];
  if (time <= t0) return v0;

  let index = 2;
  while (index < segments.length) {
    const type = segments[index];
    if (type === 0) {
      // Linear: [0, t1, v1]
      if (index + 2 >= segments.length) break;
      const t1 = segments[index + 1];
      const v1 = segments[index + 2];
      if (time <= t1) {
        const span = t1 - t0;
        if (span <= 1e-9) return v1;
        return v0 + ((time - t0) / span) * (v1 - v0);
      }
      t0 = t1;
      v0 = v1;
      index += 3;
    } else if (type === 1) {
      // Cubic Bezier: [1, cx1, cy1, cx2, cy2, t1, v1]
      if (index + 6 >= segments.length) break;
      const cx1 = segments[index + 1];
      const cy1 = segments[index + 2];
      const cx2 = segments[index + 3];
      const cy2 = segments[index + 4];
      const t1 = segments[index + 5];
      const v1 = segments[index + 6];
      if (time <= t1) {
        const span = t1 - t0;
        if (span <= 1e-9) return v1;
        // Solve cubic Bezier X(u) = time via fast Newton-Raphson + bisection fallback.
        let u = clamp((time - t0) / span, 0, 1);
        for (let iter = 0; iter < 5; iter++) {
          const inv = 1 - u;
          const x =
            inv * inv * inv * t0 + 3 * inv * inv * u * cx1 + 3 * inv * u * u * cx2 + u * u * u * t1;
          const dx =
            3 * inv * inv * (cx1 - t0) + 6 * inv * u * (cx2 - cx1) + 3 * u * u * (t1 - cx2);
          if (Math.abs(dx) < 1e-7) break;
          const next = u - (x - time) / dx;
          if (Math.abs(next - u) < 1e-5) {
            u = clamp(next, 0, 1);
            break;
          }
          u = clamp(next, 0, 1);
        }
        const inv = 1 - u;
        return (
          inv * inv * inv * v0 + 3 * inv * inv * u * cy1 + 3 * inv * u * u * cy2 + u * u * u * v1
        );
      }
      t0 = t1;
      v0 = v1;
      index += 7;
    } else if (type === 2) {
      // Stepped: [2, t1, v1]
      if (index + 2 >= segments.length) break;
      const t1 = segments[index + 1];
      const v1 = segments[index + 2];
      if (time < t1) return v0;
      t0 = t1;
      v0 = v1;
      index += 3;
    } else if (type === 3) {
      // InverseStepped: [3, t1, v1]
      if (index + 2 >= segments.length) break;
      const t1 = segments[index + 1];
      const v1 = segments[index + 2];
      if (time <= t1) return v1;
      t0 = t1;
      v0 = v1;
      index += 3;
    } else {
      break;
    }
  }
  return v0;
}

export type ActiveExpressionState = {
  id: string;
  data: CubismExpressionJson;
  from: number;
  weight: number;
  target: number;
  elapsed: number;
  duration: number;
};

const cosineEase = (t: number) => 0.5 - 0.5 * Math.cos(clamp(t, 0, 1) * Math.PI);

/** Evaluates active stackable expressions onto `params`, matching Cubism Add/Multiply/Overwrite semantics. */
export class Leaf2DExpressionPlayer {
  readonly layers = new Map<string, ActiveExpressionState>();

  set(id: string, data: CubismExpressionJson, active: boolean, fadeSeconds?: number) {
    const prev = this.layers.get(id);
    const authored = active ? data.FadeInTime : data.FadeOutTime;
    const duration =
      fadeSeconds !== undefined
        ? Math.max(0, fadeSeconds)
        : Number.isFinite(authored) && authored! >= 0
          ? authored!
          : 0.35;
    if (active && prev?.target === 0) this.layers.delete(id);
    this.layers.set(id, {
      id,
      data,
      from: prev?.weight ?? 0,
      weight: prev?.weight ?? 0,
      target: active ? 1 : 0,
      elapsed: 0,
      duration,
    });
  }

  clear() {
    this.layers.clear();
  }

  activeParameterIds(): Set<string> {
    const ids = new Set<string>();
    for (const layer of this.layers.values()) {
      for (const p of layer.data.Parameters ?? []) ids.add(p.Id);
    }
    return ids;
  }

  update(
    dtSeconds: number,
    params: Record<string, number>,
    paramMap: Map<string, Parameter>,
  ): boolean {
    let removed = false;
    const dt = clamp(dtSeconds, 0, 0.1);
    for (const [id, layer] of this.layers) {
      layer.elapsed += dt;
      const progress = layer.duration <= 0 ? 1 : clamp(layer.elapsed / layer.duration, 0, 1);
      layer.weight = layer.from + (layer.target - layer.from) * cosineEase(progress);
      if (layer.target === 0 && progress >= 1) {
        this.layers.delete(id);
        removed = true;
        continue;
      }
      const w = layer.weight;
      if (w <= 0) continue;
      for (const entry of layer.data.Parameters ?? []) {
        const meta = paramMap.get(entry.Id);
        const current = params[entry.Id] ?? meta?.default ?? 0;
        const blend = entry.Blend ?? 'Add';
        let next = current;
        if (blend === 'Overwrite') {
          next = current + (entry.Value - current) * w;
        } else if (blend === 'Multiply') {
          next = current * (1 + (entry.Value - 1) * w);
        } else {
          // Add
          next = current + entry.Value * w;
        }
        params[entry.Id] = meta ? clamp(next, meta.min, meta.max) : next;
      }
    }
    return removed;
  }
}

export type ActiveMotionState = {
  id: string;
  data: CubismMotionJson;
  duration: number;
  elapsed: number;
  fadeIn: number;
  fadeOut: number;
  loop: boolean;
  finished: boolean;
  curves: MotionCurve[];
};

/** Evaluates a Cubism 3/4 motion3.json clip onto `params` and `parts`. */
export class Leaf2DMotionPlayer {
  current?: ActiveMotionState;

  start(
    id: string,
    data: CubismMotionJson,
    options: { loop: boolean; fadeIn?: number; fadeOut?: number },
  ) {
    const duration = Math.max(0.05, Number(data.Meta?.Duration) || 1);
    const fadeIn =
      options.fadeIn ??
      (Number.isFinite(data.Meta?.FadeInTime) ? Math.max(0, data.Meta!.FadeInTime!) : 0.25);
    const fadeOut =
      options.fadeOut ??
      (Number.isFinite(data.Meta?.FadeOutTime) ? Math.max(0, data.Meta!.FadeOutTime!) : 0.25);
    this.current = {
      id,
      data,
      duration,
      elapsed: 0,
      fadeIn,
      fadeOut,
      loop: options.loop,
      finished: false,
      curves: data.Curves ?? [],
    };
  }

  stop() {
    this.current = undefined;
  }

  update(
    dtSeconds: number,
    params: Record<string, number>,
    parts: Record<string, number>,
    paramMap: Map<string, Parameter>,
    eyeBlinkIds: readonly string[],
    lipSyncIds: readonly string[],
  ): boolean {
    const state = this.current;
    if (!state) return false;
    state.elapsed += clamp(dtSeconds, 0, 0.1);
    let sampleTime = state.elapsed;
    let weight = 1;

    if (state.loop) {
      if (state.fadeIn > 0 && state.elapsed < state.fadeIn) {
        weight = cosineEase(state.elapsed / state.fadeIn);
      }
      sampleTime = state.elapsed % state.duration;
    } else {
      if (state.elapsed >= state.duration) {
        sampleTime = state.duration;
        state.finished = true;
      }
      if (state.fadeIn > 0 && state.elapsed < state.fadeIn) {
        weight = Math.min(weight, cosineEase(state.elapsed / state.fadeIn));
      }
      if (state.fadeOut > 0 && state.duration - state.elapsed < state.fadeOut) {
        const remaining = Math.max(0, state.duration - state.elapsed);
        weight = Math.min(weight, cosineEase(remaining / state.fadeOut));
      }
    }

    for (const curve of state.curves) {
      const value = evaluateMotionCurve(curve.Segments, sampleTime);
      if (curve.Target === 'Parameter') {
        const meta = paramMap.get(curve.Id);
        const base = params[curve.Id] ?? meta?.default ?? 0;
        const blended = base + (value - base) * weight;
        params[curve.Id] = meta ? clamp(blended, meta.min, meta.max) : blended;
      } else if (curve.Target === 'PartOpacity') {
        const base = parts[curve.Id] ?? 1;
        parts[curve.Id] = clamp(base + (value - base) * weight, 0, 1);
      } else if (curve.Target === 'Model' && curve.Id === 'EyeBlink') {
        for (const id of eyeBlinkIds) {
          const base = params[id] ?? 1;
          params[id] = clamp(base * (1 - weight + value * weight), 0, 1.2);
        }
      } else if (curve.Target === 'Model' && curve.Id === 'LipSync') {
        for (const id of lipSyncIds) {
          const base = params[id] ?? 0;
          params[id] = clamp(base + value * weight, 0, 1);
        }
      }
    }
    return state.finished;
  }
}

/** Natural randomized auto-blink with occasional double-blinks. */
export class Leaf2DAutoBlink {
  private countdown = 2.4;
  private phase = -1;

  reset() {
    this.countdown = 2.2;
    this.phase = -1;
  }

  /** Returns blink openness in 0..1. */
  step(dtSeconds: number): number {
    const dt = clamp(dtSeconds, 0, 0.1);
    if (this.phase < 0) {
      this.countdown -= dt;
      if (this.countdown <= 0) this.phase = 0;
      return 1;
    }
    this.phase += dt;
    const p = this.phase;
    // Fast close (65ms), brief hold (45ms), smooth reopen (135ms)
    if (p < 0.065) return 1 - cosineEase(p / 0.065);
    if (p < 0.11) return 0;
    if (p < 0.245) return cosineEase((p - 0.11) / 0.135);
    this.phase = -1;
    this.countdown = Math.random() < 0.18 ? 0.16 : 2.0 + Math.random() * 3.4;
    return 1;
  }
}
