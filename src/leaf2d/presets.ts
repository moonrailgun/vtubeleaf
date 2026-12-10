import type { CubismExpressionJson, CubismMotionJson, MotionCurve } from './animation.ts';
import type { Leaf2DExpressionRef, Leaf2DMotionRef } from './types.ts';

function motionFromCurves(
  duration: number,
  loop: boolean,
  curves: { id: string; target?: string; points: [number, number][] }[],
): CubismMotionJson {
  const built: MotionCurve[] = [];
  let totalSegments = 0;
  let totalPoints = 0;

  for (const curve of curves) {
    if (curve.points.length < 2) continue;
    const segments: number[] = [curve.points[0][0], curve.points[0][1]];
    totalPoints += 1;
    for (let i = 1; i < curve.points.length; i++) {
      const [t0, v0] = curve.points[i - 1];
      const [t1, v1] = curve.points[i];
      const dt = t1 - t0;
      // Smooth cubic ease-in-out Bezier segment between keyframes.
      segments.push(1, t0 + dt * 0.36, v0, t0 + dt * 0.64, v1, t1, v1);
      totalSegments += 1;
      totalPoints += 3;
    }
    built.push({
      Target: curve.target ?? 'Parameter',
      Id: curve.id,
      FadeInTime: 0.25,
      FadeOutTime: 0.25,
      Segments: segments,
    });
  }

  return {
    Version: 3,
    Meta: {
      Duration: duration,
      Fps: 30,
      Loop: loop,
      AreBeziersRestricted: true,
      CurveCount: built.length,
      TotalSegmentCount: totalSegments,
      TotalPointCount: totalPoints,
      UserDataCount: 0,
      TotalUserDataSize: 0,
    } as CubismMotionJson['Meta'],
    Curves: built,
    UserData: [],
  } as CubismMotionJson;
}

export type GeneratedActionBundle = {
  expressions: { ref: Leaf2DExpressionRef; data: CubismExpressionJson }[];
  motions: { group: string; ref: Leaf2DMotionRef; data: CubismMotionJson }[];
  displayInfo: Record<string, unknown>;
};

/**
 * Generates a rich, expressive, standard-compliant set of 6 expressions, 5 motions,
 * and a Cubism DisplayInfo (.cdi3.json) document for any Leaf2D model.
 */
export function buildDefaultActionBundle(): GeneratedActionBundle {
  const expressions: { ref: Leaf2DExpressionRef; data: CubismExpressionJson }[] = [
    {
      ref: { Name: 'Smile', File: 'expressions/Smile.exp3.json' },
      data: {
        Type: 'Live2D Expression',
        FadeInTime: 0.25,
        FadeOutTime: 0.3,
        Parameters: [
          { Id: 'ParamEyeLSmile', Value: 0.9, Blend: 'Overwrite' },
          { Id: 'ParamEyeRSmile', Value: 0.9, Blend: 'Overwrite' },
          { Id: 'ParamEyeLOpen', Value: 0.72, Blend: 'Overwrite' },
          { Id: 'ParamEyeROpen', Value: 0.72, Blend: 'Overwrite' },
          { Id: 'ParamMouthForm', Value: 0.85, Blend: 'Overwrite' },
          { Id: 'ParamMouthOpenY', Value: 0.38, Blend: 'Overwrite' },
          { Id: 'ParamCheek', Value: 0.35, Blend: 'Overwrite' },
          { Id: 'ParamBrowLY', Value: 0.35, Blend: 'Overwrite' },
          { Id: 'ParamBrowRY', Value: 0.35, Blend: 'Overwrite' },
        ],
      },
    },
    {
      ref: { Name: 'Blush', File: 'expressions/Blush.exp3.json' },
      data: {
        Type: 'Live2D Expression',
        FadeInTime: 0.35,
        FadeOutTime: 0.4,
        Parameters: [
          { Id: 'ParamCheek', Value: 1.0, Blend: 'Overwrite' },
          { Id: 'ParamEyeLOpen', Value: 0.82, Blend: 'Overwrite' },
          { Id: 'ParamEyeROpen', Value: 0.82, Blend: 'Overwrite' },
          { Id: 'ParamEyeLSmile', Value: 0.35, Blend: 'Overwrite' },
          { Id: 'ParamEyeRSmile', Value: 0.35, Blend: 'Overwrite' },
          { Id: 'ParamBrowLY', Value: -0.25, Blend: 'Overwrite' },
          { Id: 'ParamBrowRY', Value: -0.25, Blend: 'Overwrite' },
          { Id: 'ParamMouthForm', Value: 0.25, Blend: 'Overwrite' },
        ],
      },
    },
    {
      ref: { Name: 'Wink', File: 'expressions/Wink.exp3.json' },
      data: {
        Type: 'Live2D Expression',
        FadeInTime: 0.18,
        FadeOutTime: 0.22,
        Parameters: [
          { Id: 'ParamEyeLOpen', Value: 0.0, Blend: 'Overwrite' },
          { Id: 'ParamEyeLSmile', Value: 0.85, Blend: 'Overwrite' },
          { Id: 'ParamEyeROpen', Value: 1.05, Blend: 'Overwrite' },
          { Id: 'ParamMouthForm', Value: 0.7, Blend: 'Overwrite' },
          { Id: 'ParamMouthOpenY', Value: 0.22, Blend: 'Overwrite' },
          { Id: 'ParamCheek', Value: 0.45, Blend: 'Overwrite' },
          { Id: 'ParamBrowLY', Value: -0.15, Blend: 'Overwrite' },
          { Id: 'ParamBrowRY', Value: 0.35, Blend: 'Overwrite' },
        ],
      },
    },
    {
      ref: { Name: 'Surprised', File: 'expressions/Surprised.exp3.json' },
      data: {
        Type: 'Live2D Expression',
        FadeInTime: 0.15,
        FadeOutTime: 0.25,
        Parameters: [
          { Id: 'ParamEyeLOpen', Value: 1.2, Blend: 'Overwrite' },
          { Id: 'ParamEyeROpen', Value: 1.2, Blend: 'Overwrite' },
          { Id: 'ParamBrowLY', Value: 0.9, Blend: 'Overwrite' },
          { Id: 'ParamBrowRY', Value: 0.9, Blend: 'Overwrite' },
          { Id: 'ParamMouthOpenY', Value: 0.78, Blend: 'Overwrite' },
          { Id: 'ParamMouthForm', Value: -0.45, Blend: 'Overwrite' },
        ],
      },
    },
    {
      ref: { Name: 'Pout', File: 'expressions/Pout.exp3.json' },
      data: {
        Type: 'Live2D Expression',
        FadeInTime: 0.25,
        FadeOutTime: 0.3,
        Parameters: [
          { Id: 'ParamEyeLOpen', Value: 0.72, Blend: 'Overwrite' },
          { Id: 'ParamEyeROpen', Value: 0.72, Blend: 'Overwrite' },
          { Id: 'ParamBrowLY', Value: -0.75, Blend: 'Overwrite' },
          { Id: 'ParamBrowRY', Value: -0.75, Blend: 'Overwrite' },
          { Id: 'ParamMouthForm', Value: -0.8, Blend: 'Overwrite' },
          { Id: 'ParamMouthOpenY', Value: 0.0, Blend: 'Overwrite' },
          { Id: 'ParamCheek', Value: 0.5, Blend: 'Overwrite' },
        ],
      },
    },
    {
      ref: { Name: 'Sleepy', File: 'expressions/Sleepy.exp3.json' },
      data: {
        Type: 'Live2D Expression',
        FadeInTime: 0.45,
        FadeOutTime: 0.45,
        Parameters: [
          { Id: 'ParamEyeLOpen', Value: 0.0, Blend: 'Overwrite' },
          { Id: 'ParamEyeROpen', Value: 0.0, Blend: 'Overwrite' },
          { Id: 'ParamBrowLY', Value: -0.35, Blend: 'Overwrite' },
          { Id: 'ParamBrowRY', Value: -0.35, Blend: 'Overwrite' },
          { Id: 'ParamMouthForm', Value: 0.15, Blend: 'Overwrite' },
          { Id: 'ParamMouthOpenY', Value: 0.08, Blend: 'Overwrite' },
        ],
      },
    },
  ];

  const motions: { group: string; ref: Leaf2DMotionRef; data: CubismMotionJson }[] = [
    {
      group: 'Idle',
      ref: { File: 'motions/Idle.motion3.json', FadeInTime: 0.4, FadeOutTime: 0.4 },
      data: motionFromCurves(6.0, true, [
        {
          id: 'ParamAngleX',
          points: [
            [0, 0],
            [1.5, 4.5],
            [3.0, 0.5],
            [4.5, -4.5],
            [6.0, 0],
          ],
        },
        {
          id: 'ParamAngleY',
          points: [
            [0, 0],
            [1.8, 2.2],
            [3.6, -1.5],
            [6.0, 0],
          ],
        },
        {
          id: 'ParamAngleZ',
          points: [
            [0, 0],
            [1.6, -2.5],
            [4.4, 2.5],
            [6.0, 0],
          ],
        },
        {
          id: 'ParamBodyAngleX',
          points: [
            [0, 0],
            [1.6, 1.8],
            [4.5, -1.8],
            [6.0, 0],
          ],
        },
        {
          id: 'ParamBodyAngleZ',
          points: [
            [0, 0],
            [1.8, -1.2],
            [4.4, 1.2],
            [6.0, 0],
          ],
        },
        {
          id: 'ParamBreath',
          points: [
            [0, 0.1],
            [1.5, 0.95],
            [3.0, 0.1],
            [4.5, 0.95],
            [6.0, 0.1],
          ],
        },
      ]),
    },
    {
      group: 'Nod',
      ref: { File: 'motions/Nod.motion3.json', FadeInTime: 0.15, FadeOutTime: 0.25 },
      data: motionFromCurves(1.4, false, [
        {
          id: 'ParamAngleY',
          points: [
            [0, 0],
            [0.28, -10.5],
            [0.62, 2.5],
            [0.95, -6.5],
            [1.4, 0],
          ],
        },
        {
          id: 'ParamEyeLOpen',
          points: [
            [0, 1],
            [0.24, 0.15],
            [0.52, 1],
            [1.4, 1],
          ],
        },
        {
          id: 'ParamEyeROpen',
          points: [
            [0, 1],
            [0.24, 0.15],
            [0.52, 1],
            [1.4, 1],
          ],
        },
        {
          id: 'ParamMouthForm',
          points: [
            [0, 0],
            [0.35, 0.55],
            [1.0, 0.45],
            [1.4, 0],
          ],
        },
      ]),
    },
    {
      group: 'Tilt',
      ref: { File: 'motions/Tilt.motion3.json', FadeInTime: 0.2, FadeOutTime: 0.3 },
      data: motionFromCurves(2.2, false, [
        {
          id: 'ParamAngleZ',
          points: [
            [0, 0],
            [0.48, 11],
            [1.45, 9.5],
            [2.2, 0],
          ],
        },
        {
          id: 'ParamAngleX',
          points: [
            [0, 0],
            [0.5, 4.5],
            [1.45, 3.8],
            [2.2, 0],
          ],
        },
        {
          id: 'ParamBodyAngleZ',
          points: [
            [0, 0],
            [0.55, 3],
            [1.45, 2.6],
            [2.2, 0],
          ],
        },
        {
          id: 'ParamBrowLY',
          points: [
            [0, 0],
            [0.45, 0.45],
            [1.45, 0.35],
            [2.2, 0],
          ],
        },
        {
          id: 'ParamBrowRY',
          points: [
            [0, 0],
            [0.45, 0.45],
            [1.45, 0.35],
            [2.2, 0],
          ],
        },
        {
          id: 'ParamMouthOpenY',
          points: [
            [0, 0],
            [0.45, 0.18],
            [1.4, 0.15],
            [2.2, 0],
          ],
        },
      ]),
    },
    {
      group: 'Hop',
      ref: { File: 'motions/Hop.motion3.json', FadeInTime: 0.1, FadeOutTime: 0.25 },
      data: motionFromCurves(1.6, false, [
        {
          id: 'ParamBodyAngleY',
          points: [
            [0, 0],
            [0.16, -3.5],
            [0.4, 6],
            [0.68, -1.5],
            [0.92, 3.5],
            [1.25, 0],
            [1.6, 0],
          ],
        },
        {
          id: 'ParamAngleY',
          points: [
            [0, 0],
            [0.18, -4.5],
            [0.42, 7.5],
            [0.72, -2],
            [0.96, 4.5],
            [1.6, 0],
          ],
        },
        {
          id: 'ParamEyeLSmile',
          points: [
            [0, 0],
            [0.25, 0.9],
            [1.15, 0.85],
            [1.6, 0],
          ],
        },
        {
          id: 'ParamEyeRSmile',
          points: [
            [0, 0],
            [0.25, 0.9],
            [1.15, 0.85],
            [1.6, 0],
          ],
        },
        {
          id: 'ParamMouthOpenY',
          points: [
            [0, 0],
            [0.32, 0.65],
            [0.95, 0.45],
            [1.6, 0],
          ],
        },
        {
          id: 'ParamMouthForm',
          points: [
            [0, 0],
            [0.25, 0.9],
            [1.2, 0.8],
            [1.6, 0],
          ],
        },
        {
          id: 'ParamCheek',
          points: [
            [0, 0],
            [0.3, 0.55],
            [1.2, 0.45],
            [1.6, 0],
          ],
        },
      ]),
    },
    {
      group: 'Breeze',
      ref: { File: 'motions/Breeze.motion3.json', FadeInTime: 0.3, FadeOutTime: 0.4 },
      data: motionFromCurves(3.2, false, [
        {
          id: 'ParamHairFront',
          points: [
            [0, 0],
            [0.8, 0.95],
            [1.7, 0.55],
            [2.4, 0.75],
            [3.2, 0],
          ],
        },
        {
          id: 'ParamHairSide',
          points: [
            [0, 0],
            [0.85, 1.15],
            [1.8, 0.65],
            [2.5, 0.85],
            [3.2, 0],
          ],
        },
        {
          id: 'ParamHairBack',
          points: [
            [0, 0],
            [0.95, 1.3],
            [1.9, 0.7],
            [2.6, 0.95],
            [3.2, 0],
          ],
        },
        {
          id: 'ParamAngleZ',
          points: [
            [0, 0],
            [0.9, -4.5],
            [2.2, -2.5],
            [3.2, 0],
          ],
        },
        {
          id: 'ParamEyeLOpen',
          points: [
            [0, 1],
            [0.7, 0.68],
            [1.9, 0.72],
            [3.2, 1],
          ],
        },
        {
          id: 'ParamEyeROpen',
          points: [
            [0, 1],
            [0.7, 0.68],
            [1.9, 0.72],
            [3.2, 1],
          ],
        },
      ]),
    },
  ];

  const displayInfo = {
    Version: 3,
    ParameterGroups: [
      { Id: 'Head', GroupId: '', Name: 'Head' },
      { Id: 'Eyes', GroupId: '', Name: 'Eyes' },
      { Id: 'Brows', GroupId: '', Name: 'Eyebrows' },
      { Id: 'Mouth', GroupId: '', Name: 'Mouth' },
      { Id: 'Face', GroupId: '', Name: 'Face' },
      { Id: 'Body', GroupId: '', Name: 'Body' },
      { Id: 'Physics', GroupId: '', Name: 'Physics' },
    ],
    Parameters: [
      { Id: 'ParamAngleX', GroupId: 'Head', Name: 'Head X' },
      { Id: 'ParamAngleY', GroupId: 'Head', Name: 'Head Y' },
      { Id: 'ParamAngleZ', GroupId: 'Head', Name: 'Head Z' },
      { Id: 'ParamEyeLOpen', GroupId: 'Eyes', Name: 'Left Eye Open' },
      { Id: 'ParamEyeROpen', GroupId: 'Eyes', Name: 'Right Eye Open' },
      { Id: 'ParamEyeLSmile', GroupId: 'Eyes', Name: 'Left Eye Smile' },
      { Id: 'ParamEyeRSmile', GroupId: 'Eyes', Name: 'Right Eye Smile' },
      { Id: 'ParamEyeBallX', GroupId: 'Eyes', Name: 'Eyeball X' },
      { Id: 'ParamEyeBallY', GroupId: 'Eyes', Name: 'Eyeball Y' },
      { Id: 'ParamBrowLY', GroupId: 'Brows', Name: 'Left Brow Y' },
      { Id: 'ParamBrowRY', GroupId: 'Brows', Name: 'Right Brow Y' },
      { Id: 'ParamMouthOpenY', GroupId: 'Mouth', Name: 'Mouth Open' },
      { Id: 'ParamMouthForm', GroupId: 'Mouth', Name: 'Mouth Smile' },
      { Id: 'ParamMouthX', GroupId: 'Mouth', Name: 'Mouth X' },
      { Id: 'ParamCheek', GroupId: 'Face', Name: 'Cheek Blush' },
      { Id: 'ParamBodyAngleX', GroupId: 'Body', Name: 'Body X' },
      { Id: 'ParamBodyAngleY', GroupId: 'Body', Name: 'Body Y' },
      { Id: 'ParamBodyAngleZ', GroupId: 'Body', Name: 'Body Z' },
      { Id: 'ParamBreath', GroupId: 'Body', Name: 'Breath' },
      { Id: 'ParamArmLA', GroupId: 'Body', Name: 'Left Arm' },
      { Id: 'ParamArmRA', GroupId: 'Body', Name: 'Right Arm' },
      { Id: 'ParamHairFront', GroupId: 'Physics', Name: 'Bangs Sway' },
      { Id: 'ParamHairSide', GroupId: 'Physics', Name: 'Side Hair Sway' },
      { Id: 'ParamHairBack', GroupId: 'Physics', Name: 'Back Hair Sway' },
      { Id: 'ParamBustY', GroupId: 'Physics', Name: 'Cloth & Ribbon Sway' },
    ],
    Parts: [],
  };

  return { expressions, motions, displayInfo };
}
