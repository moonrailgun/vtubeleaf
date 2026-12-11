import type { Parameter } from '../state.ts';

export type Vec2 = [number, number];
export type Rect4 = [number, number, number, number];

export type Leaf2DBone = 'root' | 'body' | 'head';

export type Leaf2DLayerRole =
  | 'backHair'
  | 'hairTailL'
  | 'hairTailR'
  | 'tail'
  | 'wingL'
  | 'wingR'
  | 'legs'
  | 'neck'
  | 'body'
  | 'earL'
  | 'earR'
  | 'head'
  | 'nose'
  | 'eyeL'
  | 'eyeR'
  | 'irisL'
  | 'irisR'
  | 'eyeHighlightL'
  | 'eyeHighlightR'
  | 'eyelidLowerL'
  | 'eyelidLowerR'
  | 'eyelidL'
  | 'eyelidR'
  | 'eyeClosedL'
  | 'eyeClosedR'
  | 'browL'
  | 'browR'
  | 'mouth'
  | 'mouthCavity'
  | 'mouthTongue'
  | 'mouthTeeth'
  | 'mouthOpen'
  | 'blush'
  | 'bangs'
  | 'hairSideL'
  | 'hairSideR'
  | 'hair'
  | 'accessory'
  | 'custom';

export type Leaf2DSwaySpec = {
  /** Pivot point in part-image coordinates. */
  Pivot: Vec2;
  /** Characteristic length in part-image pixels from pivot to tip. */
  Length: number;
  /** Maximum angular amplitude in radians (for rotate) or pixels (for shift). */
  Amplitude: number;
  /** Distance falloff exponent from root to tip (default 1.3). */
  Power?: number;
  /** Deformation mode (default 'rotate'). */
  Axis?: 'rotate' | 'shiftX' | 'shiftY';
  /** Optional smoothstep X mask [start, end] in part-image coordinates. */
  RegionX?: Vec2;
  /** Optional smoothstep Y mask [start, end] in part-image coordinates. */
  RegionY?: Vec2;
  /** Parameter ID driving this sway (defaults to physics group target or ParamHairBack). */
  Param?: string;
};

export type Leaf2DLayerSpec = {
  Id: string;
  Name: string;
  File: string;
  Crop?: Rect4;
  Erase?: Rect4[];
  Scale: number;
  Rotation: number;
  Anchor: Vec2;
  Position: Vec2;
  Step?: number;
  Bone: Leaf2DBone;
  Role: Leaf2DLayerRole;
  Opacity?: number;
  /** 3D spherical parallax multiplier during head/body turn. Negative moves opposite (back hair). */
  Depth?: number;
  Visible?: boolean;
  /** Physics parameter or group ID controlling secondary motion on this layer. */
  PhysicsParam?: string;
  Sway?: Leaf2DSwaySpec[];
};

export type Leaf2DSphereSpec = {
  Center: Vec2;
  Radius: Vec2;
};

export type Leaf2DEllipseSpec = {
  Center: Vec2;
  Radius: Vec2;
  Rotation?: number;
  /** Normalized vertical line (-1..1) the eye/mouth squashes toward when closing. */
  Lid?: number;
  /** Outer smoothstep falloff radius multiplier (default 1.75 for eyes, 1.35 for mouth). */
  Falloff?: number;
};

export type Leaf2DBrowSpec = {
  Center: Vec2;
  Radius: Vec2;
};

export type Leaf2DCheekSpec = {
  Center: Vec2;
  Radius: Vec2;
  Color?: string;
};

export type Leaf2DMouthSpec = Leaf2DEllipseSpec & {
  /**
   * 'procedural': base illustration has a closed/gentle mouth; opening stretches chin slightly and
   * draws a clean anime mouth cavity overlay with tongue & upper teeth highlight.
   * 'squash': base illustration has an open mouth that squashes closed (kumi0708 style).
   * 'layer': dedicated mouthOpen layer handles opening.
   */
  Mode?: 'procedural' | 'squash' | 'layer';
  InteriorColor?: string;
  TongueColor?: string;
  LipColor?: string;
};

export type Leaf2DPointRef = {
  Layer: string;
  Point: Vec2;
};

export type Leaf2DRigSpec = {
  Waist: Leaf2DPointRef;
  Neck: Leaf2DPointRef;
  Head: {
    Layer: string;
    Sphere: Leaf2DSphereSpec;
    NeckFade: Vec2;
    EyeL: Leaf2DEllipseSpec;
    EyeR: Leaf2DEllipseSpec;
    BrowL?: Leaf2DBrowSpec;
    BrowR?: Leaf2DBrowSpec;
    Mouth: Leaf2DMouthSpec;
    CheekL?: Leaf2DCheekSpec;
    CheekR?: Leaf2DCheekSpec;
  };
  Body?: {
    Layer?: string;
    Sphere?: Leaf2DSphereSpec;
    BreathY?: Vec2;
    ArmL?: { Pivot: Vec2; Center: Vec2; Radius: Vec2 };
    ArmR?: { Pivot: Vec2; Center: Vec2; Radius: Vec2 };
  };
  Hair?: {
    Sphere?: Leaf2DSphereSpec;
    Depth?: number;
    Bangs?: { Pivot: Vec2; RegionX: Vec2; RegionY: Vec2; Amplitude?: number };
    SideL?: Leaf2DSwaySpec;
    SideR?: Leaf2DSwaySpec;
    TailL?: Leaf2DSwaySpec;
    TailR?: Leaf2DSwaySpec;
  };
};

export type Leaf2DPhysicsSpec = {
  Id: string;
  Name: string;
  TargetParam: string;
  Stiffness: number;
  Damping: number;
  /** Coupling from total roll (angleZ + bodyZ) in degrees. */
  GravityGain?: number;
  /** Impulse from head yaw angular velocity (deg/s). */
  HeadXVelGain?: number;
  /** Impulse from head pitch angular velocity (deg/s). */
  HeadYVelGain?: number;
  /** Impulse from head roll angular velocity (deg/s). */
  HeadZVelGain?: number;
  /** Impulse from body yaw angular velocity (deg/s). */
  BodyXVelGain?: number;
  /** Sensitivity to VTubeLeaf physicsWind (-2..2) and subtle ambient breeze. */
  WindGain?: number;
  Min?: number;
  Max?: number;
};

export type Leaf2DParameterSpec = {
  Id: string;
  Name?: string;
  Group?: string;
  Min: number;
  Max: number;
  Default: number;
};

export type Leaf2DExpressionRef = {
  Name: string;
  File: string;
};

export type Leaf2DMotionRef = {
  File: string;
  FadeInTime?: number;
  FadeOutTime?: number;
  Sound?: string;
};

export type Leaf2DDocument = {
  Version: 1;
  Name: string;
  Author?: string;
  Generator?: string;
  Canvas: { Width: number; Height: number };
  HeadBox?: { X: number; Y: number; Width: number; Height: number };
  Reference?: { File: string; Width: number; Height: number };
  /** Automated pixel-level neutral reconstruction fidelity score (0..100) from AI decomposition QA. */
  FidelityScore?: number;
  Layers: Leaf2DLayerSpec[];
  Rig: Leaf2DRigSpec;
  Physics?: Leaf2DPhysicsSpec[];
  Parameters?: Leaf2DParameterSpec[];
  FileReferences?: {
    Icon?: string;
    DisplayInfo?: string;
    Expressions?: Leaf2DExpressionRef[];
    Motions?: Record<string, Leaf2DMotionRef[]>;
  };
};

export const LEAF2D_ENTRY_SUFFIX = '.leaf2d.json';

export function isLeaf2DEntry(entry: string): boolean {
  return entry.toLowerCase().endsWith(LEAF2D_ENTRY_SUFFIX);
}

/** Standard Cubism-compatible parameter set so VTubeLeaf tracking, lip-sync, and hotkeys bind automatically. */
export const DEFAULT_LEAF2D_PARAMETERS: Leaf2DParameterSpec[] = [
  { Id: 'ParamAngleX', Name: 'Angle X', Group: 'Head', Min: -30, Max: 30, Default: 0 },
  { Id: 'ParamAngleY', Name: 'Angle Y', Group: 'Head', Min: -30, Max: 30, Default: 0 },
  { Id: 'ParamAngleZ', Name: 'Angle Z', Group: 'Head', Min: -30, Max: 30, Default: 0 },
  { Id: 'ParamEyeLOpen', Name: 'Eye L Open', Group: 'Eyes', Min: 0, Max: 1.2, Default: 1 },
  { Id: 'ParamEyeROpen', Name: 'Eye R Open', Group: 'Eyes', Min: 0, Max: 1.2, Default: 1 },
  { Id: 'ParamEyeLSmile', Name: 'Eye L Smile', Group: 'Eyes', Min: 0, Max: 1, Default: 0 },
  { Id: 'ParamEyeRSmile', Name: 'Eye R Smile', Group: 'Eyes', Min: 0, Max: 1, Default: 0 },
  { Id: 'ParamEyeBallX', Name: 'Eye Ball X', Group: 'Eyes', Min: -1, Max: 1, Default: 0 },
  { Id: 'ParamEyeBallY', Name: 'Eye Ball Y', Group: 'Eyes', Min: -1, Max: 1, Default: 0 },
  { Id: 'ParamBrowLY', Name: 'Brow L Y', Group: 'Brows', Min: -1, Max: 1, Default: 0 },
  { Id: 'ParamBrowRY', Name: 'Brow R Y', Group: 'Brows', Min: -1, Max: 1, Default: 0 },
  { Id: 'ParamMouthOpenY', Name: 'Mouth Open', Group: 'Mouth', Min: 0, Max: 1, Default: 0 },
  { Id: 'ParamMouthForm', Name: 'Mouth Form', Group: 'Mouth', Min: -1, Max: 1, Default: 0 },
  { Id: 'ParamMouthX', Name: 'Mouth X', Group: 'Mouth', Min: -1, Max: 1, Default: 0 },
  { Id: 'ParamCheek', Name: 'Cheek Blush', Group: 'Face', Min: 0, Max: 1, Default: 0 },
  { Id: 'ParamBodyAngleX', Name: 'Body X', Group: 'Body', Min: -10, Max: 10, Default: 0 },
  { Id: 'ParamBodyAngleY', Name: 'Body Y', Group: 'Body', Min: -10, Max: 10, Default: 0 },
  { Id: 'ParamBodyAngleZ', Name: 'Body Z', Group: 'Body', Min: -10, Max: 10, Default: 0 },
  { Id: 'ParamBreath', Name: 'Breath', Group: 'Body', Min: 0, Max: 1, Default: 0 },
  { Id: 'ParamArmLA', Name: 'Arm L', Group: 'Body', Min: -1, Max: 1, Default: 0 },
  { Id: 'ParamArmRA', Name: 'Arm R', Group: 'Body', Min: -1, Max: 1, Default: 0 },
  {
    Id: 'ParamHairFront',
    Name: 'Hair Front Sway',
    Group: 'Physics',
    Min: -1.5,
    Max: 1.5,
    Default: 0,
  },
  {
    Id: 'ParamHairSide',
    Name: 'Hair Side Sway',
    Group: 'Physics',
    Min: -1.5,
    Max: 1.5,
    Default: 0,
  },
  {
    Id: 'ParamHairBack',
    Name: 'Hair Back Sway',
    Group: 'Physics',
    Min: -1.5,
    Max: 1.5,
    Default: 0,
  },
  { Id: 'ParamBustY', Name: 'Chest / Ribbon Sway', Group: 'Physics', Min: -1, Max: 1, Default: 0 },
];

export const DEFAULT_LEAF2D_PHYSICS: Leaf2DPhysicsSpec[] = [
  {
    Id: 'PhysicsHairFront',
    Name: 'Hair Front',
    TargetParam: 'ParamHairFront',
    Stiffness: 72,
    Damping: 7.4,
    GravityGain: -0.015,
    HeadXVelGain: -0.012,
    HeadZVelGain: -0.01,
    WindGain: 0.34,
    Min: -1.2,
    Max: 1.2,
  },
  {
    Id: 'PhysicsHairSide',
    Name: 'Hair Side',
    TargetParam: 'ParamHairSide',
    Stiffness: 50,
    Damping: 5.4,
    GravityGain: -0.022,
    HeadXVelGain: -0.016,
    HeadZVelGain: -0.014,
    WindGain: 0.48,
    Min: -1.2,
    Max: 1.2,
  },
  {
    Id: 'PhysicsHairBack',
    Name: 'Hair Back',
    TargetParam: 'ParamHairBack',
    Stiffness: 36,
    Damping: 4.0,
    GravityGain: -0.03,
    HeadXVelGain: 0.018,
    HeadZVelGain: -0.016,
    BodyXVelGain: 0.02,
    WindGain: 0.65,
    Min: -1.25,
    Max: 1.25,
  },
  {
    Id: 'PhysicsCloth',
    Name: 'Clothing & Ribbon',
    TargetParam: 'ParamBustY',
    Stiffness: 62,
    Damping: 6.4,
    HeadYVelGain: -0.008,
    BodyXVelGain: -0.014,
    WindGain: 0.22,
    Min: -0.85,
    Max: 0.85,
  },
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isFiniteNum = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const isVec2 = (value: unknown): value is Vec2 =>
  Array.isArray(value) && value.length === 2 && isFiniteNum(value[0]) && isFiniteNum(value[1]);

export function leaf2DParametersFromDocument(doc: Leaf2DDocument): Parameter[] {
  const specs = doc.Parameters?.length ? doc.Parameters : DEFAULT_LEAF2D_PARAMETERS;
  const seen = new Set<string>();
  const out: Parameter[] = [];
  for (const spec of specs) {
    if (!spec.Id || seen.has(spec.Id)) continue;
    seen.add(spec.Id);
    out.push({
      id: spec.Id,
      min: spec.Min,
      max: spec.Max,
      default: spec.Default,
      ...(spec.Name ? { name: spec.Name } : {}),
      ...(spec.Group ? { group: spec.Group } : {}),
    });
  }
  return out;
}

export function parseLeaf2DDocument(raw: unknown): Leaf2DDocument {
  if (!isObject(raw)) throw new Error('Invalid Leaf2D model document');
  if (raw.Version !== 1) throw new Error('Unsupported Leaf2D model version');
  if (typeof raw.Name !== 'string' || !raw.Name.trim())
    throw new Error('Leaf2D model is missing Name');
  if (!isObject(raw.Canvas) || !isFiniteNum(raw.Canvas.Width) || !isFiniteNum(raw.Canvas.Height))
    throw new Error('Leaf2D model is missing valid Canvas dimensions');
  if (raw.Canvas.Width <= 0 || raw.Canvas.Height <= 0)
    throw new Error('Leaf2D Canvas dimensions must be positive');
  if (!Array.isArray(raw.Layers) || raw.Layers.length === 0)
    throw new Error('Leaf2D model has no layers');

  const validateSway = (sway: unknown, label: string) => {
    if (
      !isObject(sway) ||
      !isVec2(sway.Pivot) ||
      !isFiniteNum(sway.Length) ||
      sway.Length <= 0 ||
      !isFiniteNum(sway.Amplitude)
    ) {
      throw new Error(`Invalid sway specification in ${label}`);
    }
    if (sway.Power !== undefined && (!isFiniteNum(sway.Power) || sway.Power < 0)) {
      throw new Error(`Invalid negative or non-finite sway Power in ${label}`);
    }
  };

  const validateRegion = (region: unknown, label: string) => {
    if (
      !isObject(region) ||
      !isVec2(region.Center) ||
      !isVec2(region.Radius) ||
      region.Radius[0] <= 0 ||
      region.Radius[1] <= 0
    ) {
      throw new Error(`Invalid rig landmark ${label} in Leaf2D model`);
    }
  };

  const isRect4 = (val: unknown): val is [number, number, number, number] =>
    Array.isArray(val) &&
    val.length === 4 &&
    val.every(isFiniteNum) &&
    val[2] > val[0] &&
    val[3] > val[1];

  const layerIds = new Set<string>();
  for (const layer of raw.Layers) {
    if (
      !isObject(layer) ||
      typeof layer.Id !== 'string' ||
      !layer.Id ||
      typeof layer.File !== 'string' ||
      !layer.File ||
      !isFiniteNum(layer.Scale) ||
      !isFiniteNum(layer.Rotation) ||
      !isVec2(layer.Anchor) ||
      !isVec2(layer.Position)
    ) {
      throw new Error('Invalid layer definition in Leaf2D model');
    }
    if (layer.Depth !== undefined && !isFiniteNum(layer.Depth)) {
      throw new Error(`Invalid Depth on Leaf2D layer ${layer.Id}`);
    }
    if (layer.Opacity !== undefined && !isFiniteNum(layer.Opacity)) {
      throw new Error(`Invalid Opacity on Leaf2D layer ${layer.Id}`);
    }
    if (layer.Step !== undefined && (!isFiniteNum(layer.Step) || layer.Step <= 0)) {
      throw new Error(`Invalid Step on Leaf2D layer ${layer.Id}`);
    }
    if (layer.Crop !== undefined && !isRect4(layer.Crop)) {
      throw new Error(`Invalid Crop rectangle on Leaf2D layer ${layer.Id}`);
    }
    if (layer.Erase !== undefined) {
      if (!Array.isArray(layer.Erase) || !layer.Erase.every(isRect4)) {
        throw new Error(`Invalid Erase rectangles on Leaf2D layer ${layer.Id}`);
      }
    }
    if (layer.Sway !== undefined) {
      if (!Array.isArray(layer.Sway)) {
        throw new Error(`Invalid Sway array on Leaf2D layer ${layer.Id}`);
      }
      for (const s of layer.Sway) validateSway(s, `layer ${layer.Id}`);
    }
    if (layerIds.has(layer.Id)) throw new Error(`Duplicate Leaf2D layer id: ${layer.Id}`);
    layerIds.add(layer.Id);
  }

  if (
    !isObject(raw.Rig) ||
    !isObject(raw.Rig.Waist) ||
    !isVec2(raw.Rig.Waist.Point) ||
    !isObject(raw.Rig.Neck) ||
    !isVec2(raw.Rig.Neck.Point) ||
    !isObject(raw.Rig.Head) ||
    typeof raw.Rig.Head.Layer !== 'string' ||
    !layerIds.has(raw.Rig.Head.Layer)
  ) {
    throw new Error('Invalid rig definition in Leaf2D model');
  }
  validateRegion(raw.Rig.Head.Sphere, 'Rig.Head.Sphere');
  validateRegion(raw.Rig.Head.EyeL, 'Rig.Head.EyeL');
  validateRegion(raw.Rig.Head.EyeR, 'Rig.Head.EyeR');
  validateRegion(raw.Rig.Head.Mouth, 'Rig.Head.Mouth');
  if (!isVec2(raw.Rig.Head.NeckFade)) {
    throw new Error('Invalid Rig.Head.NeckFade in Leaf2D model');
  }
  if (raw.Rig.Head.BrowL !== undefined) validateRegion(raw.Rig.Head.BrowL, 'Rig.Head.BrowL');
  if (raw.Rig.Head.BrowR !== undefined) validateRegion(raw.Rig.Head.BrowR, 'Rig.Head.BrowR');
  if (raw.Rig.Head.CheekL !== undefined) validateRegion(raw.Rig.Head.CheekL, 'Rig.Head.CheekL');
  if (raw.Rig.Head.CheekR !== undefined) validateRegion(raw.Rig.Head.CheekR, 'Rig.Head.CheekR');
  if (raw.Rig.Hair !== undefined) {
    if (!isObject(raw.Rig.Hair)) {
      throw new Error('Invalid Rig.Hair in Leaf2D model');
    }
    if (raw.Rig.Hair.Sphere !== undefined) {
      validateRegion(raw.Rig.Hair.Sphere, 'Rig.Hair.Sphere');
    }
    for (const key of ['SideL', 'SideR', 'TailL', 'TailR'] as const) {
      if (raw.Rig.Hair[key] !== undefined) validateSway(raw.Rig.Hair[key], `Rig.Hair.${key}`);
    }
  }

  return raw as unknown as Leaf2DDocument;
}
