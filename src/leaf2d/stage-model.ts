import * as PIXI from 'pixi.js';
import { clamp, describeParameters, type Parameter, type Settings } from '../state.ts';
import type { PhysicsGroup } from '../physics.ts';
import {
  Leaf2DAutoBlink,
  Leaf2DExpressionPlayer,
  Leaf2DMotionPlayer,
  type CubismExpressionJson,
  type CubismMotionJson,
} from './animation.ts';
import { computeBones, deformLayerVertices, transformHeadPointToScene } from './deform.ts';
import { buildLayerMesh, layerMatrix, Mat2D, type LayerMesh } from './mesh.ts';
import { Leaf2DPhysicsEngine } from './physics.ts';
import {
  DEFAULT_LEAF2D_PHYSICS,
  leaf2DParametersFromDocument,
  parseLeaf2DDocument,
  type Leaf2DDocument,
  type Leaf2DLayerSpec,
} from './types.ts';

export type Leaf2DPartSummary = {
  id: string;
  name: string;
  role: Leaf2DLayerSpec['Role'];
  bone: Leaf2DLayerSpec['Bone'];
  visible: boolean;
  opacity: number;
};

type RuntimeLayer = {
  spec: Leaf2DLayerSpec;
  mesh: LayerMesh;
  positions: Float32Array;
  displayMesh: PIXI.Mesh<PIXI.MeshMaterial>;
  wireframeMesh: PIXI.Mesh<PIXI.MeshMaterial>;
  texture: PIXI.Texture;
  baseOpacity: number;
};

export type Leaf2DMotionEntry = {
  id: string;
  name: string;
  group: string;
  data: CubismMotionJson;
  file: string;
  definition?: { File: string; FadeInTime?: number; FadeOutTime?: number; Sound?: string };
  sound?: string;
};

export type Leaf2DExpressionEntry = {
  id: string;
  name: string;
  data: CubismExpressionJson;
  file: string;
};

const EYE_BLINK_IDS = ['ParamEyeLOpen', 'ParamEyeROpen'] as const;
const LIP_SYNC_IDS = ['ParamMouthOpenY'] as const;

const LEAF2D_MESH_VERT = `
attribute vec2 aVertexPosition;
attribute vec2 aTextureCoord;
uniform mat3 projectionMatrix;
uniform mat3 translationMatrix;
uniform mat3 uTextureMatrix;
varying vec2 vTextureCoord;
void main(void) {
  gl_Position = vec4((projectionMatrix * translationMatrix * vec3(aVertexPosition, 1.0)).xy, 0.0, 1.0);
  vTextureCoord = (uTextureMatrix * vec3(aTextureCoord, 1.0)).xy;
}
`;

const LEAF2D_ALPHA_MASK_FRAG = `
varying vec2 vTextureCoord;
uniform sampler2D uSampler;
void main(void) {
  vec4 c = texture2D(uSampler, vTextureCoord);
  if (c.a < 0.14) discard;
  gl_FragColor = vec4(1.0);
}
`;

const LEAF2D_SHADOW_TINT_FRAG = `
varying vec2 vTextureCoord;
uniform vec4 uColor;
uniform sampler2D uSampler;
void main(void) {
  vec4 c = texture2D(uSampler, vTextureCoord);
  gl_FragColor = vec4(uColor.rgb * c.a, uColor.a * c.a);
}
`;

let sharedAlphaMaskProgram: PIXI.Program | null = null;
let sharedShadowTintProgram: PIXI.Program | null = null;

function getAlphaMaskProgram(): PIXI.Program {
  if (!sharedAlphaMaskProgram) {
    sharedAlphaMaskProgram = PIXI.Program.from(LEAF2D_MESH_VERT, LEAF2D_ALPHA_MASK_FRAG);
  }
  return sharedAlphaMaskProgram;
}

function getShadowTintProgram(): PIXI.Program {
  if (!sharedShadowTintProgram) {
    sharedShadowTintProgram = PIXI.Program.from(LEAF2D_MESH_VERT, LEAF2D_SHADOW_TINT_FRAG);
  }
  return sharedShadowTintProgram;
}

function parseHexColor(hex: string | undefined, fallback: number): number {
  if (!hex) return fallback;
  const cleaned = hex.replace(/^#/, '');
  const parsed = Number.parseInt(cleaned, 16);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function createBlushTexture(colorHex = '#ff7b94'): PIXI.Texture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(
    size / 2,
    size / 2,
    size * 0.05,
    size / 2,
    size / 2,
    size * 0.48,
  );
  const c = parseHexColor(colorHex, 0xff7b94);
  const r = (c >> 16) & 255;
  const g = (c >> 8) & 255;
  const b = c & 255;
  grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0.72)`);
  grad.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, 0.34)`);
  grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  // Subtle anime blush diagonal hatching lines inside the warm glow.
  ctx.strokeStyle = `rgba(${Math.max(0, r - 20)}, ${Math.max(0, g - 35)}, ${Math.max(0, b - 25)}, 0.42)`;
  ctx.lineWidth = 3.2;
  ctx.lineCap = 'round';
  for (const dx of [-24, -8, 8, 24]) {
    ctx.beginPath();
    ctx.moveTo(size / 2 + dx + 5, size / 2 - 12);
    ctx.lineTo(size / 2 + dx - 5, size / 2 + 12);
    ctx.stroke();
  }
  const tex = PIXI.Texture.from(canvas);
  tex.baseTexture.alphaMode = PIXI.ALPHA_MODES.UNPACK;
  return tex;
}

function createChinShadowTexture(): PIXI.Texture {
  const w = 128;
  const h = 64;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  // Scale vertically so the radial gradient is a true smooth ellipse that reaches exact 0
  // before touching ANY edge of the texture (zero hard clipped horizontal bar!).
  ctx.save();
  ctx.scale(1, h / w);
  const grad = ctx.createRadialGradient(w / 2, w / 2, w * 0.04, w / 2, w / 2, w * 0.45);
  grad.addColorStop(0, 'rgba(138, 86, 74, 0.28)');
  grad.addColorStop(0.55, 'rgba(138, 86, 74, 0.12)');
  grad.addColorStop(1, 'rgba(138, 86, 74, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, w);
  ctx.restore();
  const tex = PIXI.Texture.from(canvas);
  tex.baseTexture.alphaMode = PIXI.ALPHA_MODES.UNPACK;
  return tex;
}

async function decodeImage(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

/**
 * PixiJS 6.5 WebGL Live2D-style layered mesh avatar.
 * Renders directly inside `AvatarStage.content` with full parity to Cubism 4 models:
 * tracking, expressions, motions, physics, auto-blink, breathing, wireframe debug,
 * virtual camera, OBS transparent output, independent output window, and recording.
 */
export class Leaf2DModel {
  readonly container = new PIXI.Container();
  readonly document: Leaf2DDocument;
  readonly width: number;
  readonly height: number;
  readonly parameters: Parameter[];
  readonly physicsGroups: PhysicsGroup[];

  private readonly contentRoot = new PIXI.Container();
  private readonly wireframeRoot = new PIXI.Container();
  private readonly mouthOverlay = new PIXI.Graphics();
  private readonly blushL: PIXI.Sprite;
  private readonly blushR: PIXI.Sprite;
  private blushTextureL: PIXI.Texture;
  private blushTextureR: PIXI.Texture;
  private blushColorL: string;
  private blushColorR: string;
  private readonly chinShadow: PIXI.Sprite;
  private readonly chinShadowTexture: PIXI.Texture;

  private readonly layers: RuntimeLayer[] = [];
  private readonly maskMeshes: PIXI.Mesh<PIXI.MeshMaterial>[] = [];
  private readonly extraPassMeshes: {
    source: RuntimeLayer;
    clipSource?: RuntimeLayer;
    mesh: PIXI.Mesh<PIXI.MeshMaterial>;
    alphaScale: number;
    kind: 'overBangs' | 'bangsShadow';
  }[] = [];
  private readonly clipParentByLayerId = new Map<string, RuntimeLayer>();
  private hasMouthOpenLayer = false;
  private hasEyelidL = false;
  private hasEyelidR = false;
  private hasClosedEyeL = false;
  private hasClosedEyeR = false;
  private hasSeparateNeck = false;
  private readonly layerMap = new Map<string, Leaf2DLayerSpec>();
  private readonly paramMap = new Map<string, Parameter>();
  private readonly physics: Leaf2DPhysicsEngine;
  private readonly expressions = new Leaf2DExpressionPlayer();
  private readonly motions = new Leaf2DMotionPlayer();
  private readonly autoBlink = new Leaf2DAutoBlink();

  private readonly values: Record<string, number> = {};
  private readonly partOpacities: Record<string, number> = {};
  private readonly userPartOpacities: Record<string, number> = {};
  private readonly snapshotParams: Float32Array;
  private readonly snapshotParts: Float32Array;
  private readonly paramIds: string[];
  private readonly partIds: string[];

  private time = 0;
  private showMesh = false;
  private disposed = false;

  // Motion & hold state mirrored with AvatarStage's Cubism semantics.
  private playing?: {
    id: string;
    mode: 'once' | 'loop' | 'hold';
    ids: Set<string>;
    idle: boolean;
  };
  private held: Record<string, number> = {};
  private expressionIds = new Set<string>();

  private constructor(doc: Leaf2DDocument, parameters: Parameter[], layers: RuntimeLayer[]) {
    this.document = doc;
    this.width = doc.Canvas.Width;
    this.height = doc.Canvas.Height;
    this.parameters = parameters;
    this.layers = layers;
    for (const l of doc.Layers) this.layerMap.set(l.Id, l);
    for (const p of parameters) {
      this.paramMap.set(p.id, p);
      this.values[p.id] = p.default;
    }

    this.physics = new Leaf2DPhysicsEngine(
      doc.Physics?.length ? doc.Physics : DEFAULT_LEAF2D_PHYSICS,
    );
    this.physicsGroups = this.physics.groups;

    // Center the scene coordinate space around (0, 0) so AvatarStage anchor/scale/rotation match Cubism!
    this.contentRoot.position.set(-this.width / 2, -this.height / 2);
    this.wireframeRoot.position.set(-this.width / 2, -this.height / 2);
    this.wireframeRoot.visible = false;

    this.blushColorL = doc.Rig.Head.CheekL?.Color ?? '#ff7b94';
    this.blushColorR = doc.Rig.Head.CheekR?.Color ?? this.blushColorL;
    this.blushTextureL = createBlushTexture(this.blushColorL);
    this.blushTextureR =
      this.blushColorR === this.blushColorL
        ? this.blushTextureL
        : createBlushTexture(this.blushColorR);
    this.blushL = new PIXI.Sprite(this.blushTextureL);
    this.blushR = new PIXI.Sprite(this.blushTextureR);
    this.blushL.anchor.set(0.5);
    this.blushR.anchor.set(0.5);
    this.blushL.visible = false;
    this.blushR.visible = false;
    this.chinShadowTexture = createChinShadowTexture();
    this.chinShadow = new PIXI.Sprite(this.chinShadowTexture);
    this.chinShadow.anchor.set(0.5, 0);
    this.chinShadow.visible = false;
    this.mouthOverlay.visible = false;

    try {
      for (const layer of layers) {
        this.partOpacities[layer.spec.Id] = layer.baseOpacity;
      }
      this.rebuildSceneGraph();

      this.container.addChild(this.contentRoot);
      this.container.addChild(this.wireframeRoot);

      this.paramIds = parameters.map((p) => p.id);
      this.partIds = layers.map((l) => l.spec.Id);
      this.snapshotParams = new Float32Array(this.paramIds.length);
      this.snapshotParts = new Float32Array(this.partIds.length);
      this.deformAndUpload();
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  private destroyAuxiliaryMeshes() {
    for (const item of this.layers) {
      item.displayMesh.mask = null;
    }
    this.chinShadow.mask = null;
    this.clipParentByLayerId.clear();
    for (const extra of this.extraPassMeshes) {
      extra.mesh.mask = null;
      extra.mesh.parent?.removeChild(extra.mesh);
      if (!extra.mesh.destroyed) {
        extra.mesh.destroy({ children: false, texture: false, baseTexture: false });
      }
    }
    this.extraPassMeshes.length = 0;
    for (const maskMesh of this.maskMeshes) {
      maskMesh.parent?.removeChild(maskMesh);
      if (!maskMesh.destroyed) {
        // Calling mesh.destroy() drops Pixi's shared geometry refCount cleanly while the
        // source layer's displayMesh remains alive, preventing managed geometry leaks!
        maskMesh.destroy({ children: false, texture: false, baseTexture: false });
      }
    }
    this.maskMeshes.length = 0;
  }

  private refreshRoleFlags() {
    this.hasMouthOpenLayer = this.layers.some(
      (l) => l.spec.Role === 'mouthOpen' || l.spec.Role === 'mouthCavity',
    );
    this.hasEyelidL = this.layers.some((l) => l.spec.Role === 'eyelidL');
    this.hasEyelidR = this.layers.some((l) => l.spec.Role === 'eyelidR');
    this.hasClosedEyeL = this.layers.some((l) => l.spec.Role === 'eyeClosedL');
    this.hasClosedEyeR = this.layers.some((l) => l.spec.Role === 'eyeClosedR');
    this.hasSeparateNeck = this.layers.some((l) => l.spec.Role === 'neck');
  }

  private rebuildSceneGraph() {
    this.destroyAuxiliaryMeshes();
    this.refreshRoleFlags();
    this.contentRoot.removeChildren();
    this.wireframeRoot.removeChildren();

    const layers = this.layers;
    const headLayerIndex = layers.findIndex(
      (item) => item.spec.Id === this.document.Rig.Head.Layer,
    );
    const neckLayerIndex = layers.findIndex((item) => item.spec.Role === 'neck');
    const bangsLayerIndex = layers.findIndex((item) => item.spec.Role === 'bangs');
    const bangsLayer = bangsLayerIndex >= 0 ? layers[bangsLayerIndex] : undefined;
    const headRuntimeLayer = headLayerIndex >= 0 ? layers[headLayerIndex] : undefined;
    const neckRuntimeLayer = neckLayerIndex >= 0 ? layers[neckLayerIndex] : undefined;

    const createAlphaStencilMask = (src: RuntimeLayer): PIXI.Mesh<PIXI.MeshMaterial> => {
      const m = new PIXI.Mesh(
        src.displayMesh.geometry,
        new PIXI.MeshMaterial(src.texture, { program: getAlphaMaskProgram() }),
      );
      m.renderable = false;
      this.contentRoot.addChild(m);
      this.maskMeshes.push(m);
      return m;
    };

    // Build optional Dynamic Bangs Forehead Cast Shadow mesh (clipped strictly onto `head` stencil!).
    let bangsShadowMesh: PIXI.Mesh<PIXI.MeshMaterial> | null = null;
    if (bangsLayer && headRuntimeLayer) {
      bangsShadowMesh = new PIXI.Mesh(
        bangsLayer.displayMesh.geometry,
        new PIXI.MeshMaterial(bangsLayer.texture, {
          program: getShadowTintProgram(),
          tint: 0x8f5d54,
          alpha: 0.13,
        }),
      );
      bangsShadowMesh.alpha = 0.13;
      this.extraPassMeshes.push({
        source: bangsLayer,
        clipSource: headRuntimeLayer,
        mesh: bangsShadowMesh,
        alphaScale: 0.13,
        kind: 'bangsShadow',
      });
    }

    // Build Authentic Anime `透眉`/`透眼` passes — inserted immediately above `bangsLayer`
    // in authored draw order so accessories above bangs are never tinted through!
    const overBangsOverlays: PIXI.Mesh<PIXI.MeshMaterial>[] = [];
    let bangsMask: PIXI.Mesh<PIXI.MeshMaterial> | null = null;
    if (bangsLayer) {
      bangsMask = createAlphaStencilMask(bangsLayer);
      const overSpecs: { role: Leaf2DLayerSpec['Role']; alpha: number }[] = [
        { role: 'eyelidL', alpha: 0.22 },
        { role: 'eyelidR', alpha: 0.22 },
        { role: 'eyeClosedL', alpha: 0.24 },
        { role: 'eyeClosedR', alpha: 0.24 },
        { role: 'browL', alpha: 0.54 },
        { role: 'browR', alpha: 0.54 },
      ];
      for (const spec of overSpecs) {
        const srcIdx = layers.findIndex((l) => l.spec.Role === spec.role);
        // Only copy source art authored underneath bangs (which bangs can cover).
        if (srcIdx < 0 || srcIdx > bangsLayerIndex) continue;
        const src = layers[srcIdx];
        const overlay = new PIXI.Mesh(
          src.displayMesh.geometry,
          new PIXI.MeshMaterial(src.texture, { alpha: spec.alpha }),
        );
        overlay.mask = bangsMask;
        overBangsOverlays.push(overlay);
        this.extraPassMeshes.push({
          source: src,
          clipSource: bangsLayer,
          mesh: overlay,
          alphaScale: spec.alpha,
          kind: 'overBangs',
        });
      }
    }

    layers.forEach((layer, idx) => {
      this.contentRoot.addChild(layer.displayMesh);
      this.wireframeRoot.addChild(layer.wireframeMesh);

      if (neckLayerIndex >= 0 && idx === neckLayerIndex) {
        this.contentRoot.addChild(this.chinShadow);
      }

      if (idx === headLayerIndex) {
        if (neckLayerIndex < 0) this.contentRoot.addChild(this.chinShadow);
        if (bangsShadowMesh) this.contentRoot.addChild(bangsShadowMesh);
        this.contentRoot.addChild(this.blushL);
        this.contentRoot.addChild(this.blushR);
        this.contentRoot.addChild(this.mouthOverlay);
      }

      if (idx === bangsLayerIndex) {
        for (const overlay of overBangsOverlays) {
          this.contentRoot.addChild(overlay);
        }
      }
    });
    if (headLayerIndex < 0) {
      if (neckLayerIndex < 0) this.contentRoot.addChild(this.chinShadow);
      this.contentRoot.addChild(this.blushL);
      this.contentRoot.addChild(this.blushR);
      this.contentRoot.addChild(this.mouthOverlay);
    }

    // 1. Hardware Alpha-Cutout Stencil Masks for Jelly Eyes (`sclera` -> `iris` + `eyeHighlight`)!
    for (const [eyeRole, irisRole, hlRole] of [
      ['eyeL', 'irisL', 'eyeHighlightL'],
      ['eyeR', 'irisR', 'eyeHighlightR'],
    ] as const) {
      const eyeLayer = layers.find((l) => l.spec.Role === eyeRole);
      const irisLayer = layers.find((l) => l.spec.Role === irisRole);
      const hlLayer = layers.find((l) => l.spec.Role === hlRole);
      if (eyeLayer && (irisLayer || hlLayer)) {
        const maskMesh = createAlphaStencilMask(eyeLayer);
        if (irisLayer) {
          irisLayer.displayMesh.mask = maskMesh;
          this.clipParentByLayerId.set(irisLayer.spec.Id, eyeLayer);
        }
        if (hlLayer) {
          hlLayer.displayMesh.mask = maskMesh;
          this.clipParentByLayerId.set(hlLayer.spec.Id, eyeLayer);
        }
      }
    }

    // 2. Hardware Alpha-Cutout Stencil Mask for AIUEO Mouth (`mouthCavity` -> `mouthTongue` + `mouthTeeth`)!
    const mouthCavLayer = layers.find((l) => l.spec.Role === 'mouthCavity');
    if (mouthCavLayer) {
      const tongueLayer = layers.find((l) => l.spec.Role === 'mouthTongue');
      const teethLayer = layers.find((l) => l.spec.Role === 'mouthTeeth');
      if (tongueLayer || teethLayer) {
        const cavMask = createAlphaStencilMask(mouthCavLayer);
        if (tongueLayer) {
          tongueLayer.displayMesh.mask = cavMask;
          this.clipParentByLayerId.set(tongueLayer.spec.Id, mouthCavLayer);
        }
        if (teethLayer) {
          teethLayer.displayMesh.mask = cavMask;
          this.clipParentByLayerId.set(teethLayer.spec.Id, mouthCavLayer);
        }
      }
    }

    // 3. Hardware Alpha-Cutout Stencil Mask for Neck Shadow (`neck` or `head` -> `chinShadow`)!
    const neckMaskSource = neckRuntimeLayer ?? headRuntimeLayer;
    if (neckMaskSource) {
      this.chinShadow.mask = createAlphaStencilMask(neckMaskSource);
    }

    // 4. Hardware Alpha-Cutout Stencil Mask for Bangs Forehead Shadow (`head` -> `bangsShadowMesh`)!
    if (bangsShadowMesh && headRuntimeLayer) {
      bangsShadowMesh.mask = createAlphaStencilMask(headRuntimeLayer);
    }
  }

  private syncBlushTextures() {
    const nextL = this.document.Rig.Head.CheekL?.Color ?? '#ff7b94';
    const nextR = this.document.Rig.Head.CheekR?.Color ?? nextL;
    if (nextL === this.blushColorL && nextR === this.blushColorR) return;
    const oldL = this.blushTextureL;
    const oldR = this.blushTextureR;
    this.blushColorL = nextL;
    this.blushColorR = nextR;
    this.blushTextureL = createBlushTexture(nextL);
    this.blushTextureR = nextR === nextL ? this.blushTextureL : createBlushTexture(nextR);
    this.blushL.texture = this.blushTextureL;
    this.blushR.texture = this.blushTextureR;
    if (oldR !== oldL && oldR.baseTexture) oldR.destroy(true);
    if (oldL.baseTexture) oldL.destroy(true);
  }

  static async create(
    rawDoc: unknown,
    resolvedUrls: Map<string, string>,
    displayDocument?: unknown,
  ): Promise<Leaf2DModel> {
    const doc = parseLeaf2DDocument(rawDoc);
    const baseParams = leaf2DParametersFromDocument(doc);
    const parameters = describeParameters(baseParams, displayDocument);

    const imageCache = new Map<string, Promise<HTMLImageElement>>();
    const loadImage = (file: string) => {
      let pending = imageCache.get(file);
      if (!pending) {
        const url = resolvedUrls.get(file);
        if (!url) throw new Error(`Missing resolved texture URL for ${file}`);
        pending = decodeImage(url);
        imageCache.set(file, pending);
      }
      return pending;
    };

    const runtimeLayers: RuntimeLayer[] = [];
    try {
      for (const spec of doc.Layers) {
        const image = await loadImage(spec.File);
        const W = image.naturalWidth;
        const H = image.naturalHeight;
        const canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = H;
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        if (spec.Crop) {
          const [x0, y0, x1, y1] = spec.Crop;
          ctx.drawImage(image, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
        } else {
          ctx.drawImage(image, 0, 0);
        }
        if (spec.Erase) {
          for (const [x0, y0, x1, y1] of spec.Erase) {
            ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
          }
        }
        const rgba = ctx.getImageData(0, 0, W, H).data;
        const isFineFacial =
          spec.Role === 'nose' ||
          spec.Role === 'eyeL' ||
          spec.Role === 'eyeR' ||
          spec.Role === 'irisL' ||
          spec.Role === 'irisR' ||
          spec.Role === 'eyeHighlightL' ||
          spec.Role === 'eyeHighlightR' ||
          spec.Role === 'eyelidLowerL' ||
          spec.Role === 'eyelidLowerR' ||
          spec.Role === 'eyelidL' ||
          spec.Role === 'eyelidR' ||
          spec.Role === 'eyeClosedL' ||
          spec.Role === 'eyeClosedR' ||
          spec.Role === 'browL' ||
          spec.Role === 'browR' ||
          spec.Role === 'mouth' ||
          spec.Role === 'mouthCavity' ||
          spec.Role === 'mouthTongue' ||
          spec.Role === 'mouthTeeth' ||
          spec.Role === 'mouthOpen';
        const defaultStep = isFineFacial
          ? 4
          : spec.Role === 'head' ||
              spec.Role === 'neck' ||
              spec.Role === 'earL' ||
              spec.Role === 'earR'
            ? 6
            : spec.Role === 'bangs' ||
                spec.Role === 'hair' ||
                spec.Role === 'hairSideL' ||
                spec.Role === 'hairSideR' ||
                spec.Role === 'body'
              ? 8
              : 10;
        const mesh = buildLayerMesh(rgba, W, H, spec.Step ?? defaultStep);
        const positions = new Float32Array(mesh.rest.length);

        const texture = PIXI.Texture.from(canvas);
        texture.baseTexture.alphaMode = PIXI.ALPHA_MODES.UNPACK;
        texture.baseTexture.mipmap = PIXI.MIPMAP_MODES.ON;
        texture.baseTexture.scaleMode = PIXI.SCALE_MODES.LINEAR;
        texture.baseTexture.anisotropicLevel = 16;

        const geometry = new PIXI.MeshGeometry(
          positions as unknown as PIXI.IArrayBuffer,
          mesh.uv as unknown as PIXI.IArrayBuffer,
          mesh.triangles as unknown as PIXI.IArrayBuffer,
        );
        const material = new PIXI.MeshMaterial(texture, { alpha: spec.Opacity ?? 1 });
        const displayMesh = new PIXI.Mesh(geometry, material);
        displayMesh.visible = spec.Visible !== false;

        // Wireframe mesh shares the live position buffer!
        const wireGeometry = new PIXI.Geometry()
          .addAttribute('aVertexPosition', geometry.getBuffer('aVertexPosition'), 2)
          .addAttribute('aTextureCoord', geometry.getBuffer('aTextureCoord'), 2)
          .addIndex(mesh.lines as unknown as PIXI.IArrayBuffer);
        const wireMaterial = new PIXI.MeshMaterial(PIXI.Texture.WHITE, {
          tint: spec.Role === 'head' ? 0xf43f5e : 0x38bdf8,
          alpha: 0.22,
        });
        const wireframeMesh = new PIXI.Mesh(
          wireGeometry,
          wireMaterial,
          undefined,
          PIXI.DRAW_MODES.LINES,
        );
        wireframeMesh.alpha = 0.22;

        runtimeLayers.push({
          spec,
          mesh,
          positions,
          displayMesh,
          wireframeMesh,
          texture,
          baseOpacity: spec.Visible === false ? 0 : (spec.Opacity ?? 1),
        });
      }
      return new Leaf2DModel(doc, parameters, runtimeLayers);
    } catch (error) {
      for (const item of runtimeLayers) {
        item.displayMesh.destroy({ children: true });
        item.wireframeMesh.destroy({ children: true });
        item.texture.destroy(true);
      }
      throw error;
    }
  }

  get currentMotionId(): string {
    return this.playing?.id ?? '';
  }

  get isPlayingMotion(): boolean {
    return !!this.playing;
  }

  get isPlayingIdle(): boolean {
    return !!this.playing?.idle;
  }

  get hasHeldParameters(): boolean {
    return Object.keys(this.held).length > 0;
  }

  get isHoldingMotion(): boolean {
    return this.playing?.mode === 'hold';
  }

  get wireframeVisible(): boolean {
    return this.showMesh;
  }

  get totalVertices(): number {
    let total = 0;
    for (const layer of this.layers) total += layer.mesh.rest.length / 2;
    return total;
  }

  get totalTriangles(): number {
    let total = 0;
    for (const layer of this.layers) total += layer.mesh.triangles.length / 3;
    return total;
  }

  setWireframeVisible(visible: boolean) {
    this.showMesh = visible;
    this.wireframeRoot.visible = visible;
  }

  getPartSummaries(): Leaf2DPartSummary[] {
    return this.layers.map((layer) => {
      const opacity = this.userPartOpacities[layer.spec.Id] ?? layer.baseOpacity;
      return {
        id: layer.spec.Id,
        name: layer.spec.Name,
        role: layer.spec.Role,
        bone: layer.spec.Bone,
        visible: opacity > 0.001,
        opacity,
      };
    });
  }

  setPartOpacity(partId: string, opacity: number) {
    this.userPartOpacities[partId] = clamp(opacity, 0, 1);
  }

  /** Updates rig landmarks, layer transforms/order, or physics live (used by the Live2D Studio). */
  applyDocumentPatch(patch: Partial<Pick<Leaf2DDocument, 'Rig' | 'Layers' | 'Physics'>>) {
    let needsSceneRebuild = false;
    if (patch.Rig) {
      if (patch.Rig.Head.Layer !== this.document.Rig.Head.Layer) {
        needsSceneRebuild = true;
      }
      this.document.Rig = structuredClone(patch.Rig);
      this.syncBlushTextures();
    }
    if (patch.Physics) {
      this.document.Physics = structuredClone(patch.Physics);
      this.physics.updateSpecs(
        this.document.Physics.length ? this.document.Physics : DEFAULT_LEAF2D_PHYSICS,
      );
    }
    if (patch.Layers) {
      const runtimeById = new Map(this.layers.map((item) => [item.spec.Id, item]));
      const prevOrder = this.layers.map((item) => item.spec.Id);
      const reordered: RuntimeLayer[] = [];
      for (const updated of patch.Layers) {
        const existing = this.layerMap.get(updated.Id);
        const runtime = runtimeById.get(updated.Id);
        if (!existing || !runtime) continue;
        if (existing.Role !== updated.Role) {
          needsSceneRebuild = true;
        }
        existing.Name = updated.Name;
        existing.Scale = updated.Scale;
        existing.Rotation = updated.Rotation;
        existing.Anchor = [...updated.Anchor];
        existing.Position = [...updated.Position];
        existing.Depth = updated.Depth;
        existing.Bone = updated.Bone;
        existing.Role = updated.Role;
        existing.Visible = updated.Visible;
        existing.Opacity = updated.Opacity;
        existing.Sway = updated.Sway ? structuredClone(updated.Sway) : undefined;
        runtime.baseOpacity = existing.Visible === false ? 0 : (existing.Opacity ?? 1);
        runtime.displayMesh.visible = existing.Visible !== false;
        if (this.userPartOpacities[existing.Id] === undefined) {
          this.partOpacities[existing.Id] = runtime.baseOpacity;
        }
        reordered.push(runtime);
      }
      if (reordered.length === this.layers.length) {
        const orderChanged = reordered.some((item, idx) => item.spec.Id !== prevOrder[idx]);
        if (orderChanged) {
          this.layers.splice(0, this.layers.length, ...reordered);
          this.document.Layers = reordered.map((r) => r.spec);
          needsSceneRebuild = true;
        }
      }
    }
    if (needsSceneRebuild) {
      this.rebuildSceneGraph();
    }
    this.deformAndUpload();
  }

  playMotion(
    entry: Leaf2DMotionEntry,
    mode: 'once' | 'loop' | 'hold',
    idle: boolean,
    fadeOverride?: number,
  ) {
    const ids = new Set(
      (entry.data.Curves ?? []).filter((c) => c.Target === 'Parameter').map((c) => c.Id),
    );
    for (const c of entry.data.Curves ?? []) {
      if (c.Target === 'Model' && c.Id === 'EyeBlink') {
        EYE_BLINK_IDS.forEach((id) => ids.add(id));
      }
      if (c.Target === 'Model' && c.Id === 'LipSync') {
        LIP_SYNC_IDS.forEach((id) => ids.add(id));
      }
    }
    const fadeIn =
      fadeOverride ??
      (entry.definition?.FadeInTime !== undefined ? entry.definition.FadeInTime : undefined);
    const fadeOut =
      mode === 'hold'
        ? 0
        : (fadeOverride ??
          (entry.definition?.FadeOutTime !== undefined ? entry.definition.FadeOutTime : undefined));
    this.motions.start(entry.id, entry.data, {
      loop: mode === 'loop',
      fadeIn,
      fadeOut,
    });
    this.playing = { id: entry.id, mode, ids, idle };
  }

  stopMotion() {
    this.motions.stop();
    this.playing = undefined;
    this.held = {};
  }

  captureHeldParameters(): Record<string, number> {
    return { ...this.held };
  }

  restoreHeldParameters(saved: Record<string, number>) {
    this.held = {};
    for (const p of this.parameters) {
      const value = saved[p.id];
      if (Number.isFinite(value)) this.held[p.id] = clamp(value, p.min, p.max);
    }
  }

  setExpression(id: string, data: CubismExpressionJson, active: boolean, fadeSeconds?: number) {
    this.expressions.set(id, data, active, fadeSeconds);
    for (const p of data.Parameters ?? []) this.expressionIds.add(p.Id);
  }

  clearExpressions() {
    this.expressions.clear();
    this.expressionIds.clear();
  }

  /**
   * Advances animation, expressions, auto-blink, breathing, physics, and updates GPU vertex buffers.
   * Returns snapshot arrays matching AvatarStage's contract for Output Window sync and Recording.
   */
  update(options: {
    dtMs: number;
    values: Record<string, number>;
    incomingParts: Record<string, number>;
    settings?: Settings;
    passive: boolean;
    trackingLost: boolean;
    onMotionFinished?: () => void;
  }): {
    paramIds: string[];
    paramValues: Float32Array;
    partIds: string[];
    partValues: Float32Array;
  } {
    if (this.disposed) {
      return {
        paramIds: this.paramIds,
        paramValues: this.snapshotParams,
        partIds: this.partIds,
        partValues: this.snapshotParts,
      };
    }

    const dtSec = clamp((Number.isFinite(options.dtMs) ? options.dtMs : 0) / 1000, 0, 0.1);
    this.time += dtSec;

    // 1. Reset parameters & part opacities to model defaults.
    for (const p of this.parameters) this.values[p.id] = p.default;
    for (const layer of this.layers) {
      this.partOpacities[layer.spec.Id] =
        this.userPartOpacities[layer.spec.Id] ?? layer.baseOpacity;
    }

    if (options.passive) {
      for (const id in options.values) {
        const meta = this.paramMap.get(id);
        this.values[id] = meta ? clamp(options.values[id], meta.min, meta.max) : options.values[id];
      }
      for (const id in options.incomingParts) {
        this.partOpacities[id] = clamp(options.incomingParts[id], 0, 1);
      }
    } else {
      // 2. Motion playback.
      const motionFinished = this.motions.update(
        dtSec,
        this.values,
        this.partOpacities,
        this.paramMap,
        EYE_BLINK_IDS,
        LIP_SYNC_IDS,
      );

      // 3. Stackable expressions.
      const expressionRemoved = this.expressions.update(dtSec, this.values, this.paramMap);
      if (expressionRemoved) this.expressionIds = this.expressions.activeParameterIds();

      // 4. Held motion parameters & live face-tracking values (exact same precedence as Cubism path).
      for (const id in this.held) this.values[id] = this.held[id];
      for (const id in options.values) {
        if (
          (!this.playing ||
            (this.playing.idle && !options.trackingLost) ||
            !this.playing.ids.has(id)) &&
          !Object.hasOwn(this.held, id)
        ) {
          const meta = this.paramMap.get(id);
          this.values[id] = meta
            ? clamp(options.values[id], meta.min, meta.max)
            : options.values[id];
        }
      }

      if (motionFinished && this.playing) {
        if (this.playing.mode === 'hold') {
          for (const id of this.playing.ids) {
            if (Number.isFinite(this.values[id])) this.held[id] = this.values[id];
          }
        }
        this.playing = undefined;
        this.motions.stop();
        options.onMotionFinished?.();
      }

      // 5. Auto-blink (only on eyes not driven by tracking, motion, expression, or hold).
      if (options.settings?.autoBlink) {
        const blink = this.autoBlink.step(dtSec);
        for (const id of EYE_BLINK_IDS) {
          if (
            !Object.hasOwn(options.values, id) &&
            !this.playing?.ids.has(id) &&
            !this.expressionIds.has(id) &&
            !Object.hasOwn(this.held, id)
          ) {
            this.values[id] = blink;
          }
        }
      }

      // 6. Natural idle breathing when not controlled by tracking, motion, expression, or hold.
      if (
        !Object.hasOwn(options.values, 'ParamBreath') &&
        !this.playing?.ids.has('ParamBreath') &&
        !this.expressionIds.has('ParamBreath') &&
        !Object.hasOwn(this.held, 'ParamBreath')
      ) {
        this.values.ParamBreath = 0.5 + 0.5 * Math.sin((this.time * Math.PI * 2) / 3.6);
      }

      // 7. Secondary spring physics (hair, ribbons, clothing).
      const lockedByOverrideOrMotion = new Set<string>();
      for (const id in options.settings?.parameterOverrides ?? {}) lockedByOverrideOrMotion.add(id);
      if (this.playing && !this.playing.idle) {
        for (const id of this.playing.ids) lockedByOverrideOrMotion.add(id);
      }
      this.physics.evaluate(
        this.values,
        dtSec,
        options.settings
          ? {
              physicsStrength: options.settings.physicsStrength,
              physicsWind: options.settings.physicsWind,
              physicsFps: options.settings.physicsFps,
              physicsGroups: options.settings.physicsGroups,
            }
          : undefined,
        lockedByOverrideOrMotion,
      );

      // 8. Manual parameter overrides always win.
      for (const p of this.parameters) {
        const override = options.settings?.parameterOverrides[p.id];
        if (Number.isFinite(override)) {
          this.values[p.id] = clamp(override!, p.min, p.max);
        }
      }
    }

    // 9. Snapshot values for recording & independent output window.
    for (let i = 0; i < this.paramIds.length; i++) {
      this.snapshotParams[i] = this.values[this.paramIds[i]] ?? 0;
    }
    for (let i = 0; i < this.partIds.length; i++) {
      this.snapshotParts[i] = this.partOpacities[this.partIds[i]] ?? 1;
    }

    // 10. Deform meshes & update overlays.
    this.deformAndUpload();

    return {
      paramIds: this.paramIds,
      paramValues: this.snapshotParams,
      partIds: this.partIds,
      partValues: this.snapshotParts,
    };
  }

  private deformAndUpload() {
    const bones = computeBones(this.document, this.values, this.layerMap);
    const headLayer = this.layerMap.get(this.document.Rig.Head.Layer);
    const headSphere = this.document.Rig.Head.Sphere;
    const hairSphere = this.document.Rig.Hair?.Sphere ?? headSphere;

    for (const item of this.layers) {
      const spec = item.spec;
      const opacity = this.partOpacities[spec.Id] ?? item.baseOpacity;
      let effectiveOpacity = opacity;
      if (
        spec.Role === 'mouthOpen' ||
        spec.Role === 'mouthCavity' ||
        spec.Role === 'mouthTongue' ||
        spec.Role === 'mouthTeeth'
      ) {
        const mouthOpen = clamp(this.values.ParamMouthOpenY ?? 0, 0, 1);
        effectiveOpacity *= clamp((mouthOpen - 0.02) / 0.14, 0, 1);
      } else if (spec.Role === 'mouth' && this.hasMouthOpenLayer) {
        const mouthOpen = clamp(this.values.ParamMouthOpenY ?? 0, 0, 1);
        effectiveOpacity *= clamp((0.18 - mouthOpen) / 0.15, 0, 1);
      } else if (spec.Role === 'eyeClosedL') {
        const eyeOpen = clamp(this.values.ParamEyeLOpen ?? 1, 0, 1);
        effectiveOpacity *= clamp((0.26 - eyeOpen) / 0.18, 0, 1);
      } else if (spec.Role === 'eyeClosedR') {
        const eyeOpen = clamp(this.values.ParamEyeROpen ?? 1, 0, 1);
        effectiveOpacity *= clamp((0.26 - eyeOpen) / 0.18, 0, 1);
      } else if ((spec.Role === 'eyelidL' || spec.Role === 'eyelidLowerL') && this.hasClosedEyeL) {
        const eyeOpen = clamp(this.values.ParamEyeLOpen ?? 1, 0, 1);
        effectiveOpacity *= clamp((eyeOpen - 0.08) / 0.18, 0, 1);
      } else if ((spec.Role === 'eyelidR' || spec.Role === 'eyelidLowerR') && this.hasClosedEyeR) {
        const eyeOpen = clamp(this.values.ParamEyeROpen ?? 1, 0, 1);
        effectiveOpacity *= clamp((eyeOpen - 0.08) / 0.18, 0, 1);
      } else if (
        (spec.Role === 'eyeL' || spec.Role === 'irisL' || spec.Role === 'eyeHighlightL') &&
        (this.hasEyelidL || this.hasClosedEyeL)
      ) {
        const eyeOpen = clamp(this.values.ParamEyeLOpen ?? 1, 0, 1);
        const low = this.hasClosedEyeL ? 0.12 : 0.03;
        effectiveOpacity *= clamp((eyeOpen - low) / 0.12, 0, 1);
      } else if (
        (spec.Role === 'eyeR' || spec.Role === 'irisR' || spec.Role === 'eyeHighlightR') &&
        (this.hasEyelidR || this.hasClosedEyeR)
      ) {
        const eyeOpen = clamp(this.values.ParamEyeROpen ?? 1, 0, 1);
        const low = this.hasClosedEyeR ? 0.12 : 0.03;
        effectiveOpacity *= clamp((eyeOpen - low) / 0.12, 0, 1);
      } else if (spec.Role === 'blush') {
        effectiveOpacity *= clamp(this.values.ParamCheek ?? 0, 0, 1);
      }

      const clipParent = this.clipParentByLayerId.get(spec.Id);
      if (clipParent) {
        const parentOpacity = this.partOpacities[clipParent.spec.Id] ?? clipParent.baseOpacity;
        if (parentOpacity <= 0.001) {
          effectiveOpacity = 0;
        }
      }

      item.displayMesh.visible = effectiveOpacity > 0.001;
      // Set `displayMesh.alpha` (NOT only `shader.alpha`) because PixiJS `_renderDefault` overwrites
      // `shader.alpha` with `worldAlpha` on every unbatched mesh draw!
      item.displayMesh.alpha = effectiveOpacity;
      item.displayMesh.shader.alpha = effectiveOpacity;
      item.wireframeMesh.visible = this.showMesh && item.displayMesh.visible;
      if (!item.displayMesh.visible) continue;

      const mat = Mat2D.mul(bones[spec.Bone] ?? bones.root, layerMatrix(spec));
      const headParallaxRatio =
        headLayer && spec.Scale > 0 && hairSphere.Radius[0] > 0
          ? (headLayer.Scale * headSphere.Radius[0]) / (spec.Scale * hairSphere.Radius[0])
          : 1;

      deformLayerVertices(item.mesh.rest, item.positions, {
        doc: this.document,
        layer: spec,
        layerMap: this.layerMap,
        bones,
        params: this.values,
        matrix: mat,
        headParallaxRatio,
      });
      item.displayMesh.verticesBuffer.update();
    }

    // Sync translucent anime over-bangs (`透眉`/`透眼`) & dynamic bangs forehead shadow passes.
    const angleXNow = this.values.ParamAngleX ?? 0;
    const angleYNow = this.values.ParamAngleY ?? 0;
    const headAlphaNow = headLayer ? (this.partOpacities[headLayer.Id] ?? 1) : 1;
    for (const extra of this.extraPassMeshes) {
      const srcVis = extra.source.displayMesh.visible;
      const srcAlpha = extra.source.displayMesh.alpha;
      const clipVis = extra.clipSource ? extra.clipSource.displayMesh.visible : true;
      const clipAlpha = extra.clipSource ? extra.clipSource.displayMesh.alpha : 1;
      if (extra.kind === 'bangsShadow') {
        const nextAlpha = srcAlpha * headAlphaNow * extra.alphaScale;
        extra.mesh.visible = srcVis && clipVis && headAlphaNow > 0.05 && nextAlpha > 0.005;
        extra.mesh.alpha = nextAlpha;
        extra.mesh.shader.alpha = nextAlpha;
        extra.mesh.position.set(
          -angleXNow * 0.12 * (headLayer?.Scale ?? 1),
          (5.5 + angleYNow * 0.08) * (headLayer?.Scale ?? 1),
        );
      } else {
        const nextAlpha = srcAlpha * clipAlpha * extra.alphaScale;
        extra.mesh.visible = srcVis && clipVis && nextAlpha > 0.005;
        extra.mesh.alpha = nextAlpha;
        extra.mesh.shader.alpha = nextAlpha;
      }
    }

    if (headLayer) {
      this.updateProceduralOverlays(headLayer, bones);
    }
  }

  private updateProceduralOverlays(
    headLayer: Leaf2DLayerSpec,
    bones: ReturnType<typeof computeBones>,
  ) {
    const headRig = this.document.Rig.Head;
    const headOpacity = this.partOpacities[headLayer.Id] ?? 1;
    // Derive exact overlay rotation from the posed head bone * layer transform matrix (not raw
    // unscaled ParamAngleZ + ParamBodyAngleZ, which over-rotates relative to the head bone!).
    const headOverlayMat = Mat2D.mul(bones[headLayer.Bone] ?? bones.head, layerMatrix(headLayer));
    const totalRotRad = Math.atan2(headOverlayMat[1], headOverlayMat[0]);

    // 0. Dynamic Chin-Cast Neck Shadow (hardware-clipped onto `neck` silhouette!).
    const neckLayer = this.layers.find((l) => l.spec.Role === 'neck');
    const neckOpacity = neckLayer
      ? (this.partOpacities[neckLayer.spec.Id] ?? neckLayer.baseOpacity)
      : headOpacity;
    const neckPt = this.document.Rig.Neck.Point;
    const angleX = this.values.ParamAngleX ?? 0;
    const angleY = this.values.ParamAngleY ?? 0;
    const turnIntensity = clamp((Math.abs(angleX) + Math.abs(angleY)) / 24, 0, 1);
    if (
      headOpacity > 0.05 &&
      neckOpacity > 0.01 &&
      (this.hasSeparateNeck || turnIntensity > 0.04 || angleY < -1)
    ) {
      const chinY = headRig.NeckFade[0];
      const shadowPt = transformHeadPointToScene(
        neckPt[0] + angleX * 0.14,
        chinY + Math.max(2, headRig.Sphere.Radius[1] * 0.02),
        this.document,
        headLayer,
        bones,
        this.values,
      );
      this.chinShadow.visible = true;
      this.chinShadow.position.set(shadowPt[0], shadowPt[1]);
      this.chinShadow.width =
        headRig.Sphere.Radius[0] * (this.hasSeparateNeck ? 0.62 : 0.42) * headLayer.Scale;
      this.chinShadow.height = headRig.Sphere.Radius[1] * 0.2 * headLayer.Scale;
      this.chinShadow.rotation = totalRotRad;
      const pitchBoost = angleY < 0 ? clamp(-angleY / 22, 0, 0.45) : 0;
      const baseAlpha = this.hasSeparateNeck ? 0.2 : 0;
      this.chinShadow.alpha =
        clamp(baseAlpha + turnIntensity * 0.3 + pitchBoost * 0.42, 0, 0.56) *
        headOpacity *
        neckOpacity;
    } else {
      this.chinShadow.visible = false;
    }

    // 1. Soft GPU Cheek Blush (only when no dedicated blush PNG layer exists).
    const hasBlushLayer = this.layers.some((l) => l.spec.Role === 'blush');
    const cheek = clamp(this.values.ParamCheek ?? 0, 0, 1);
    if (!hasBlushLayer && cheek > 0.005 && headOpacity > 0.01) {
      const eyeL = headRig.EyeL;
      const eyeR = headRig.EyeR;
      const cheekL = headRig.CheekL ?? {
        Center: [eyeL.Center[0] - eyeL.Radius[0] * 0.12, eyeL.Center[1] + eyeL.Radius[1] * 1.42],
        Radius: [eyeL.Radius[0] * 0.72, eyeL.Radius[1] * 0.62],
      };
      const cheekR = headRig.CheekR ?? {
        Center: [eyeR.Center[0] + eyeR.Radius[0] * 0.12, eyeR.Center[1] + eyeR.Radius[1] * 1.42],
        Radius: [eyeR.Radius[0] * 0.72, eyeR.Radius[1] * 0.62],
      };
      const pL = transformHeadPointToScene(
        cheekL.Center[0],
        cheekL.Center[1],
        this.document,
        headLayer,
        bones,
        this.values,
      );
      const pR = transformHeadPointToScene(
        cheekR.Center[0],
        cheekR.Center[1],
        this.document,
        headLayer,
        bones,
        this.values,
      );
      this.blushL.visible = true;
      this.blushR.visible = true;
      this.blushL.position.set(pL[0], pL[1]);
      this.blushR.position.set(pR[0], pR[1]);
      this.blushL.width = cheekL.Radius[0] * 2.2 * headLayer.Scale;
      this.blushL.height = cheekL.Radius[1] * 2.2 * headLayer.Scale;
      this.blushR.width = cheekR.Radius[0] * 2.2 * headLayer.Scale;
      this.blushR.height = cheekR.Radius[1] * 2.2 * headLayer.Scale;
      this.blushL.rotation = totalRotRad;
      this.blushR.rotation = totalRotRad;
      this.blushL.alpha = cheek * 0.72 * headOpacity;
      this.blushR.alpha = cheek * 0.72 * headOpacity;
    } else {
      this.blushL.visible = false;
      this.blushR.visible = false;
    }

    // 2. Procedural Anime Open Mouth Overlay (when mode is 'procedural' and mouth opens).
    const mouth = headRig.Mouth;
    const mouthOpen = clamp(this.values.ParamMouthOpenY ?? 0, 0, 1);
    if (
      mouth.Mode !== 'squash' &&
      mouth.Mode !== 'layer' &&
      !this.hasMouthOpenLayer &&
      mouthOpen > 0.035 &&
      headOpacity > 0.01
    ) {
      const mouthForm = clamp(this.values.ParamMouthForm ?? 0, -1, 1);
      const mouthX = clamp(this.values.ParamMouthX ?? 0, -1, 1);
      const p = transformHeadPointToScene(
        mouth.Center[0] + mouthX * mouth.Radius[0] * 0.22,
        mouth.Center[1] + mouthOpen * mouth.Radius[1] * 0.16,
        this.document,
        headLayer,
        bones,
        this.values,
      );

      // Perspective foreshortening when head turns horizontally.
      const yawCos = Math.cos((((this.values.ParamAngleX ?? 0) * Math.PI) / 180) * 0.65);
      const oShape = clamp(-mouthForm, 0, 1) * clamp((mouthOpen - 0.25) / 0.5, 0, 1);
      const rx =
        mouth.Radius[0] *
        headLayer.Scale *
        (0.76 + mouthForm * 0.22 + mouthOpen * 0.08 - oShape * 0.12) *
        Math.max(0.65, yawCos);
      const ry = mouth.Radius[1] * headLayer.Scale * (0.14 + mouthOpen * 0.88 + oShape * 0.28);

      const interior = parseHexColor(mouth.InteriorColor, 0x8b3545);
      const tongue = parseHexColor(mouth.TongueColor, 0xe87f8f);
      const lip = parseHexColor(mouth.LipColor, 0x5c3735);
      const alpha = clamp((mouthOpen - 0.035) / 0.12, 0, 1) * headOpacity;

      const g = this.mouthOverlay;
      g.visible = true;
      g.clear();
      g.position.set(p[0], p[1]);
      g.rotation = totalRotRad + ((mouth.Rotation ?? 0) * Math.PI) / 180;
      g.alpha = alpha;

      // Top lip curves down slightly for a pout, up at corners for a happy smile!
      const cornerY = -mouthForm * ry * 0.32 - ry * 0.18;
      const topMidY = -ry * (0.58 - mouthForm * 0.12);
      const botMidY = ry * (0.92 + mouthOpen * 0.12);

      // Mouth interior cavity.
      g.beginFill(interior, 1);
      g.moveTo(-rx, cornerY);
      g.quadraticCurveTo(0, topMidY, rx, cornerY);
      g.bezierCurveTo(rx * 0.92, botMidY * 0.82, rx * 0.48, botMidY, 0, botMidY);
      g.bezierCurveTo(-rx * 0.48, botMidY, -rx * 0.92, botMidY * 0.82, -rx, cornerY);
      g.endFill();

      // Soft pink tongue inside the lower half when mouth opens moderately wide.
      if (mouthOpen > 0.2) {
        const tRx = rx * 0.62;
        const tTop = botMidY - ry * 0.52 * clamp((mouthOpen - 0.15) / 0.5, 0.35, 1);
        g.beginFill(tongue, 0.92);
        g.moveTo(-tRx, botMidY * 0.72);
        g.quadraticCurveTo(0, tTop, tRx, botMidY * 0.72);
        g.quadraticCurveTo(0, botMidY * 0.98, -tRx, botMidY * 0.72);
        g.endFill();
      }

      // Subtle clean upper teeth gleam when smiling and speaking.
      if (mouthOpen > 0.18 && mouthForm > -0.25) {
        const teethAlpha = clamp((mouthForm + 0.35) * 0.85, 0.25, 0.92);
        const teethRx = rx * 0.66;
        const teethBot = topMidY + Math.min(ry * 0.32, 4.5 * headLayer.Scale);
        g.beginFill(0xfffaf6, teethAlpha);
        g.moveTo(-teethRx, cornerY * 0.45 + topMidY * 0.55);
        g.quadraticCurveTo(0, topMidY + 0.5, teethRx, cornerY * 0.45 + topMidY * 0.55);
        g.quadraticCurveTo(0, teethBot, -teethRx, cornerY * 0.45 + topMidY * 0.55);
        g.endFill();
      }

      // Crisp anime upper & lower lip contour.
      const strokeW = Math.max(1.4, 2.2 * headLayer.Scale);
      g.lineStyle(strokeW, lip, 0.92);
      g.moveTo(-rx, cornerY);
      g.quadraticCurveTo(0, topMidY, rx, cornerY);
      g.lineStyle(strokeW * 0.75, lip, 0.7);
      g.moveTo(-rx * 0.78, cornerY + ry * 0.25);
      g.quadraticCurveTo(0, botMidY + strokeW * 0.2, rx * 0.78, cornerY + ry * 0.25);
    } else {
      this.mouthOverlay.visible = false;
    }
  }

  destroy() {
    if (this.disposed) return;
    this.disposed = true;
    this.destroyAuxiliaryMeshes();
    for (const item of this.layers) {
      if (!item.displayMesh.destroyed) item.displayMesh.destroy({ children: true });
      if (!item.wireframeMesh.destroyed) item.wireframeMesh.destroy({ children: true });
      if (item.texture.baseTexture) item.texture.destroy(true);
    }
    if (!this.blushL.destroyed) this.blushL.destroy();
    if (!this.blushR.destroyed) this.blushR.destroy();
    if (this.blushTextureR !== this.blushTextureL && this.blushTextureR.baseTexture) {
      this.blushTextureR.destroy(true);
    }
    if (this.blushTextureL.baseTexture) this.blushTextureL.destroy(true);
    if (!this.chinShadow.destroyed) this.chinShadow.destroy();
    if (this.chinShadowTexture.baseTexture) this.chinShadowTexture.destroy(true);
    if (!this.mouthOverlay.destroyed) this.mouthOverlay.destroy();
    if (!this.contentRoot.destroyed) this.contentRoot.destroy();
    if (!this.wireframeRoot.destroyed) this.wireframeRoot.destroy();
    if (!this.container.destroyed) this.container.destroy();
  }
}
