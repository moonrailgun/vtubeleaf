import type { PhysicsGroup } from '../physics.ts';
import type { Leaf2DPhysicsSpec } from './types.ts';

export type Leaf2DPhysicsControls = {
  physicsStrength: number;
  physicsWind: number;
  physicsFps: 0 | 30 | 60;
  physicsGroups: Record<string, number>;
};

type SpringState = {
  spec: Leaf2DPhysicsSpec;
  x: number;
  v: number;
  /** Coupled 2nd-segment pendulum state for phase-lagged S-curve hair tip follow-through. */
  tipX: number;
  tipV: number;
};

type SimpleSpring = { x: number; v: number };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const TIP_PARAM_FOR_PRIMARY: Record<string, string> = {
  ParamHairFront: 'ParamHairFrontTip',
  ParamHairSide: 'ParamHairSideTip',
  ParamHairBack: 'ParamHairBackTip',
};

/**
 * Damped-spring secondary motion engine matching VTubeLeaf's physics strength, wind,
 * fixed-FPS simulation step, per-group weight sliders, 2-segment S-curve hair tip lag,
 * and jelly-eye blink/gaze bounce physics.
 */
export class Leaf2DPhysicsEngine {
  private springs: SpringState[];
  private eyeBounce: SimpleSpring = { x: 0, v: 0 };
  private eyeJiggleX: SimpleSpring = { x: 0, v: 0 };
  private eyeJiggleY: SimpleSpring = { x: 0, v: 0 };
  private eyeHighlightX: SimpleSpring = { x: 0, v: 0 };
  private eyeHighlightY: SimpleSpring = { x: 0, v: 0 };
  private accumulator = 0;
  private previousFps = 0;
  private time = 0;
  private prevHeadX = 0;
  private prevHeadY = 0;
  private prevHeadZ = 0;
  private prevBodyX = 0;
  private prevBodyZ = 0;
  private prevEyeOpen = 1;
  private prevGazeX = 0;
  private prevGazeY = 0;
  private initialized = false;
  readonly groups: PhysicsGroup[];

  constructor(specs: Leaf2DPhysicsSpec[]) {
    this.springs = specs.map((spec) => ({ spec, x: 0, v: 0, tipX: 0, tipV: 0 }));
    this.groups = specs.map((spec) => ({ id: spec.Id, name: spec.Name || spec.Id }));
  }

  reset() {
    for (const s of this.springs) {
      s.x = 0;
      s.v = 0;
      s.tipX = 0;
      s.tipV = 0;
    }
    this.eyeBounce = { x: 0, v: 0 };
    this.eyeJiggleX = { x: 0, v: 0 };
    this.eyeJiggleY = { x: 0, v: 0 };
    this.eyeHighlightX = { x: 0, v: 0 };
    this.eyeHighlightY = { x: 0, v: 0 };
    this.accumulator = 0;
    this.previousFps = 0;
    this.initialized = false;
  }

  /** Updates spring physics specs live (e.g. while tuning stiffness/damping in the Studio). */
  updateSpecs(specs: Leaf2DPhysicsSpec[]) {
    const prev = new Map(this.springs.map((s) => [s.spec.Id, s]));
    this.springs = specs.map((spec) => {
      const existing = prev.get(spec.Id);
      return {
        spec: structuredClone(spec),
        x: existing?.x ?? 0,
        v: existing?.v ?? 0,
        tipX: existing?.tipX ?? 0,
        tipV: existing?.tipV ?? 0,
      };
    });
  }

  /**
   * Advances physics by `dtSeconds` and writes computed secondary parameters into `params`.
   * Parameters already explicitly overridden/authored outside physics can be excluded via `locked`.
   */
  evaluate(
    params: Record<string, number>,
    dtSeconds: number,
    controls?: Leaf2DPhysicsControls,
    locked?: Set<string>,
  ) {
    if (!this.springs.length) return;
    const clampedDt = clamp(Number.isFinite(dtSeconds) ? dtSeconds : 0, 0, 0.1);
    const strength = clamp(controls?.physicsStrength ?? 1, 0, 2);
    const wind = clamp(controls?.physicsWind ?? 0, -2, 2);
    const fps =
      controls?.physicsFps === 30 || controls?.physicsFps === 60 ? controls.physicsFps : 0;

    if (!fps) {
      this.accumulator = 0;
      this.previousFps = 0;
      this.step(params, clampedDt, strength, wind, controls?.physicsGroups);
    } else {
      if (fps !== this.previousFps) this.accumulator = 0;
      this.previousFps = fps;
      const fixedStep = 1 / fps;
      const maxSteps = Math.max(4, Math.ceil(0.1 * fps));
      this.accumulator = Math.min(this.accumulator + clampedDt, fixedStep * maxSteps);
      const steps = Math.min(maxSteps, Math.floor((this.accumulator + 1e-9) / fixedStep));
      if (steps > 0) {
        if (!this.initialized || steps === 1) {
          for (let i = 0; i < steps; i++) {
            this.step(params, fixedStep, strength, wind, controls?.physicsGroups);
          }
        } else {
          // Interpolate tracked pose across batched fixed substeps so a single 66.7ms frame
          // produces the same continuous spring velocity & impulse as four 16.67ms frames!
          const startHeadX = this.prevHeadX;
          const startHeadY = this.prevHeadY;
          const startHeadZ = this.prevHeadZ;
          const startBodyX = this.prevBodyX;
          const startBodyZ = this.prevBodyZ;
          const startEyeOpen = this.prevEyeOpen;
          const startGazeX = this.prevGazeX;
          const startGazeY = this.prevGazeY;
          const endHeadX = params.ParamAngleX ?? 0;
          const endHeadY = params.ParamAngleY ?? 0;
          const endHeadZ = params.ParamAngleZ ?? 0;
          const endBodyX = params.ParamBodyAngleX ?? 0;
          const endBodyZ = params.ParamBodyAngleZ ?? 0;
          const endEyeOpen = ((params.ParamEyeLOpen ?? 1) + (params.ParamEyeROpen ?? 1)) * 0.5;
          const endGazeX = params.ParamEyeBallX ?? 0;
          const endGazeY = params.ParamEyeBallY ?? 0;
          const subParams: Record<string, number> = { ...params };
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            subParams.ParamAngleX = startHeadX + (endHeadX - startHeadX) * t;
            subParams.ParamAngleY = startHeadY + (endHeadY - startHeadY) * t;
            subParams.ParamAngleZ = startHeadZ + (endHeadZ - startHeadZ) * t;
            subParams.ParamBodyAngleX = startBodyX + (endBodyX - startBodyX) * t;
            subParams.ParamBodyAngleZ = startBodyZ + (endBodyZ - startBodyZ) * t;
            const eo = startEyeOpen + (endEyeOpen - startEyeOpen) * t;
            subParams.ParamEyeLOpen = eo;
            subParams.ParamEyeROpen = eo;
            subParams.ParamEyeBallX = startGazeX + (endGazeX - startGazeX) * t;
            subParams.ParamEyeBallY = startGazeY + (endGazeY - startGazeY) * t;
            this.step(subParams, fixedStep, strength, wind, controls?.physicsGroups);
          }
        }
      }
      this.accumulator -= steps * fixedStep;
    }

    for (const spring of this.springs) {
      const id = spring.spec.TargetParam;
      if (locked?.has(id)) continue;
      const groupStrength = clamp(controls?.physicsGroups?.[spring.spec.Id] ?? 1, 0, 2);
      const scale = strength * groupStrength;
      const min = spring.spec.Min ?? -1.5;
      const max = spring.spec.Max ?? 1.5;
      params[id] = clamp(spring.x * scale, min, max) || 0;
      const tipId = TIP_PARAM_FOR_PRIMARY[id];
      if (tipId && !locked?.has(tipId)) {
        params[tipId] = clamp(spring.tipX * scale, min * 1.2, max * 1.2) || 0;
      }
    }
    if (!locked?.has('ParamEyeBounce')) {
      params.ParamEyeBounce = clamp(this.eyeBounce.x * strength, -1, 1) || 0;
    }
    if (!locked?.has('ParamEyeJiggleX')) {
      params.ParamEyeJiggleX = clamp(this.eyeJiggleX.x * strength, -1, 1) || 0;
    }
    if (!locked?.has('ParamEyeJiggleY')) {
      params.ParamEyeJiggleY = clamp(this.eyeJiggleY.x * strength, -1, 1) || 0;
    }
    if (!locked?.has('ParamEyeHighlightX')) {
      params.ParamEyeHighlightX = clamp(this.eyeHighlightX.x * strength, -1, 1) || 0;
    }
    if (!locked?.has('ParamEyeHighlightY')) {
      params.ParamEyeHighlightY = clamp(this.eyeHighlightY.x * strength, -1, 1) || 0;
    }
  }

  private step(
    params: Record<string, number>,
    dt: number,
    strength: number,
    wind: number,
    groupWeights?: Record<string, number>,
  ) {
    const headX = params.ParamAngleX ?? 0;
    const headY = params.ParamAngleY ?? 0;
    const headZ = params.ParamAngleZ ?? 0;
    const bodyX = params.ParamBodyAngleX ?? 0;
    const bodyZ = params.ParamBodyAngleZ ?? 0;
    const eyeOpen = ((params.ParamEyeLOpen ?? 1) + (params.ParamEyeROpen ?? 1)) * 0.5;
    const gazeX = params.ParamEyeBallX ?? 0;
    const gazeY = params.ParamEyeBallY ?? 0;

    if (!this.initialized) {
      this.prevHeadX = headX;
      this.prevHeadY = headY;
      this.prevHeadZ = headZ;
      this.prevBodyX = bodyX;
      this.prevBodyZ = bodyZ;
      this.prevEyeOpen = eyeOpen;
      this.prevGazeX = gazeX;
      this.prevGazeY = gazeY;
      this.initialized = true;
      return;
    }
    if (dt <= 1e-6) {
      // Preserve the last timed pose so a zero-duration evaluation never consumes the next impulse.
      return;
    }

    this.time += dt;
    const invDt = 1 / Math.max(dt, 1e-3);
    const velHeadX = clamp((headX - this.prevHeadX) * invDt, -240, 240);
    const velHeadY = clamp((headY - this.prevHeadY) * invDt, -240, 240);
    const velHeadZ = clamp((headZ - this.prevHeadZ) * invDt, -240, 240);
    const velBodyX = clamp((bodyX - this.prevBodyX) * invDt, -160, 160);
    const velEyeOpen = clamp((eyeOpen - this.prevEyeOpen) * invDt, -18, 18);
    const velGazeX = clamp((gazeX - this.prevGazeX) * invDt, -18, 18);
    const velGazeY = clamp((gazeY - this.prevGazeY) * invDt, -18, 18);

    this.prevHeadX = headX;
    this.prevHeadY = headY;
    this.prevHeadZ = headZ;
    this.prevBodyX = bodyX;
    this.prevBodyZ = bodyZ;
    this.prevEyeOpen = eyeOpen;
    this.prevGazeX = gazeX;
    this.prevGazeY = gazeY;

    const totalRoll = headZ + bodyZ;
    // Gentle organic micro-breeze so hair stays alive even when user is still.
    const ambientBreeze =
      Math.sin(this.time * 1.35) * 0.055 + Math.sin(this.time * 2.7 + 1.1) * 0.025;
    const windSignal =
      wind !== 0
        ? wind * (0.75 + 0.25 * Math.sin(this.time * 3.1 + 0.4)) + ambientBreeze
        : ambientBreeze;

    // Jelly-eye elastic bounce spring (triggered on blink open, fast gaze darts, and head jerks!).
    const stepSimple = (sp: SimpleSpring, impulse: number, k: number, damp: number) => {
      if (strength <= 0) {
        sp.x *= Math.max(0, 1 - dt * 12);
        sp.v *= Math.max(0, 1 - dt * 12);
        return;
      }
      const subDt = dt * 0.5;
      for (let sub = 0; sub < 2; sub++) {
        const a = -k * sp.x - damp * sp.v + impulse;
        sp.v += a * subDt;
        sp.x += sp.v * subDt;
      }
      sp.x = clamp(sp.x, -1.2, 1.2);
      sp.v = clamp(sp.v, -28, 28);
    };
    stepSimple(this.eyeBounce, velEyeOpen * 4.2 - velHeadY * 0.08, 160, 10.2);
    stepSimple(this.eyeJiggleX, velGazeX * 4.2 + velHeadX * 0.11, 175, 11.5);
    stepSimple(this.eyeJiggleY, velGazeY * 4.2 + velHeadY * 0.1, 175, 11.5);
    // Low-damping glossy eye highlight shimmer lags slightly behind the iris for liquid jelly eyes!
    stepSimple(this.eyeHighlightX, velGazeX * 5.6 + velHeadX * 0.16, 108, 5.8);
    stepSimple(this.eyeHighlightY, velGazeY * 5.6 + velEyeOpen * 3.8 + velHeadY * 0.14, 108, 5.8);

    for (const spring of this.springs) {
      const s = spring.spec;
      const groupWeight = clamp(groupWeights?.[s.Id] ?? 1, 0, 2);
      if (strength <= 0 || groupWeight <= 0) {
        spring.x *= Math.max(0, 1 - dt * 10);
        spring.v *= Math.max(0, 1 - dt * 10);
        spring.tipX *= Math.max(0, 1 - dt * 10);
        spring.tipV *= Math.max(0, 1 - dt * 10);
        continue;
      }

      const target = totalRoll * (s.GravityGain ?? 0) + windSignal * (s.WindGain ?? 0);
      const force =
        velHeadX * (s.HeadXVelGain ?? 0) +
        velHeadY * (s.HeadYVelGain ?? 0) +
        velHeadZ * (s.HeadZVelGain ?? 0) +
        velBodyX * (s.BodyXVelGain ?? 0);

      // Semi-implicit Euler sub-stepped twice for crisp stability at high stiffness.
      const subDt = dt * 0.5;
      const tipK = Math.max(12, s.Stiffness * 0.44);
      const tipDamp = Math.max(1.8, s.Damping * 0.68);
      for (let sub = 0; sub < 2; sub++) {
        const accel =
          s.Stiffness * (target - spring.x) - s.Damping * spring.v + force * s.Stiffness * 0.14;
        spring.v += accel * subDt;
        spring.x += spring.v * subDt;

        // Coupled 2nd-segment tip spring chases root displacement with natural inertia & phase lag!
        const tipAccel =
          tipK * (spring.x - spring.tipX) - tipDamp * spring.tipV - spring.v * tipK * 0.045;
        spring.tipV += tipAccel * subDt;
        spring.tipX += spring.tipV * subDt;
      }
      const bound = Math.max(Math.abs(s.Min ?? -1.5), Math.abs(s.Max ?? 1.5)) * 1.4;
      spring.x = clamp(spring.x, -bound, bound);
      spring.v = clamp(spring.v, -bound * 25, bound * 25);
      spring.tipX = clamp(spring.tipX, -bound * 1.25, bound * 1.25);
      spring.tipV = clamp(spring.tipV, -bound * 30, bound * 30);
    }
  }
}
