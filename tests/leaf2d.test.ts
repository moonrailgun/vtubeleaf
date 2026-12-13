import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setLang } from '../src/i18n.ts';
import {
  DEFAULT_LEAF2D_PARAMETERS,
  DEFAULT_LEAF2D_PHYSICS,
  isLeaf2DEntry,
  leaf2DParametersFromDocument,
  parseLeaf2DDocument,
} from '../src/leaf2d/types.ts';
import { buildLayerMesh, layerMatrix, Mat2D } from '../src/leaf2d/mesh.ts';
import {
  computeBones,
  deformLayerVertices,
  transformHeadPointToScene,
} from '../src/leaf2d/deform.ts';
import { buildStoredZip } from '../src/leaf2d/zip.ts';
import { Leaf2DPhysicsEngine } from '../src/leaf2d/physics.ts';
import {
  evaluateMotionCurve,
  Leaf2DAutoBlink,
  Leaf2DExpressionPlayer,
  Leaf2DMotionPlayer,
} from '../src/leaf2d/animation.ts';
import {
  buildRigSpecFromLandmarks,
  computeOpaqueBounds,
  estimateLandmarksHeuristic,
  hasNativeAlpha,
  inferLayerRole,
  removeSolidBackground,
  shouldRemoveInteriorHoles,
} from '../src/leaf2d/matting.ts';
import {
  computeReconstructionFidelity,
  constrainBackHairToPortrait,
  decomposeHeadBaseParts,
  deduplicateHairLayers,
  extractFineFacialLayers,
  findHeadChinAndNeck,
  sealBackHairHeadCavity,
  splitBackHairLayers,
  splitFrontHairLayers,
} from '../src/leaf2d/decompose.ts';
import { buildDefaultActionBundle } from '../src/leaf2d/presets.ts';

setLang('zh');

test('bundled Leafy model passes schema validation and contains all referenced assets', () => {
  const root = resolve('vendor/models/Leafy');
  const raw = JSON.parse(readFileSync(resolve(root, 'Leafy.leaf2d.json'), 'utf8'));
  const doc = parseLeaf2DDocument(raw);

  assert.equal(isLeaf2DEntry('Leafy.leaf2d.json'), true);
  assert.equal(isLeaf2DEntry('Haru.model3.json'), false);
  assert.equal(doc.Name, 'Leafy');
  assert.equal(doc.Layers.length, 5);
  assert.equal(doc.FileReferences?.Expressions?.length, 6);
  assert.equal(Object.keys(doc.FileReferences?.Motions ?? {}).length, 5);

  for (const layer of doc.Layers) {
    assert.ok(existsSync(resolve(root, layer.File)), `Missing layer ${layer.File}`);
  }
  assert.ok(existsSync(resolve(root, doc.FileReferences!.Icon!)));
  assert.ok(existsSync(resolve(root, doc.FileReferences!.DisplayInfo!)));
  for (const exp of doc.FileReferences!.Expressions!) {
    assert.ok(existsSync(resolve(root, exp.File)), `Missing expression ${exp.File}`);
  }
  for (const list of Object.values(doc.FileReferences!.Motions!)) {
    for (const mot of list) {
      assert.ok(existsSync(resolve(root, mot.File)), `Missing motion ${mot.File}`);
    }
  }
});

test('parseLeaf2DDocument rejects malformed documents and duplicate layer IDs', () => {
  assert.throws(() => parseLeaf2DDocument(null));
  assert.throws(() => parseLeaf2DDocument({ Version: 2 }));
  assert.throws(() =>
    parseLeaf2DDocument({
      Version: 1,
      Name: 'Bad',
      Canvas: { Width: 100, Height: 100 },
      Layers: [],
      Rig: {
        Waist: { Layer: 'a', Point: [0, 0] },
        Neck: { Layer: 'a', Point: [0, 0] },
        Head: { Layer: 'a' },
      },
    }),
  );
  assert.throws(() =>
    parseLeaf2DDocument({
      Version: 1,
      Name: 'Dup',
      Canvas: { Width: 100, Height: 100 },
      Layers: [
        {
          Id: 'head',
          Name: 'A',
          File: 'a.png',
          Scale: 1,
          Rotation: 0,
          Anchor: [0, 0],
          Position: [0, 0],
          Bone: 'head',
          Role: 'head',
        },
        {
          Id: 'head',
          Name: 'B',
          File: 'b.png',
          Scale: 1,
          Rotation: 0,
          Anchor: [0, 0],
          Position: [0, 0],
          Bone: 'head',
          Role: 'bangs',
        },
      ],
      Rig: {
        Waist: { Layer: 'head', Point: [0, 0] },
        Neck: { Layer: 'head', Point: [0, 0] },
        Head: { Layer: 'head' },
      },
    }),
  );
});

test('buildLayerMesh compacts opaque cells, preserves border dilation, and stays within 16-bit indices', () => {
  const W = 128;
  const H = 128;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let y = 32; y < 96; y++) {
    for (let x = 40; x < 88; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 200;
      rgba[idx + 1] = 100;
      rgba[idx + 2] = 80;
      rgba[idx + 3] = 255;
    }
  }
  const mesh = buildLayerMesh(rgba, W, H, 8);
  assert.ok(mesh.vertexCount > 16);
  assert.ok(mesh.vertexCount < 65000);
  assert.equal(mesh.triangles.length % 3, 0);
  assert.equal(mesh.lines.length % 2, 0);
  assert.ok(mesh.bbox[0] <= 40 && mesh.bbox[2] >= 88);
  assert.ok(mesh.bbox[1] <= 32 && mesh.bbox[3] >= 96);
  for (let i = 0; i < mesh.triangles.length; i++) {
    assert.ok(mesh.triangles[i] < mesh.vertexCount);
  }
});

test('deformLayerVertices drives 3D spherical parallax, blink squash without inversion, and back-hair counter-parallax', () => {
  const doc = parseLeaf2DDocument(
    JSON.parse(readFileSync(resolve('vendor/models/Leafy/Leafy.leaf2d.json'), 'utf8')),
  );
  const layerMap = new Map(doc.Layers.map((l) => [l.Id, l]));
  const headLayer = layerMap.get('head')!;
  const bangsLayer = layerMap.get('bangs')!;
  const tailLayer = layerMap.get('tail_left')!;

  // Sample vertical column through Leafy's left eye from top to bottom.
  const eyeX = doc.Rig.Head.EyeL.Center[0];
  const eyeY = doc.Rig.Head.EyeL.Center[1];
  const restEye = new Float32Array([eyeX, eyeY - 30, eyeX, eyeY, eyeX, eyeY + 30]);
  const outOpen = new Float32Array(restEye.length);
  const outClosed = new Float32Array(restEye.length);

  const openParams = {
    ParamAngleX: 0,
    ParamAngleY: 0,
    ParamAngleZ: 0,
    ParamEyeLOpen: 1,
    ParamEyeROpen: 1,
  };
  const closedParams = { ...openParams, ParamEyeLOpen: 0 };

  const bones0 = computeBones(doc, openParams, layerMap);
  deformLayerVertices(restEye, outOpen, {
    doc,
    layer: headLayer,
    layerMap,
    bones: bones0,
    params: openParams,
    matrix: Mat2D.mul(bones0.head, layerMatrix(headLayer)),
    headParallaxRatio: 1,
  });
  deformLayerVertices(restEye, outClosed, {
    doc,
    layer: headLayer,
    layerMap,
    bones: bones0,
    params: closedParams,
    matrix: Mat2D.mul(bones0.head, layerMatrix(headLayer)),
    headParallaxRatio: 1,
  });

  const openHeight = outOpen[5] - outOpen[1];
  const closedHeight = outClosed[5] - outClosed[1];
  assert.ok(closedHeight > 0, 'Closed eye must never invert vertex order');
  assert.ok(closedHeight < openHeight * 0.35, 'Closing eye should squash vertical span');

  // Verify 3D parallax: turning head right shifts face & bangs right (bangs MORE than face),
  // while negative-depth back hair shifts opposite relative to the sphere center!
  const turnParams = {
    ParamAngleX: 25,
    ParamAngleY: 0,
    ParamAngleZ: 0,
    ParamEyeLOpen: 1,
    ParamEyeROpen: 1,
  };
  const bonesTurn = computeBones(doc, turnParams, layerMap);
  const centerPt = new Float32Array([doc.Rig.Head.Sphere.Center[0], doc.Rig.Head.Sphere.Center[1]]);
  const outHead = new Float32Array(2);
  const outBangs = new Float32Array(2);
  const outTail = new Float32Array(2);
  const tailTestPt = new Float32Array([
    doc.Rig.Head.Sphere.Center[0] - 80,
    doc.Rig.Head.Sphere.Center[1],
  ]);

  deformLayerVertices(centerPt, outHead, {
    doc,
    layer: headLayer,
    layerMap,
    bones: bonesTurn,
    params: turnParams,
    matrix: Mat2D.mul(bonesTurn.head, layerMatrix(headLayer)),
    headParallaxRatio: 1,
  });
  deformLayerVertices(centerPt, outBangs, {
    doc,
    layer: bangsLayer,
    layerMap,
    bones: bonesTurn,
    params: turnParams,
    matrix: Mat2D.mul(bonesTurn.head, layerMatrix(bangsLayer)),
    headParallaxRatio: 1,
  });
  deformLayerVertices(tailTestPt, outTail, {
    doc,
    layer: tailLayer,
    layerMap,
    bones: bonesTurn,
    params: turnParams,
    matrix: Mat2D.mul(bonesTurn.head, layerMatrix(tailLayer)),
    headParallaxRatio: 1,
  });

  assert.ok(outHead[0] > centerPt[0] + 20, 'Head turns rightward with positive ParamAngleX');
  assert.ok(outBangs[0] > outHead[0], 'Front bangs have stronger foreground parallax than face');
  assert.ok(
    outTail[0] - tailTestPt[0] < outHead[0] - centerPt[0],
    'Back twin-tail lags behind face for 3D depth parallax while staying anchored to the head',
  );

  // The AI split has a separate back layer. Its hair tie, bangs and tail share one root.
  const back = { ...bangsLayer, Id: 'back', Role: 'backHair' as const, Depth: -0.22 };
  doc.Layers.push(back);
  layerMap.set(back.Id, back);
  tailLayer.Position = tailLayer.Anchor;
  const root = new Float32Array(doc.Rig.Hair!.TailL!.Pivot);
  const ratio = (headLayer.Scale * doc.Rig.Head.Sphere.Radius[0]) / doc.Rig.Hair!.Sphere.Radius[0];
  for (const angle of [-30, 30]) {
    const params = { ...openParams, ParamAngleX: angle, ParamAngleY: angle };
    const bones = computeBones(doc, params, layerMap);
    const [bangs, rear, tail] = [bangsLayer, back, tailLayer].map((layer) => {
      const out = new Float32Array(2);
      deformLayerVertices(root, out, {
        doc,
        layer,
        layerMap,
        bones,
        params,
        matrix: Mat2D.mul(bones.head, layerMatrix(layer)),
        headParallaxRatio: ratio,
      });
      return out;
    });
    assert.deepEqual(rear, bangs);
    assert.deepEqual(tail, bangs);
  }
});

test('neck follows the head pivot above the jaw and the moving torso at the collar', () => {
  const doc = parseLeaf2DDocument(
    JSON.parse(readFileSync(resolve('vendor/models/Leafy/Leafy.leaf2d.json'), 'utf8')),
  );
  const head = doc.Layers.find((l) => l.Role === 'head')!;
  const body = doc.Layers.find((l) => l.Role === 'body')!;
  const layerMap = new Map(doc.Layers.map((l) => [l.Id, l]));
  const torso = {
    ParamBodyAngleX: 10,
    ParamBodyAngleY: -10,
    ParamBodyAngleZ: -10,
    ParamBreath: 1,
    ParamBustY: 0.4,
  };
  const turn = { ...torso, ParamAngleX: -30, ParamAngleY: -30, ParamAngleZ: -30 };
  const pose = (
    layer: typeof head,
    x: number,
    y: number,
    params: Record<string, number> = torso,
  ) => {
    const bones = computeBones(doc, params, layerMap);
    const matrix = layerMatrix(layer);
    const local = Mat2D.apply(Mat2D.mul(Mat2D.invert(matrix), layerMatrix(head)), x, y);
    const out = new Float32Array(2);
    deformLayerVertices(new Float32Array(local), out, {
      doc,
      layer,
      layerMap,
      bones,
      params,
      matrix: Mat2D.mul(bones[layer.Bone], matrix),
      headParallaxRatio: 1,
    });
    return out;
  };
  const matches = (a: ArrayLike<number>, b: ArrayLike<number>) =>
    assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01, `${a} vs ${b}`);

  // The original Leafy texture contains both the jaw and the neck.
  matches(pose(head, 445, 520, turn), pose(body, 445, 520, turn));
  const a = pose(head, 398, 452, turn);
  const b = pose(head, 404, 452, turn);
  const c = pose(head, 398, 458, turn);
  assert.ok((b[0] - a[0]) * (c[1] - a[1]) > (c[0] - a[0]) * (b[1] - a[1]), 'folded cheek');
  matches(
    a,
    transformHeadPointToScene(398, 452, doc, head, computeBones(doc, turn, layerMap), turn),
  );
  const mouth: typeof head = { ...head, Id: 'mouth', Role: 'mouth' };
  doc.Layers.push(mouth);
  // Pitch sculpts the jaw separately. Isolate yaw and roll to check the mouth attachment.
  const yaw = { ...turn, ParamAngleY: 0 };
  matches(pose(head, 480, 445, yaw), pose(mouth, 480, 445, yaw));

  // Cropped layers have different local coordinates for the same point.
  const neck: typeof head = {
    ...body,
    Id: 'neck',
    Role: 'neck',
    Scale: 0.85,
    Position: [423, 810],
    Rotation: 8,
  };
  doc.Layers.push(neck);
  layerMap.set(neck.Id, neck);
  body.Scale = 1.15;
  body.Rotation = -4;
  const headPoint = (x: number, y: number, params: Record<string, number>) =>
    Mat2D.apply(Mat2D.mul(computeBones(doc, params, layerMap).head, layerMatrix(head)), x, y);
  const [x, y] = doc.Rig.Neck.Point;
  matches(headPoint(x, y, torso), pose(body, x, y));
  for (const side of [-35, 35]) {
    matches(pose(neck, x + side, y, turn), pose(body, x + side, y, turn));
    matches(pose(neck, x + side, y - 70, turn), headPoint(x + side, y - 70, turn));
  }
});

test('Leaf2DPhysicsEngine responds to head turns, wind, strength, and fixed FPS controls', () => {
  const engine = new Leaf2DPhysicsEngine(DEFAULT_LEAF2D_PHYSICS);
  const params: Record<string, number> = {
    ParamAngleX: 0,
    ParamAngleY: 0,
    ParamAngleZ: 0,
    ParamBodyAngleX: 0,
    ParamBodyAngleZ: 0,
  };
  engine.evaluate(params, 1 / 60);
  // Sudden head tilt and wind impulse should drive twin-tail and bangs sway.
  params.ParamAngleX = 28;
  params.ParamAngleZ = 20;
  for (let i = 0; i < 20; i++) {
    engine.evaluate(params, 1 / 60, {
      physicsStrength: 1.2,
      physicsWind: 1.5,
      physicsFps: 60,
      physicsGroups: {},
    });
  }
  assert.ok(
    Math.abs(params.ParamHairBack) > 0.1,
    'Back hair physics should sway under tilt + wind',
  );
  assert.ok(Math.abs(params.ParamHairFront) > 0.05, 'Front bangs physics should sway under wind');
  assert.ok(
    Math.abs(params.ParamHairBackTip ?? 0) > 0.02,
    '2nd-segment tip lag should follow back hair sway for S-curve waves',
  );

  // Blink reopen impulse should excite jelly-eye bounce physics cleanly!
  params.ParamEyeLOpen = 0;
  params.ParamEyeROpen = 0;
  engine.evaluate(params, 1 / 60);
  params.ParamEyeLOpen = 1;
  params.ParamEyeROpen = 1;
  params.ParamEyeBallX = 0.9;
  let peakBounce = 0;
  let peakJiggle = 0;
  for (let i = 0; i < 12; i++) {
    engine.evaluate(params, 1 / 60);
    peakBounce = Math.max(peakBounce, Math.abs(params.ParamEyeBounce ?? 0));
    peakJiggle = Math.max(peakJiggle, Math.abs(params.ParamEyeJiggleX ?? 0));
  }
  assert.ok(peakBounce > 0.01, `Expected jelly-eye bounce impulse on reopen, got ${peakBounce}`);
  assert.ok(peakJiggle > 0.01, `Expected jelly-eye gaze jiggle on dart, got ${peakJiggle}`);
  assert.ok(
    Math.abs(params.ParamEyeHighlightX ?? 0) > 0.005 ||
      Math.abs(params.ParamEyeHighlightY ?? 0) > 0.005,
    'Expected liquid eye-highlight jelly physics response',
  );

  // Strength 0 zeroes output cleanly.
  engine.evaluate(params, 1 / 60, {
    physicsStrength: 0,
    physicsWind: 0,
    physicsFps: 0,
    physicsGroups: {},
  });
  assert.equal(params.ParamHairBack, 0);
  assert.equal(params.ParamHairBackTip, 0);
  assert.equal(params.ParamEyeBounce, 0);
});

test('expressions, cubic Bezier motions, and auto-blink evaluate accurately', () => {
  // Linear + Bezier + Stepped segments
  assert.equal(evaluateMotionCurve([0, 0, 0, 1, 10], 0.5), 5);
  const bezierMid = evaluateMotionCurve([0, 0, 1, 0.35, 0, 0.65, 10, 1, 10], 0.5);
  assert.ok(Math.abs(bezierMid - 5) < 0.25);
  assert.equal(evaluateMotionCurve([0, 1, 2, 1, 5], 0.9), 1);
  assert.equal(evaluateMotionCurve([0, 1, 2, 1, 5], 1.0), 5);

  const bundle = buildDefaultActionBundle();
  const paramsMeta = new Map(
    leaf2DParametersFromDocument({
      Version: 1,
      Name: 'T',
      Canvas: { Width: 100, Height: 100 },
      Layers: [
        {
          Id: 'head',
          Name: 'H',
          File: 'h.png',
          Scale: 1,
          Rotation: 0,
          Anchor: [0, 0],
          Position: [0, 0],
          Bone: 'head',
          Role: 'head',
        },
      ],
      Rig: {
        Waist: { Layer: 'head', Point: [50, 90] },
        Neck: { Layer: 'head', Point: [50, 60] },
        Head: {
          Layer: 'head',
          Sphere: { Center: [50, 40], Radius: [30, 30] },
          NeckFade: [55, 65],
          EyeL: { Center: [40, 40], Radius: [8, 6] },
          EyeR: { Center: [60, 40], Radius: [8, 6] },
          Mouth: { Center: [50, 52], Radius: [8, 5] },
        },
      },
      Parameters: DEFAULT_LEAF2D_PARAMETERS,
    }).map((p) => [p.id, p]),
  );

  // Expression overwrite blending
  const expPlayer = new Leaf2DExpressionPlayer();
  const blush = bundle.expressions.find((e) => e.ref.Name === 'Blush')!;
  expPlayer.set('blush', blush.data, true, 0);
  const vals: Record<string, number> = { ParamCheek: 0 };
  expPlayer.update(0.016, vals, paramsMeta);
  assert.equal(vals.ParamCheek, 1);

  // Motion playback (advance in realistic frame steps to reach the 0.28s nod peak)
  const motPlayer = new Leaf2DMotionPlayer();
  const nod = bundle.motions.find((m) => m.group === 'Nod')!;
  motPlayer.start('Nod:0', nod.data, { loop: false, fadeIn: 0, fadeOut: 0 });
  const parts: Record<string, number> = {};
  for (let i = 0; i < 4; i++) {
    motPlayer.update(
      0.07,
      vals,
      parts,
      paramsMeta,
      ['ParamEyeLOpen', 'ParamEyeROpen'],
      ['ParamMouthOpenY'],
    );
  }
  assert.ok(
    vals.ParamAngleY < -8,
    `Nod motion should pitch head downward, got ${vals.ParamAngleY}`,
  );

  // Auto blink eventually blinks closed then reopens
  const blinker = new Leaf2DAutoBlink();
  let minEye = 1;
  for (let i = 0; i < 400; i++) {
    minEye = Math.min(minEye, blinker.step(0.016));
  }
  assert.ok(minEye < 0.1, 'Auto-blink should close eyes during a 6-second cycle');
});

test('solid background removal preserves interior white eyes while stripping outer background', () => {
  const W = 40;
  const H = 40;
  const rgba = new Uint8ClampedArray(W * H * 4);
  // Fill entire image with pure white background.
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 255;
    rgba[i + 1] = 255;
    rgba[i + 2] = 255;
    rgba[i + 3] = 255;
  }
  // Draw a closed dark ring (representing an anime outline) around an interior white pixel region!
  for (let y = 10; y <= 30; y++) {
    for (let x = 10; x <= 30; x++) {
      if (x === 10 || x === 30 || y === 10 || y === 30) {
        const idx = (y * W + x) * 4;
        rgba[idx] = 30;
        rgba[idx + 1] = 25;
        rgba[idx + 2] = 25;
      }
    }
  }
  // JPEG noise in an enclosed curl can leave a gray speck on a dark background.
  rgba.set([244, 244, 244, 255], (20 * W + 20) * 4);
  assert.equal(hasNativeAlpha(rgba, W, H), false);
  const matted = removeSolidBackground(rgba, W, H, 30);
  // Corner background becomes transparent
  assert.equal(matted[3], 0);
  // Interior white pixel enclosed by dark outline stays opaque for head/body layers!
  assert.equal(matted[(20 * W + 20) * 4 + 3], 255);
  // Hair layers clear enclosed pure-white cavities (such as face cutout / curl gaps) cleanly.
  assert.equal(shouldRemoveInteriorHoles('backHair'), true);
  assert.equal(shouldRemoveInteriorHoles('bangs'), true);
  assert.equal(shouldRemoveInteriorHoles('head'), false);
  assert.equal(shouldRemoveInteriorHoles('body'), false);
  const hairMatted = removeSolidBackground(rgba, W, H, 30, true);
  assert.equal(hairMatted[(20 * W + 20) * 4 + 3], 0);
  const bbox = computeOpaqueBounds(matted, W, H);
  assert.deepEqual(bbox, [10, 10, 31, 31]);

  // Verify heuristic landmark + rig synthesis & role inference
  const lm = estimateLandmarksHeuristic(matted, W, H, true);
  assert.ok(lm.eyeL.center[0] < lm.eyeR.center[0]);
  const rig = buildRigSpecFromLandmarks({
    headLayerId: 'head',
    waistLayerId: 'head',
    canvasWidth: W,
    canvasHeight: H,
    landmarks: lm,
  });
  assert.equal(rig.Head.Layer, 'head');
  assert.equal(inferLayerRole('back_hair.png', 0, 4), 'backHair');
  assert.equal(inferLayerRole('front_bangs.png', 3, 4), 'bangs');
  assert.equal(inferLayerRole('torso_body.png', 1, 4), 'body');
});

test('Leaf2DPhysicsEngine.updateSpecs updates spring gains live without resetting motion', () => {
  const engine = new Leaf2DPhysicsEngine(DEFAULT_LEAF2D_PHYSICS);
  const params: Record<string, number> = { ParamAngleZ: 20 };
  for (let i = 0; i < 120; i++) engine.evaluate(params, 0.016);
  const before = Math.abs(params.ParamHairBack ?? 0);
  assert.ok(before > 0.2);

  const boosted = DEFAULT_LEAF2D_PHYSICS.map((s) => ({
    ...s,
    GravityGain: (s.GravityGain ?? 0) * 2,
  }));
  engine.updateSpecs(boosted);
  for (let i = 0; i < 120; i++) engine.evaluate(params, 0.016);
  assert.ok(Math.abs(params.ParamHairBack ?? 0) > before * 1.4);
});

test('buildLayerMesh caps vertex and triangle counts on large 1024x1536 artwork via adaptive coarsening', () => {
  const W = 1024;
  const H = 1536;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let y = 100; y < 1460; y++) {
    for (let x = 180; x < 840; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 180;
      rgba[idx + 1] = 140;
      rgba[idx + 2] = 160;
      rgba[idx + 3] = 255;
    }
  }
  const mesh = buildLayerMesh(rgba, W, H, 6);
  assert.ok(mesh.vertexCount <= 9500, `Expected <= 9500 vertices, got ${mesh.vertexCount}`);
  assert.ok(
    mesh.triangles.length / 3 < 19000,
    `Expected < 19000 triangles, got ${mesh.triangles.length / 3}`,
  );
  assert.ok(mesh.step > 6, `Expected adaptive coarsening beyond step 6, got ${mesh.step}`);
});

test('estimateLandmarksHeuristic locates face accurately on tall full-body art with hat and raised hand', () => {
  const W = 512;
  const H = 768;
  const rgba = new Uint8ClampedArray(W * H * 4);
  const fillRect = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    r: number,
    g: number,
    b: number,
  ) => {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = (y * W + x) * 4;
        rgba[idx] = r;
        rgba[idx + 1] = g;
        rgba[idx + 2] = b;
        rgba[idx + 3] = 255;
      }
    }
  };
  // Dark hat on top (y=50..105)
  fillRect(205, 50, 305, 105, 32, 30, 42);
  // Warm anime face (centered around x=256, y=105..185)
  fillRect(222, 105, 290, 185, 248, 218, 206);
  // Dark eyes inside face
  fillRect(234, 140, 248, 152, 36, 32, 54);
  fillRect(264, 140, 278, 152, 36, 32, 54);
  // Raised hand to the right of the head (x=312..340, y=95..165)
  fillRect(312, 95, 340, 165, 248, 218, 206);
  // Wide dark ballgown (y=190..720)
  fillRect(100, 190, 412, 720, 28, 26, 38);

  const lm = estimateLandmarksHeuristic(rgba, W, H, false);
  assert.ok(
    lm.headCenter[1] >= 90 && lm.headCenter[1] <= 200,
    `Face center Y should stay on the upper head, got ${lm.headCenter[1]}`,
  );
  assert.ok(
    Math.abs(lm.headCenter[0] - 256) < 20,
    `Raised hand should not skew face center X, got ${lm.headCenter[0]}`,
  );
  assert.ok(
    lm.eyeL.center[1] >= 120 && lm.eyeL.center[1] <= 175,
    `Eyes should sit inside face band, got ${lm.eyeL.center[1]}`,
  );
});

test('findHeadChinAndNeck stops at the true neck notch and ignores rounded collarbone bottom', () => {
  const W = 240;
  const H = 300;
  const rgba = new Uint8ClampedArray(W * H * 4);
  const paintEllipse = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    r: number,
    g: number,
    b: number,
  ) => {
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) {
          const idx = (y * W + x) * 4;
          rgba[idx] = r;
          rgba[idx + 1] = g;
          rgba[idx + 2] = b;
          rgba[idx + 3] = 255;
        }
      }
    }
  };
  // Head oval: y=30..160 (width ~110), narrow neck: y=158..195 (width ~32), rounded collarbone: y=195..255 (tapers to tip at y=255!)
  paintEllipse(120, 95, 55, 65, 250, 224, 210);
  for (let y = 155; y <= 200; y++) {
    for (let x = 104; x <= 136; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 246;
      rgba[idx + 1] = 216;
      rgba[idx + 2] = 200;
      rgba[idx + 3] = 255;
    }
  }
  paintEllipse(120, 215, 56, 38, 250, 224, 210);

  const geo = findHeadChinAndNeck(rgba, W, H, 108);
  assert.ok(
    geo.neckY >= 158 && geo.neckY <= 202,
    `Neck should sit at the true neck narrowing (158..202), not collarbone tip (255), got ${geo.neckY}`,
  );
  assert.ok(
    geo.chinY >= 145 && geo.chinY <= 178,
    `Chin should stay above the neck, got ${geo.chinY}`,
  );
});

test('back hair follows aligned portrait gaps, retaining thin strands and hidden overlap', () => {
  const W = 80;
  const H = 80;
  const back = new Uint8ClampedArray(W * H * 4);
  const portrait = new Uint8ClampedArray(back.length);
  const face = new Uint8ClampedArray(back.length);
  const index = (x: number, y: number) => (y * W + x) * 4;
  for (let y = 5; y < 75; y++) {
    for (let x = 5; x < 70; x++) {
      const i = index(x, y);
      if (x < 25 || y < 40) back.set([107, 66, 50, 255], i);
      if ((x < 25 && y < 40) || x === 12) portrait.set([107, 66, 50, 255], i);
      if (x >= 25 && y < 30) {
        face.set([255, 219, 195, 255], i);
        portrait.set([255, 219, 195, 255], i);
      }
    }
  }
  const lm = estimateLandmarksHeuristic(face, W, H, true);
  const cut = constrainBackHairToPortrait(back, portrait, [face], W, H, lm);
  assert.equal(cut[index(26, 20) + 3], 255, 'overlap under cheek');
  assert.equal(cut[index(45, 35) + 3], 0, 'air beside neck');
  assert.equal(cut[index(19, 60) + 3], 0, 'invented length');
  assert.equal(cut[index(12, 74) + 3], 255, 'one-pixel strand');
  const unrelated = new Uint8ClampedArray(portrait);
  for (let i = 0; i < unrelated.length; i += 4) unrelated[i] = 0;
  assert.equal(constrainBackHairToPortrait(back, unrelated, [face], W, H, lm), back);
});

test('extractFineFacialLayers splits 3-layer eyes, eyebrows, closed/open mouth, and derives pixel-exact landmarks', () => {
  const W = 260;
  const H = 300;
  const makeBuf = () => new Uint8ClampedArray(W * H * 4);
  const paintEllipse = (
    buf: Uint8ClampedArray,
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    r: number,
    g: number,
    b: number,
  ) => {
    for (let y = Math.max(0, Math.floor(cy - ry)); y <= Math.min(H - 1, Math.ceil(cy + ry)); y++) {
      for (
        let x = Math.max(0, Math.floor(cx - rx));
        x <= Math.min(W - 1, Math.ceil(cx + rx));
        x++
      ) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) {
          const idx = (y * W + x) * 4;
          buf[idx] = r;
          buf[idx + 1] = g;
          buf[idx + 2] = b;
          buf[idx + 3] = 255;
        }
      }
    }
  };

  // Blank skin head base (matted)
  const headBlank = makeBuf();
  paintEllipse(headBlank, 130, 125, 78, 92, 252, 228, 212);
  for (let y = 212; y <= 255; y++) {
    for (let x = 112; x <= 148; x++) {
      const idx = (y * W + x) * 4;
      headBlank[idx] = 248;
      headBlank[idx + 1] = 220;
      headBlank[idx + 2] = 204;
      headBlank[idx + 3] = 255;
    }
  }

  // Head without irises: sclera + dark upper lashes + brows + closed mouth
  const headNoIris = new Uint8ClampedArray(headBlank);
  for (const ex of [96, 164]) {
    // Upper lash arch
    paintEllipse(headNoIris, ex, 114, 21, 9, 46, 30, 26);
    headNoIris.set([200, 178, 165, 255], (104 * W + ex) * 4); // soft outer edge
    // Clean off-white sclera
    paintEllipse(headNoIris, ex, 124, 18, 13, 250, 250, 252);
    paintEllipse(headNoIris, ex, 116, 6, 2, 184, 182, 190);
    headNoIris.set([146, 140, 140, 255], (111 * W + ex) * 4);
    // Eyebrow
    paintEllipse(headNoIris, ex, 92, 18, 4, 88, 56, 44);
  }
  // Closed smile line
  paintEllipse(headNoIris, 130, 174, 15, 3, 98, 58, 52);

  // Full head: add green irises + dark pupils + white highlight inside each sclera!
  const headFull = new Uint8ClampedArray(headNoIris);
  for (const ex of [96, 164]) {
    headFull.set([46, 30, 26, 255], (111 * W + ex) * 4);
    paintEllipse(headFull, ex, 124, 11, 12, 48, 148, 92);
    headFull.set([149, 199, 172, 255], (124 * W + ex + 11) * 4); // iris rim over white
    paintEllipse(headFull, ex, 124, 5, 6, 20, 48, 34);
    paintEllipse(headFull, ex, 131, 4, 2, 200, 230, 190);
    paintEllipse(headFull, ex - 4, 120, 3, 3, 255, 255, 255);
    headFull.set([152, 202, 174, 255], (120 * W + ex - 8) * 4); // half-white glint edge
  }

  // Closed-eye head: replace open eyes with artist-drawn closed dark eyelash arcs on blank skin!
  const headEyesClosed = new Uint8ClampedArray(headBlank);
  for (const ex of [96, 164]) {
    paintEllipse(headEyesClosed, ex, 92, 18, 4, 88, 56, 44); // same eyebrow
    paintEllipse(headEyesClosed, ex, 105, 9, 1, 220, 188, 174); // residual open lid
    paintEllipse(headEyesClosed, ex, 127, 20, 4, 48, 30, 26); // sleek closed eyelash arc
  }
  paintEllipse(headEyesClosed, 130, 174, 15, 3, 98, 58, 52); // same closed smile

  // Open mouth head: replace closed mouth with open smile (teeth + rose cavity)
  const headMouthOpen = new Uint8ClampedArray(headFull);
  paintEllipse(headMouthOpen, 130, 174, 16, 4, 252, 228, 212); // clear closed smile
  paintEllipse(headMouthOpen, 130, 180, 20, 17, 160, 68, 76);
  paintEllipse(headMouthOpen, 130, 169, 13, 3, 255, 252, 250);

  const res = extractFineFacialLayers({
    width: W,
    height: H,
    headFull,
    headBlank,
    headNoIris,
    headEyesClosed,
    headMouthOpen,
  });
  assert.ok(res, 'Expected clean fine facial decomposition');
  assert.equal(res.hasLayeredEyes, true);
  assert.equal(res.hasClosedEyeLayers, true);
  assert.equal(res.hasOpenMouthLayer, true);
  assert.ok(
    res.layers.find((l) => l.role === 'mouthOpen')!.rgba[(197 * W + 130) * 4 + 3] > 200,
    'retain the curved bottom of an open smile below the estimated jaw cutoff',
  );
  const glint = res.layers.find((l) => l.role === 'eyeHighlightL')!.rgba;
  assert.equal(glint[(120 * W + 92) * 4 + 3], 255, 'white glint separates');
  assert.equal(glint[(131 * W + 96) * 4 + 3], 0, 'pale green stays on the iris');
  const iris = res.layers.find((l) => l.role === 'irisL')!.rgba;
  const rim = (124 * W + 107) * 4;
  assert.ok(Math.abs(iris[rim + 3] - 128) < 4, 'iris edge retains fractional coverage');
  assert.ok(Math.abs(iris[rim] - 48) < 4, 'moving iris carries no white fringe');
  const edge = (120 * W + 88) * 4;
  const alpha = glint[edge + 3] / 255;
  assert.ok(alpha > 0.35 && alpha < 0.65, 'glint carries the translucent edge');
  assert.ok(iris[edge] < 70, 'no pale outline remains on the moving iris');
  assert.ok(Math.abs(glint[edge] * alpha + iris[edge] * (1 - alpha) - headFull[edge]) < 3);
  const lash = res.layers.find((l) => l.role === 'eyelidL')!.rgba;
  assert.equal(lash[(116 * W + 96) * 4 + 3], 0, 'shadow stays behind the iris');
  assert.equal(lash[(111 * W + 96) * 4], 46, 'no pale seam between dark lashes and iris');
  const outer = (104 * W + 96) * 4;
  const coverage = lash[outer + 3] / 255;
  assert.ok(coverage > 0.2 && coverage < 0.5, 'the lash edge carries no opaque skin');
  assert.ok(
    Math.abs(lash[outer] * coverage + headBlank[outer] * (1 - coverage) - headFull[outer]) < 3,
  );
  const closed = res.layers.find((l) => l.role === 'eyeClosedL')!.rgba;
  assert.equal(closed[(105 * W + 96) * 4 + 3], 0, 'no duplicate open crease when blinking');
  assert.equal(closed[(127 * W + 96) * 4 + 3], 255, 'dark closed lash remains opaque');

  const roles = new Set(res.layers.map((l) => l.role));
  for (const required of [
    'eyeL',
    'eyeR',
    'irisL',
    'irisR',
    'eyelidL',
    'eyelidR',
    'eyeClosedL',
    'eyeClosedR',
    'browL',
    'browR',
    'mouth',
    'mouthOpen',
  ] as const) {
    assert.ok(roles.has(required), `Missing extracted facial layer role: ${required}`);
  }
  // Pixel-exact landmarks must lock within ~4px of the ground-truth features!
  assert.ok(Math.abs(res.landmarks.eyeL.center[0] - 96) < 4);
  assert.ok(Math.abs(res.landmarks.eyeR.center[0] - 164) < 4);
  assert.ok(Math.abs(res.landmarks.eyeL.center[1] - 124) < 4);
  assert.ok(Math.abs(res.landmarks.mouth.center[0] - 130) < 4);
  assert.ok(Math.abs(res.landmarks.mouth.center[1] - 176) < 5);

  // Add a small nose dot and protruding ears on headBlank to test decomposeHeadBaseParts!
  paintEllipse(headBlank, 130, 148, 3, 4, 110, 75, 65); // nose dot
  paintEllipse(headBlank, 46, 130, 14, 18, 250, 224, 208); // left ear
  paintEllipse(headBlank, 214, 130, 14, 18, 250, 224, 208); // right ear
  const headBaseSplit = decomposeHeadBaseParts(headBlank, W, H, res.landmarks);
  const headExtraRoles = new Set(headBaseSplit.extraLayers.map((l) => l.role));
  assert.ok(headExtraRoles.has('neck'), 'Expected separate neck layer below jawline');
  assert.ok(headExtraRoles.has('nose'), 'Expected foreground nose layer extracted from face base');
  assert.ok(
    headExtraRoles.has('earL') && headExtraRoles.has('earR'),
    'Expected bilateral ear separation',
  );

  // A tapered jaw can extend well below the estimated chin. The neck shadow stays on the neck.
  const outlined = new Uint8ClampedArray(headBlank);
  for (let x = 112; x <= 148; x++) {
    const jaw = 217 - Math.round(0.42 * Math.abs(x - 130));
    for (let y = jaw; y < 256; y++) {
      const ink = y <= jaw + 1 || x === 112 || x === 148;
      outlined.set(ink ? [75, 40, 35, 255] : [226, 160, 148, 255], (y * W + x) * 4);
    }
  }
  const split = decomposeHeadBaseParts(outlined, W, H, { ...res.landmarks, chinY: 199 });
  const neck = split.extraLayers.find((l) => l.role === 'neck')!.rgba;
  const tip = (217 * W + 130) * 4;
  assert.equal(split.headRgba[tip + 3], 255);
  assert.ok(neck[tip] > 150 && neck[tip + 3] > 200, 'no duplicate jaw on neck');
  assert.equal(split.headRgba[(223 * W + 130) * 4 + 3], 0, 'no neck shadow on chin');
  assert.equal(split.headRgba[(231 * W + 112) * 4 + 3], 0, 'no neck outline on chin');

  // Without a blank-face pass, keep all facial details and require an actual jaw stroke.
  const simple = decomposeHeadBaseParts(outlined, W, H, { ...res.landmarks, chinY: 199 }, 'full');
  assert.deepEqual(
    simple.extraLayers.map((l) => l.role),
    ['neck'],
  );
  assert.deepEqual(simple.headRgba.subarray(0, 190 * W * 4), outlined.subarray(0, 190 * W * 4));
  assert.ok(
    simple.extraLayers[0].rgba[(191 * W + 130) * 4 + 3] > 200,
    'skin extends behind the jaw',
  );
  // Face detection can place the chin halfway down the neck on an anime portrait.
  const misplaced = { ...res.landmarks, chinY: 240, neck: [130, 255] as [number, number] };
  const corrected = decomposeHeadBaseParts(outlined, W, H, misplaced, 'full');
  assert.equal(corrected.extraLayers[0]?.role, 'neck');
  assert.ok(Math.abs(corrected.landmarks.chinY - 217) <= 2);
  assert.ok(corrected.landmarks.neck[1] > 217 && corrected.landmarks.neck[1] < 240);
  const uncut = decomposeHeadBaseParts(headBlank, W, H, misplaced, 'full');
  assert.deepEqual(uncut.extraLayers, []);
  assert.deepEqual(uncut.headRgba, headBlank);
  assert.equal(uncut.landmarks, misplaced);

  // Hair duplicate ribbon deduplication removes outer identical ribbon pixels from front hair cleanly!
  const dupFront = makeBuf();
  const dupBack = makeBuf();
  paintEllipse(dupFront, 130, 75, 64, 34, 130, 86, 68); // center crown
  paintEllipse(dupFront, 42, 68, 16, 16, 90, 160, 88); // duplicate green left ribbon
  paintEllipse(dupBack, 130, 95, 76, 48, 130, 86, 68);
  paintEllipse(dupBack, 42, 68, 16, 16, 90, 160, 88); // matching green left ribbon on back hair
  const deduped = deduplicateHairLayers(dupFront, dupBack, W, H, res.landmarks);
  assert.equal(
    deduped.frontRgba[(68 * W + 42) * 4 + 3],
    0,
    'Duplicate outer ribbon stripped from front hair',
  );
  assert.equal(
    deduped.backRgba[(68 * W + 42) * 4 + 3],
    255,
    'Original ribbon preserved on back hair',
  );

  // Reconstruction fidelity QA scores identical pixels at 100 and shifted pixels lower.
  assert.equal(computeReconstructionFidelity(headFull, headFull, W, H), 100);
  const diffFidelity = computeReconstructionFidelity(headFull, headBlank, W, H);
  assert.ok(diffFidelity < 98 && diffFidelity > 40, `Unexpected diff fidelity ${diffFidelity}`);

  // Back hair splits twin-tails ONLY when clear transparent valleys separate them from the nape!
  const solidBackHair = makeBuf();
  paintEllipse(solidBackHair, 130, 150, 118, 90, 130, 86, 68);
  assert.deepEqual(
    splitBackHairLayers(solidBackHair, W, H, res.landmarks).map((p) => p.role),
    ['backHair'],
    'Continuous solid back hair must remain seamless without artificial vertical cuts',
  );

  const twinTailBack = makeBuf();
  paintEllipse(twinTailBack, 130, 105, 82, 42, 130, 86, 68); // crown
  paintEllipse(twinTailBack, 130, 175, 28, 45, 130, 86, 68); // center nape
  paintEllipse(twinTailBack, 38, 190, 26, 72, 130, 86, 68); // left twin-tail separated by air valley
  paintEllipse(twinTailBack, 222, 190, 26, 72, 130, 86, 68); // right twin-tail separated by air valley
  assert.deepEqual(
    splitBackHairLayers(twinTailBack, W, H, res.landmarks).map((p) => p.role),
    ['backHair', 'hairTailL', 'hairTailR'],
  );

  // Connected front hair stays 100% seamless (zero artificial vertical seam across bangs/side locks)!
  const connectedFront = makeBuf();
  paintEllipse(connectedFront, 130, 75, 80, 48, 130, 86, 68);
  paintEllipse(connectedFront, 62, 145, 22, 62, 130, 86, 68);
  paintEllipse(connectedFront, 198, 145, 22, 62, 130, 86, 68);
  assert.deepEqual(
    splitFrontHairLayers(connectedFront, W, H, res.landmarks).map((p) => p.role),
    ['bangs'],
  );

  // Genuinely disconnected cheek side locks separate into independent physics layers cleanly.
  const detachedFront = makeBuf();
  paintEllipse(detachedFront, 130, 72, 62, 34, 130, 86, 68);
  paintEllipse(detachedFront, 46, 172, 16, 46, 130, 86, 68);
  paintEllipse(detachedFront, 214, 172, 16, 46, 130, 86, 68);
  assert.deepEqual(
    splitFrontHairLayers(detachedFront, W, H, res.landmarks).map((p) => p.role),
    ['hairSideL', 'hairSideR', 'bangs'],
  );

  // Back hair with a hollow face cutout seals cleanly behind the skull without filling outer air gaps!
  const hollowBack = makeBuf();
  paintEllipse(hollowBack, 130, 130, 96, 86, 130, 86, 68);
  // Carve hollow transparent face oval inside back hair
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if ((x - 130) ** 2 / 54 ** 2 + (y - 128) ** 2 / 60 ** 2 <= 1) {
        hollowBack[(y * W + x) * 4 + 3] = 0;
      }
    }
  }
  const sealedBack = sealBackHairHeadCavity(hollowBack, W, H, res.landmarks, headBlank);
  assert.equal(
    sealedBack[(128 * W + 130) * 4 + 3],
    255,
    'Hollow head cavity inside back hair must be sealed solid',
  );
  assert.equal(
    sealedBack[(12 * W + 12) * 4 + 3],
    0,
    'Outer transparent background outside hair silhouette must remain transparent',
  );
});

test('adversarial matting & hair cavity sealing preserve black/white hair, narrow borders, and asymmetric ponytails', () => {
  // 1. Tight 1px transparent border & odd-column alpha stripes must be recognized as native alpha
  const W1 = 64;
  const H1 = 64;
  const tightBorder = new Uint8ClampedArray(W1 * H1 * 4);
  for (let y = 1; y < H1 - 1; y++) {
    for (let x = 1; x < W1 - 1; x++) {
      const idx = (y * W1 + x) * 4;
      tightBorder[idx] = 246;
      tightBorder[idx + 1] = 221;
      tightBorder[idx + 2] = 202;
      tightBorder[idx + 3] = 255;
    }
  }
  assert.equal(hasNativeAlpha(tightBorder, W1, H1), true);
  const kept = removeSolidBackground(tightBorder, W1, H1, 36, true);
  assert.equal(kept[(32 * W1 + 32) * 4 + 3], 255);

  const stripes = new Uint8ClampedArray(W1 * H1 * 4);
  for (let y = 0; y < H1; y++) {
    for (let x = 0; x < W1; x++) {
      const idx = (y * W1 + x) * 4;
      stripes[idx] = 255;
      stripes[idx + 1] = 255;
      stripes[idx + 2] = 255;
      stripes[idx + 3] = x % 16 === 1 ? 0 : 255;
    }
  }
  assert.equal(hasNativeAlpha(stripes, W1, H1), true);

  // 2. Green backdrop with bottom-edge gray clothing must not synthesize phantom RGB(80,255,80)
  const mixed = new Uint8ClampedArray(W1 * H1 * 4);
  for (let y = 0; y < H1; y++) {
    for (let x = 0; x < W1; x++) {
      const idx = (y * W1 + x) * 4;
      if (y >= 54) {
        mixed[idx] = 80;
        mixed[idx + 1] = 80;
        mixed[idx + 2] = 80;
      } else {
        mixed[idx] = 0;
        mixed[idx + 1] = 255;
        mixed[idx + 2] = 0;
      }
      mixed[idx + 3] = 255;
    }
  }
  const keyedMixed = removeSolidBackground(mixed, W1, H1, 36, false);
  assert.equal(keyedMixed[(14 * W1 + 32) * 4 + 3], 0);
  assert.equal(keyedMixed[(60 * W1 + 32) * 4 + 3], 255);

  // 3. Enclosed painted white hair (248,248,248) inside dark outline on #FFFFFF survives backHair matting
  const whiteHair = new Uint8ClampedArray(W1 * H1 * 4);
  for (let i = 0; i < whiteHair.length; i += 4) {
    whiteHair[i] = 255;
    whiteHair[i + 1] = 255;
    whiteHair[i + 2] = 255;
    whiteHair[i + 3] = 255;
  }
  for (let y = 17; y <= 46; y++) {
    for (let x = 17; x <= 46; x++) {
      const idx = (y * W1 + x) * 4;
      const onEdge = x === 17 || x === 46 || y === 17 || y === 46;
      whiteHair[idx] = onEdge ? 15 : 248;
      whiteHair[idx + 1] = onEdge ? 15 : 248;
      whiteHair[idx + 2] = onEdge ? 15 : 248;
      whiteHair[idx + 3] = 255;
    }
  }
  const keyedWhiteHair = removeSolidBackground(whiteHair, W1, H1, 36, true);
  assert.equal(keyedWhiteHair[(32 * W1 + 32) * 4 + 3], 255);

  // 4. Jet-black & pure-white back hair cavities seal in matching hair tone (never default brown!)
  const W = 200;
  const H = 220;
  const lm = {
    eyeL: {
      center: [76, 98] as [number, number],
      radius: [12, 9] as [number, number],
      rotation: 0,
    },
    eyeR: {
      center: [124, 98] as [number, number],
      radius: [12, 9] as [number, number],
      rotation: 0,
    },
    browL: { center: [76, 78] as [number, number], radius: [12, 5] as [number, number] },
    browR: { center: [124, 78] as [number, number], radius: [12, 5] as [number, number] },
    mouth: {
      center: [100, 134] as [number, number],
      radius: [14, 8] as [number, number],
      rotation: 0,
    },
    cheekL: { center: [74, 114] as [number, number], radius: [10, 8] as [number, number] },
    cheekR: { center: [126, 114] as [number, number], radius: [10, 8] as [number, number] },
    headCenter: [100, 102] as [number, number],
    headRadius: [52, 56] as [number, number],
    neck: [100, 162] as [number, number],
    chinY: 154,
    confidence: 'heuristic' as const,
  };
  const makeHollow = (r: number, g: number, b: number, withCenterStrand = false) => {
    const buf = new Uint8ClampedArray(W * H * 4);
    for (let y = 20; y <= 190; y++) {
      for (let x = 20; x <= 180; x++) {
        if ((x - 100) ** 2 / 72 ** 2 + (y - 104) ** 2 / 78 ** 2 <= 1) {
          const inHole = (x - 100) ** 2 / 40 ** 2 + (y - 104) ** 2 / 44 ** 2 <= 1;
          const inStrand = withCenterStrand && Math.abs(x - 100) <= 2;
          if (!inHole || inStrand) {
            const idx = (y * W + x) * 4;
            buf[idx] = r;
            buf[idx + 1] = g;
            buf[idx + 2] = b;
            buf[idx + 3] = 255;
          }
        }
      }
    }
    return buf;
  };
  const headMask = new Uint8ClampedArray(W * H * 4);
  for (let y = 40; y <= 165; y++) {
    for (let x = 50; x <= 150; x++) {
      if ((x - 100) ** 2 / 46 ** 2 + (y - 104) ** 2 / 52 ** 2 <= 1) {
        headMask[(y * W + x) * 4 + 3] = 255;
      }
    }
  }
  const sealedBlack = sealBackHairHeadCavity(makeHollow(18, 18, 18), W, H, lm, headMask);
  assert.ok(sealedBlack[(104 * W + 100) * 4] < 30 && sealedBlack[(104 * W + 100) * 4 + 3] === 255);
  const sealedWhite = sealBackHairHeadCavity(makeHollow(245, 245, 245), W, H, lm, headMask);
  assert.ok(sealedWhite[(104 * W + 100) * 4] > 210 && sealedWhite[(104 * W + 100) * 4 + 3] === 255);
  const sealedBisected = sealBackHairHeadCavity(makeHollow(130, 90, 70, true), W, H, lm, headMask);
  assert.equal(sealedBisected[(104 * W + 80) * 4 + 3], 255);
  assert.equal(sealedBisected[(104 * W + 120) * 4 + 3], 255);

  // 4b. Open-top / twin-tail-ribbon back hair must NEVER paint brown rectangle corners into the sky
  //     above the curved head crown or beside the ears/neck (even if an unmatted head mask is passed!).
  const twinRibbonBack = new Uint8ClampedArray(W * H * 4);
  for (let y = 30; y <= 185; y++) {
    for (let x = 22; x <= 178; x++) {
      // Two tall twin-tail pillars + ribbons sticking higher than the curved crown, open in center!
      const inLeftTail = x >= 28 && x <= 54 && y >= 32 && y <= 180;
      const inRightTail = x >= 146 && x <= 172 && y >= 32 && y <= 180;
      if (inLeftTail || inRightTail) {
        const idx = (y * W + x) * 4;
        twinRibbonBack[idx] = 130;
        twinRibbonBack[idx + 1] = 90;
        twinRibbonBack[idx + 2] = 70;
        twinRibbonBack[idx + 3] = 255;
      }
    }
  }
  const sealedTwinRibbon = sealBackHairHeadCavity(twinRibbonBack, W, H, lm, headMask);
  // Sky corners above the curved head crown (between the two ribbons) MUST stay 100% transparent!
  assert.equal(sealedTwinRibbon[(50 * W + 62) * 4 + 3], 0);
  assert.equal(sealedTwinRibbon[(50 * W + 138) * 4 + 3], 0);
  // Air gap beside lower cheeks/neck outside headMask MUST stay 100% transparent!
  assert.equal(sealedTwinRibbon[(145 * W + 60) * 4 + 3], 0);
  assert.equal(sealedTwinRibbon[(145 * W + 140) * 4 + 3], 0);
  // Unmatted full-canvas head mask must be rejected safely without painting sky corners!
  const unmattedFull = new Uint8ClampedArray(W * H * 4).fill(255);
  const sealedUnmatted = sealBackHairHeadCavity(twinRibbonBack, W, H, lm, unmattedFull);
  assert.equal(sealedUnmatted[(44 * W + 62) * 4 + 3], 0);
  assert.equal(sealedUnmatted[(44 * W + 138) * 4 + 3], 0);

  // 5. Fidelity check visits odd columns on even-width images
  const ref2 = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
  const cmp2 = new Uint8ClampedArray([
    0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255,
  ]);
  assert.ok(computeReconstructionFidelity(ref2, cmp2, 2, 2) < 60);
});

test('adversarial deformer, mesh, physics & schema validation eliminate flips, snaps, and NaN', () => {
  const leafPath = resolve('vendor/models/Leafy/Leafy.leaf2d.json');
  const doc = parseLeaf2DDocument(JSON.parse(readFileSync(leafPath, 'utf8')));

  // 1. Schema validation rejects missing Rig.Head.EyeL and negative Sway.Power
  const missingEye = structuredClone(doc);
  delete (missingEye.Rig.Head as Record<string, unknown>).EyeL;
  assert.throws(() => parseLeaf2DDocument(missingEye), /Rig\.Head\.EyeL/);

  const badPower = structuredClone(doc);
  badPower.Layers[0].Sway = [
    {
      Axis: 'rotate',
      Pivot: [286, 272],
      Length: 688,
      Amplitude: 0.16,
      Power: -1,
      Param: 'ParamHairBack',
    },
  ];
  assert.throws(() => parseLeaf2DDocument(badPower), /Power/);

  // 2. Yaw crossing zero at +30° pitch has zero discontinuity on bangs and head
  const layerMap = new Map(doc.Layers.map((l) => [l.Id, l]));
  const bangsLayer = doc.Layers.find((l) => l.Role === 'bangs')!;
  const headLayer = doc.Layers.find((l) => l.Role === 'head')!;
  const evalPt = (
    layer: typeof headLayer,
    params: Record<string, number>,
    pt: [number, number],
  ) => {
    const bones = computeBones(doc, params, layerMap);
    const out = new Float32Array(2);
    deformLayerVertices(new Float32Array(pt), out, {
      doc,
      layer,
      layerMap,
      bones,
      params,
      matrix: Mat2D.mul(bones[layer.Bone] ?? bones.head, layerMatrix(layer)),
      headParallaxRatio: 1,
    });
    return [out[0], out[1]];
  };
  const bNeg = evalPt(bangsLayer, { ParamAngleX: -1e-5, ParamAngleY: 30 }, [648, 308]);
  const bPos = evalPt(bangsLayer, { ParamAngleX: 1e-5, ParamAngleY: 30 }, [648, 308]);
  assert.ok(Math.hypot(bPos[0] - bNeg[0], bPos[1] - bNeg[1]) < 0.05);

  // 3. Dedicated mouth vowel morph preserves positive vertical orientation across junction
  const cavityLayer = { ...headLayer, Id: 'mouth_cavity', Role: 'mouthCavity' as const };
  const mouthDoc = { ...doc, Layers: [...doc.Layers, cavityLayer] };
  mouthDoc.Rig = structuredClone(doc.Rig);
  mouthDoc.Rig.Head.Mouth.Center = [480, 450];
  mouthDoc.Rig.Head.Mouth.Radius = [75, 60];
  const mouthLayerMap = new Map(mouthDoc.Layers.map((l) => [l.Id, l]));
  const mBones = computeBones(mouthDoc, { ParamMouthOpenY: 0.2 }, mouthLayerMap);
  const mOut = new Float32Array(6);
  deformLayerVertices(new Float32Array([480, 440, 484, 440, 480, 444]), mOut, {
    doc: mouthDoc,
    layer: cavityLayer,
    layerMap: mouthLayerMap,
    bones: mBones,
    params: { ParamMouthOpenY: 0.2 },
    matrix: Mat2D.mul(mBones.head, layerMatrix(cavityLayer)),
    headParallaxRatio: 1,
  });
  assert.ok(
    mOut[5] > mOut[1],
    `Expected lower mouth row below upper row, got ${mOut[5]} vs ${mOut[1]}`,
  );

  // 4. Separate eyelid smile transition is continuous across smile = 0.25
  const lidLayer = { ...headLayer, Id: 'eyelid_l', Role: 'eyelidL' as const };
  const lidA = evalPt(
    lidLayer,
    { ParamEyeLOpen: 0.3, ParamEyeLSmile: 0.25 },
    doc.Rig.Head.EyeL.Center,
  );
  const lidB = evalPt(
    lidLayer,
    { ParamEyeLOpen: 0.3, ParamEyeLSmile: 0.25001 },
    doc.Rig.Head.EyeL.Center,
  );
  assert.ok(Math.hypot(lidB[0] - lidA[0], lidB[1] - lidA[1]) < 0.05);

  // 5. 1-pixel-wide vertical stroke on 512x512 builds a real mesh (never dropped as empty)
  const thinImg = new Uint8Array(512 * 512 * 4);
  for (let y = 30; y <= 80; y++) thinImg[(y * 512 + 77) * 4 + 3] = 255;
  const thinMesh = buildLayerMesh(thinImg, 512, 512, 6);
  assert.ok(thinMesh.vertexCount > 4 && thinMesh.bbox[0] <= 77 && thinMesh.bbox[2] >= 78);

  // 6. Batched 60Hz fixed-step physics matches frame-by-frame stepping
  const runSpring = (dt: number, steps: number) => {
    const eng = new Leaf2DPhysicsEngine(doc.Physics!);
    const params: Record<string, number> = { ParamAngleX: 0 };
    const ctrl = { physicsFps: 60 as const, physicsStrength: 1, physicsWind: 0 };
    eng.evaluate(params, 1 / 60, ctrl);
    for (let i = 1; i <= steps; i++) {
      params.ParamAngleX = (15 * i) / steps;
      eng.evaluate(params, dt, ctrl);
    }
    return params.ParamHairBack;
  };
  assert.ok(Math.abs(runSpring(1 / 60, 4) - runSpring(4 / 60, 1)) < 0.002);
});

test('R2 adversarial regressions: deformer stability, physics dt=0/bodyZ, matting AA/green-screen, hair sealing, and ZIP builder', () => {
  const doc = parseLeaf2DDocument(
    JSON.parse(readFileSync(resolve('vendor/models/Leafy/Leafy.leaf2d.json'), 'utf8')),
  );
  const layerMap = new Map(doc.Layers.map((l) => [l.Id, l]));
  const headLayer = doc.Layers.find((l) => l.Role === 'head')!;
  const tailL = doc.Layers.find((l) => l.Role === 'hairTailL')!;

  // 1. Smile-blink (open=0, smile=1) never inverts eye mesh triangles
  const ex = doc.Rig.Head.EyeL.Center[0];
  const ey = doc.Rig.Head.EyeL.Center[1];
  const erx = doc.Rig.Head.EyeL.Radius[0];
  const ery = doc.Rig.Head.EyeL.Radius[1];
  const gridCols = 9;
  const gridRows = 9;
  const eyeRest = new Float32Array(gridCols * gridRows * 2);
  let gi = 0;
  for (let r = 0; r < gridRows; r++) {
    for (let c = 0; c < gridCols; c++) {
      eyeRest[gi++] = ex + ((c / (gridCols - 1)) * 2 - 1) * erx * 1.4;
      eyeRest[gi++] = ey + ((r / (gridRows - 1)) * 2 - 1) * ery * 1.4;
    }
  }
  const eyeOut = new Float32Array(eyeRest.length);
  const smileBlinkParams = {
    ParamEyeLOpen: 0,
    ParamEyeLSmile: 1,
    ParamEyeROpen: 0,
    ParamEyeRSmile: 1,
  };
  const bonesSB = computeBones(doc, smileBlinkParams, layerMap);
  deformLayerVertices(eyeRest, eyeOut, {
    doc,
    layer: headLayer,
    layerMap,
    bones: bonesSB,
    params: smileBlinkParams,
    matrix: Mat2D.mul(bonesSB.head, layerMatrix(headLayer)),
    headParallaxRatio: 1,
  });
  let eyeNegTris = 0;
  for (let r = 0; r < gridRows - 1; r++) {
    for (let c = 0; c < gridCols - 1; c++) {
      const i00 = (r * gridCols + c) * 2;
      const i10 = (r * gridCols + c + 1) * 2;
      const i01 = ((r + 1) * gridCols + c) * 2;
      const i11 = ((r + 1) * gridCols + c + 1) * 2;
      const area1 =
        (eyeOut[i10] - eyeOut[i00]) * (eyeOut[i01 + 1] - eyeOut[i00 + 1]) -
        (eyeOut[i10 + 1] - eyeOut[i00 + 1]) * (eyeOut[i01] - eyeOut[i00]);
      const area2 =
        (eyeOut[i11] - eyeOut[i10]) * (eyeOut[i01 + 1] - eyeOut[i10 + 1]) -
        (eyeOut[i11 + 1] - eyeOut[i10 + 1]) * (eyeOut[i01] - eyeOut[i10]);
      if (area1 <= 0 || area2 <= 0) eyeNegTris++;
    }
  }
  assert.equal(eyeNegTris, 0, 'Smile-blink eye mesh must have 0 inverted triangles');

  // 2. Head-overlay transform matches deformLayerVertices exactly (including head sway)
  const swayDoc = structuredClone(doc);
  swayDoc.Layers.find((l) => l.Id === headLayer.Id)!.Sway = [
    {
      Pivot: [480, 200],
      Length: 300,
      Amplitude: 0.1,
      Power: 1.4,
      Axis: 'rotate',
      Param: 'ParamHairFront',
    },
  ];
  const swayLayerMap = new Map(swayDoc.Layers.map((l) => [l.Id, l]));
  const swayHead = swayLayerMap.get(headLayer.Id)!;
  const poseParams = { ParamAngleX: 18, ParamAngleY: -8, ParamAngleZ: 10, ParamHairFront: 0.85 };
  const swayBones = computeBones(swayDoc, poseParams, swayLayerMap);
  const probePt: [number, number] = [doc.Rig.Head.EyeL.Center[0], doc.Rig.Head.EyeL.Center[1]];
  const overlayPt = transformHeadPointToScene(
    probePt[0],
    probePt[1],
    swayDoc,
    swayHead,
    swayBones,
    poseParams,
  );
  const deformedPt = new Float32Array(2);
  deformLayerVertices(new Float32Array(probePt), deformedPt, {
    doc: swayDoc,
    layer: swayHead,
    layerMap: swayLayerMap,
    bones: swayBones,
    params: poseParams,
    matrix: Mat2D.mul(swayBones.head, layerMatrix(swayHead)),
    headParallaxRatio: 1,
  });
  assert.ok(
    Math.hypot(overlayPt[0] - deformedPt[0], overlayPt[1] - deformedPt[1]) < 0.01,
    'Overlay rig point must match deformed head vertex exactly',
  );

  // 3. Amplitude === 0 rotation sway produces zero lateral drift
  const zeroSwayDoc = structuredClone(doc);
  if (zeroSwayDoc.Rig.Hair?.TailL) zeroSwayDoc.Rig.Hair.TailL.Amplitude = 0;
  const zeroTail = zeroSwayDoc.Layers.find((l) => l.Id === tailL.Id)!;
  zeroTail.Sway = zeroTail.Sway?.map((s) => ({ ...s, Amplitude: 0 }));
  const zMap = new Map(zeroSwayDoc.Layers.map((l) => [l.Id, l]));
  const zBones = computeBones(zeroSwayDoc, { ParamHairBack: 0 }, zMap);
  const zOut0 = new Float32Array(2);
  const zOut1 = new Float32Array(2);
  const tipPt = new Float32Array([286, 860]);
  deformLayerVertices(tipPt, zOut0, {
    doc: zeroSwayDoc,
    layer: zeroTail,
    layerMap: zMap,
    bones: zBones,
    params: { ParamHairBack: 0 },
    matrix: Mat2D.mul(zBones.head, layerMatrix(zeroTail)),
    headParallaxRatio: 1,
  });
  deformLayerVertices(tipPt, zOut1, {
    doc: zeroSwayDoc,
    layer: zeroTail,
    layerMap: zMap,
    bones: zBones,
    params: { ParamHairBack: 1.5 },
    matrix: Mat2D.mul(zBones.head, layerMatrix(zeroTail)),
    headParallaxRatio: 1,
  });
  assert.ok(Math.hypot(zOut1[0] - zOut0[0], zOut1[1] - zOut0[1]) < 1e-4);

  // 4. Physics engine preserves velocity across dt=0 and interpolates bodyZ across fixed substeps
  const phys = new Leaf2DPhysicsEngine(DEFAULT_LEAF2D_PHYSICS);
  const pParams: Record<string, number> = { ParamAngleX: 0, ParamBodyAngleZ: 0 };
  phys.evaluate(pParams, 1 / 60);
  phys.evaluate(pParams, 0);
  pParams.ParamBodyAngleZ = 15;
  phys.evaluate(pParams, 1 / 60);
  assert.ok(Number.isFinite(pParams.ParamHairBack ?? 0));

  // 5. Green-screen matting protects dark-green garments & unmixes white-matte AA edges
  const W = 64;
  const H = 64;
  const greenScene = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const inside = x >= 18 && x <= 46 && y >= 18 && y <= 46;
      greenScene[i] = inside ? 20 : 0;
      greenScene[i + 1] = inside ? 140 : 255;
      greenScene[i + 2] = inside ? 40 : 0;
      greenScene[i + 3] = 255;
    }
  }
  const greenMatted = removeSolidBackground(greenScene, W, H, 36);
  assert.equal(greenMatted[3], 0, 'Pure chroma-green corner must be keyed out');
  assert.equal(greenMatted[(32 * W + 32) * 4 + 3], 255, 'Dark-green garment must remain opaque');

  // Interior translucent pixel with opaque green border must NOT trigger hasNativeAlpha
  const greenWithInnerAlpha = new Uint8ClampedArray(greenScene);
  greenWithInnerAlpha[(32 * W + 32) * 4 + 3] = 120;
  assert.equal(hasNativeAlpha(greenWithInnerAlpha, W, H), false);

  // Pure-TS stored ZIP builder emits valid PKZIP local + central + EOCD records
  const zipBytes = buildStoredZip('Leafy', [
    ['Leafy.leaf2d.json', new TextEncoder().encode('{"Version":1}')],
    ['layers/head.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
  ]);
  assert.equal(zipBytes[0], 0x50);
  assert.equal(zipBytes[1], 0x4b);
  assert.equal(zipBytes[2], 0x03);
  assert.equal(zipBytes[3], 0x04);
  // End-of-central-directory signature PK\x05\x06 at tail
  const eocdOffset = zipBytes.length - 22;
  assert.equal(zipBytes[eocdOffset], 0x50);
  assert.equal(zipBytes[eocdOffset + 1], 0x4b);
  assert.equal(zipBytes[eocdOffset + 2], 0x05);
  assert.equal(zipBytes[eocdOffset + 3], 0x06);
  // Total entries = 2
  assert.equal(zipBytes[eocdOffset + 10], 2);
});
