import { useEffect, useMemo, useRef, useState } from 'react';
import * as PIXI from 'pixi.js';
import {
  Leaf2DModel,
  type CubismExpressionJson,
  type CubismMotionJson,
  type Leaf2DDocument,
  type Leaf2DLayerSpec,
  type Leaf2DPackage,
  type Leaf2DRigSpec,
  type Vec2,
} from './leaf2d';
import { defaults, FaceMapper, type Face, type Mapping, type Settings } from './state';
import type { LiveTrackingSample } from './studio';
import { t } from './i18n';

export type StudioDriveMode = 'mouse' | 'tracking' | 'manual';
export type StudioBackdrop = 'sage' | 'checker' | 'light' | 'dark';

const EMPTY_STUDIO_MAPPINGS: Record<string, Mapping> = {};

export type StudioManualParams = {
  ParamAngleX: number;
  ParamAngleY: number;
  ParamAngleZ: number;
  ParamBodyAngleX: number;
  ParamEyeLOpen: number;
  ParamEyeROpen: number;
  ParamEyeBallX: number;
  ParamEyeBallY: number;
  ParamMouthOpenY: number;
  ParamMouthForm: number;
  ParamCheek: number;
  ParamBreath: number;
  wind: number;
};

export const DEFAULT_STUDIO_PARAMS: StudioManualParams = {
  ParamAngleX: 0,
  ParamAngleY: 0,
  ParamAngleZ: 0,
  ParamBodyAngleX: 0,
  ParamEyeLOpen: 1,
  ParamEyeROpen: 1,
  ParamEyeBallX: 0,
  ParamEyeBallY: 0,
  ParamMouthOpenY: 0,
  ParamMouthForm: 0,
  ParamCheek: 0,
  ParamBreath: 0.4,
  wind: 0,
};

export type StudioMotionCommand = {
  id: string;
  file: string;
  mode: 'once' | 'loop';
  nonce: number;
} | null;

export type StudioMeshStats = {
  vertices: number;
  triangles: number;
};

type LandmarkPinId = 'eyeL' | 'eyeR' | 'mouth' | 'neck' | 'waist';

function layerPointToScene(layer: Leaf2DLayerSpec, pt: Vec2): Vec2 {
  const dx = (pt[0] - layer.Anchor[0]) * layer.Scale;
  const dy = (pt[1] - layer.Anchor[1]) * layer.Scale;
  const rad = ((layer.Rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [layer.Position[0] + dx * cos - dy * sin, layer.Position[1] + dx * sin + dy * cos];
}

function scenePointToLayer(layer: Leaf2DLayerSpec, pt: Vec2): Vec2 {
  const dx = pt[0] - layer.Position[0];
  const dy = pt[1] - layer.Position[1];
  const rad = -((layer.Rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const s = Math.max(layer.Scale, 1e-4);
  return [layer.Anchor[0] + (dx * cos - dy * sin) / s, layer.Anchor[1] + (dx * sin + dy * cos) / s];
}

export function Live2DStudioCanvas({
  pkg,
  structuralVersion,
  doc,
  driveMode,
  manualParams,
  readLiveTracking,
  draftNeutral,
  targetModelPath,
  wireframe,
  showRig,
  backdrop,
  zoom,
  pan,
  onZoomChange,
  onPanChange,
  talkSim,
  showcaseMode = false,
  autoBlink,
  autoBreath,
  activeExpressions,
  motionCommand,
  onMotionEnded,
  onStats,
  onRigChange,
}: {
  pkg: Leaf2DPackage;
  /** Increment when layer images/count/mesh step change so PIXI rebuilds textures & geometry. */
  structuralVersion: number;
  doc: Leaf2DDocument;
  driveMode: StudioDriveMode;
  manualParams: StudioManualParams;
  readLiveTracking?: () => LiveTrackingSample | null;
  draftNeutral?: Settings['neutral'];
  targetModelPath?: string | null;
  wireframe: boolean;
  showRig: boolean;
  backdrop: StudioBackdrop;
  zoom: number;
  pan: Vec2;
  onZoomChange: (zoom: number) => void;
  onPanChange: (pan: Vec2) => void;
  talkSim: boolean;
  showcaseMode?: boolean;
  autoBlink: boolean;
  autoBreath: boolean;
  activeExpressions: Set<string>;
  motionCommand: StudioMotionCommand;
  onMotionEnded: () => void;
  onStats: (stats: StudioMeshStats) => void;
  onRigChange: (rig: Leaf2DRigSpec) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<Leaf2DModel | null>(null);
  const appRef = useRef<PIXI.Application | null>(null);
  const pointerRef = useRef<{ nx: number; ny: number }>({ nx: 0, ny: 0 });
  const dragPinRef = useRef<LandmarkPinId | null>(null);
  const dragPanRef = useRef<{ id: number; startX: number; startY: number; origPan: Vec2 } | null>(
    null,
  );
  const [boxSize, setBoxSize] = useState({ width: 560, height: 560 });
  const [appReady, setAppReady] = useState(0);

  // Live refs read by the 60 FPS ticker without tearing down the WebGL context.
  const stateRef = useRef({
    driveMode,
    manualParams,
    readLiveTracking,
    draftNeutral,
    targetModelPath,
    talkSim,
    showcaseMode,
    autoBlink,
    autoBreath,
    zoom,
    pan,
    wireframe,
    onMotionEnded,
    activeExpressions,
  });
  stateRef.current = {
    driveMode,
    manualParams,
    readLiveTracking,
    draftNeutral,
    targetModelPath,
    talkSim,
    showcaseMode,
    autoBlink,
    autoBreath,
    zoom,
    pan,
    wireframe,
    onMotionEnded,
    activeExpressions,
  };

  // Track container dimensions & own a dedicated fresh PIXI.Application canvas (immune to React StrictMode reuse!).
  useEffect(() => {
    const host = hostRef.current;
    const canvasHost = canvasHostRef.current;
    if (!host || !canvasHost) return;

    const rect = host.getBoundingClientRect();
    const width = Math.max(320, Math.round(rect.width));
    const height = Math.max(320, Math.round(rect.height));
    setBoxSize({ width, height });

    let app: PIXI.Application;
    try {
      app = new PIXI.Application({
        width,
        height,
        backgroundAlpha: 0,
        antialias: true,
        autoStart: false,
        resolution: Math.min(window.devicePixelRatio || 1, 2),
        autoDensity: true,
        preserveDrawingBuffer: true,
      });
    } catch {
      return;
    }
    app.view.className = 'absolute inset-0 block h-full w-full';
    canvasHost.replaceChildren(app.view);
    appRef.current = app;
    setAppReady((n) => n + 1);

    const ro = new ResizeObserver(() => {
      if (!appRef.current || !app.renderer) return;
      const r = host.getBoundingClientRect();
      if (r.width > 10 && r.height > 10) {
        setBoxSize({ width: r.width, height: r.height });
        app.renderer.resize(Math.round(r.width), Math.round(r.height));
      }
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      appRef.current = null;
      const activeModel = modelRef.current;
      modelRef.current = null;
      if (activeModel) {
        if (app.stage && activeModel.container.parent === app.stage) {
          app.stage.removeChild(activeModel.container);
        }
        activeModel.destroy();
      }
      try {
        app.destroy(true, { children: false, texture: false, baseTexture: false });
      } catch {
        // Ignore WebGL context already lost on teardown.
      }
    };
  }, []);

  // Build / rebuild Leaf2DModel on structural changes using the persistent WebGL app.
  useEffect(() => {
    const app = appRef.current;
    if (!app || appReady === 0) return;

    let cancelled = false;
    const blobUrls: string[] = [];
    const resolved = new Map<string, string>();
    for (const [rel, bytes] of pkg.files.entries()) {
      const mime = rel.toLowerCase().endsWith('.png')
        ? 'image/png'
        : rel.toLowerCase().endsWith('.json')
          ? 'application/json'
          : 'application/octet-stream';
      const url = URL.createObjectURL(
        new Blob(
          [
            bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            ) as ArrayBuffer,
          ],
          { type: mime },
        ),
      );
      blobUrls.push(url);
      resolved.set(rel, url);
    }

    let raf = 0;
    let lastTime = performance.now();
    let talkPhase = 0;
    let showcaseSec = 0;
    let wasShowcase = false;
    let wasTracking = false;
    let lastNeutral: Face | null = null;
    const faceMapper = new FaceMapper();
    let smoothNx = 0;
    let smoothNy = 0;
    let loadedModel: Leaf2DModel | null = null;

    const easePulse = (
      t: number,
      start: number,
      peakStart: number,
      peakEnd: number,
      end: number,
    ) => {
      if (t <= start || t >= end) return 0;
      if (t < peakStart) {
        const u = (t - start) / Math.max(1e-4, peakStart - start);
        return u * u * (3 - 2 * u);
      }
      if (t > peakEnd) {
        const u = (end - t) / Math.max(1e-4, end - peakEnd);
        return u * u * (3 - 2 * u);
      }
      return 1;
    };

    const previewSettings = structuredClone(defaults);
    previewSettings.physicsStrength = 1;
    previewSettings.physicsFps = 0;

    const fitModel = (model: Leaf2DModel) => {
      const w = app.screen.width;
      const h = app.screen.height;
      const baseScale = Math.min((w * 0.86) / model.width, (h * 0.88) / model.height);
      const scale = baseScale * stateRef.current.zoom;
      model.container.scale.set(scale);
      model.container.position.set(
        w / 2 + stateRef.current.pan[0],
        h / 2 + stateRef.current.pan[1],
      );
    };

    const load = async () => {
      try {
        let displayDoc: unknown;
        const cdiFile = doc.FileReferences?.DisplayInfo;
        if (cdiFile && pkg.files.has(cdiFile)) {
          displayDoc = JSON.parse(new TextDecoder().decode(pkg.files.get(cdiFile)!));
        }
        const model = await Leaf2DModel.create(doc, resolved, displayDoc);
        if (cancelled || !appRef.current || !app.stage) {
          model.destroy();
          return;
        }
        loadedModel = model;
        modelRef.current = model;
        model.setWireframeVisible(stateRef.current.wireframe);
        fitModel(model);
        app.stage.removeChildren();
        app.stage.addChild(model.container);
        onStats({ vertices: model.totalVertices, triangles: model.totalTriangles });

        // Re-apply currently active expressions right after structural rebuild.
        const decoder = new TextDecoder();
        for (const ref of doc.FileReferences?.Expressions ?? []) {
          if (!stateRef.current.activeExpressions.has(ref.Name)) continue;
          const bytes = pkg.files.get(ref.File);
          if (!bytes) continue;
          try {
            const data = JSON.parse(decoder.decode(bytes)) as CubismExpressionJson;
            model.setExpression(ref.Name, data, true, 0);
          } catch {
            // Ignore malformed expression file.
          }
        }

        const tick = (now: number) => {
          if (cancelled || !loadedModel || !appRef.current) return;
          const dt = Math.min(64, Math.max(1, now - lastTime));
          lastTime = now;
          const st = stateRef.current;
          fitModel(loadedModel);

          const values: Record<string, number> = {};
          let showcaseWind = 0;
          let trackingLost = false;
          let allowAutoBlink = st.autoBlink && st.driveMode === 'mouse' && !st.showcaseMode;
          if (st.showcaseMode) {
            wasTracking = false;
            if (!wasShowcase) {
              showcaseSec = 0;
              wasShowcase = true;
            } else {
              showcaseSec = (showcaseSec + dt / 1000) % 12;
            }
            const t = showcaseSec;
            // Choreographed 12-second Live2D studio reel:
            // 0.0-2.4s 3/4 turn left | 2.4-4.8s 3/4 turn right + breeze | 4.8-6.8s look up & down
            // 6.8-8.6s wink + closed-eye smile + jelly bounce | 8.6-10.8s A/I/U/E/O speech | 10.8-12.0s settle
            const turnLeft = easePulse(t, 0.15, 1.0, 1.8, 2.55);
            const turnRight = easePulse(t, 2.35, 3.25, 4.1, 4.95);
            const lookUp = easePulse(t, 4.75, 5.3, 5.65, 6.05);
            const lookDown = easePulse(t, 5.85, 6.25, 6.5, 6.95);
            const wink = easePulse(t, 6.85, 7.12, 7.36, 7.62);
            const closedSmile = easePulse(t, 7.62, 7.88, 8.22, 8.55);
            const speakEnv = easePulse(t, 8.55, 8.85, 10.45, 10.85);
            const windSweep =
              easePulse(t, 2.6, 3.4, 4.4, 5.2) + easePulse(t, 10.5, 10.95, 11.4, 11.95) * 0.85;

            const talkTilt = speakEnv * Math.sin(t * 4.2) * 3.5;
            const talkNod = speakEnv * Math.sin(t * 7.4) * 2.2;
            // Clamped strictly inside natural human ranges (|AngleX|<=17, |AngleY|<=12, |AngleZ|<=6).
            values.ParamAngleX = -17 * turnLeft + 17 * turnRight + talkTilt;
            values.ParamAngleY = 12 * lookUp - 11 * lookDown + talkNod + closedSmile * 2.5;
            values.ParamAngleZ =
              -5.5 * turnLeft + 5.5 * turnRight + 4 * wink - 2.5 * closedSmile + talkTilt * 0.35;
            values.ParamBodyAngleX = -4 * turnLeft + 4 * turnRight + talkTilt * 0.2;
            values.ParamBodyAngleZ = -2 * turnLeft + 2 * turnRight;

            // Expressive eye gaze & blink + artist-drawn closed arcs.
            values.ParamEyeBallX =
              0.35 * turnLeft - 0.35 * turnRight + speakEnv * Math.sin(t * 2.6) * 0.28;
            values.ParamEyeBallY = 0.42 * lookUp - 0.4 * lookDown;
            values.ParamEyeLOpen = Math.max(0, 1 - Math.max(wink, closedSmile));
            values.ParamEyeROpen = Math.max(0, 1 - closedSmile);
            values.ParamEyeLSmile = Math.max(wink * 0.85, closedSmile * 0.92);
            values.ParamEyeRSmile = closedSmile * 0.92;
            values.ParamBrowLY = 0.38 * lookUp - 0.2 * lookDown + 0.25 * wink + 0.2 * speakEnv;
            values.ParamBrowRY = 0.38 * lookUp - 0.2 * lookDown + 0.2 * speakEnv;

            // Vowel lip-sync sequence cycling A (+0.8) -> O (-0.85) -> E (+0.45).
            const speakOpen =
              speakEnv *
              Math.max(
                0.08,
                Math.min(0.88, 0.46 + 0.3 * Math.sin(t * 10.5) + 0.16 * Math.sin(t * 17.3 + 0.7)),
              );
            const vowelPhase = Math.sin((t - 8.55) * 3.1);
            values.ParamMouthOpenY = speakOpen;
            values.ParamMouthForm =
              speakEnv > 0.05
                ? vowelPhase * 0.85
                : Math.max(0.32 * (turnLeft + turnRight), 0.72 * Math.max(wink, closedSmile));
            values.ParamCheek = Math.max(0.25 * wink, 0.72 * closedSmile, 0.32 * speakEnv);
            showcaseWind = Math.min(0.8, windSweep * 0.7);
          } else {
            wasShowcase = false;
            if (st.driveMode === 'mouse') {
              wasTracking = false;
              const alpha = 1 - Math.exp(-dt / 135);
              smoothNx += (pointerRef.current.nx - smoothNx) * alpha;
              smoothNy += (pointerRef.current.ny - smoothNy) * alpha;
              // Softened center-weighted response so mouse tracking feels calm, refined, and controllable!
              const easeNx = smoothNx * (0.72 + 0.28 * Math.abs(smoothNx));
              const easeNy = smoothNy * (0.72 + 0.28 * Math.abs(smoothNy));
              const idleWeight = Math.max(0, 1 - Math.hypot(smoothNx, smoothNy) / 0.35);
              const breathNod = st.autoBreath
                ? Math.sin(now * 0.0022 - 0.65) * 0.75 * idleWeight
                : 0;
              const idleSway = Math.sin(now * 0.00125) * 0.65 * idleWeight;
              const microGazeX = Math.sin(now * 0.00095) * 0.09 * idleWeight;
              const microGazeY = Math.sin(now * 0.00145 + 1.1) * 0.05 * idleWeight;

              values.ParamAngleX = easeNx * 15.5 + idleSway * 1.1;
              values.ParamAngleY = -easeNy * 10.5 + breathNod;
              values.ParamAngleZ = easeNx * 4.5 + idleSway * 0.75;
              values.ParamBodyAngleX = easeNx * 3.2 + idleSway * 0.25;
              values.ParamBodyAngleZ = easeNx * 1.6 + idleSway * 0.15;
              values.ParamEyeBallX = easeNx * 0.68 + microGazeX;
              values.ParamEyeBallY = -easeNy * 0.46 + microGazeY;
              if (!st.autoBreath) values.ParamBreath = 0.4;
            } else if (st.driveMode === 'tracking') {
              const sample = st.readLiveTracking?.();
              const activeTrack =
                sample && (sample.tracking === 'running' || sample.tracking === 'paused');
              const activeAudioOnly =
                sample && !activeTrack && sample.audioActive && sample.face != null;
              const targetProfile =
                sample && st.targetModelPath
                  ? st.targetModelPath === sample.settings.modelPath
                    ? sample.settings
                    : sample.settings.profiles[st.targetModelPath]
                  : undefined;
              const effectiveNeutral =
                st.draftNeutral !== undefined
                  ? st.draftNeutral
                  : targetProfile
                    ? targetProfile.neutral
                    : (sample?.settings.neutral ?? null);
              if (!wasTracking || effectiveNeutral !== lastNeutral) {
                faceMapper.reset();
                lastNeutral = effectiveNeutral;
                wasTracking = true;
              }
              if (activeTrack || activeAudioOnly) {
                const mapSettings: Settings = {
                  ...sample.settings,
                  neutral: effectiveNeutral,
                  eyeClosedLeft: targetProfile ? targetProfile.eyeClosedLeft : null,
                  eyeClosedRight: targetProfile ? targetProfile.eyeClosedRight : null,
                  autoBlink: st.autoBlink,
                  mappings: targetProfile?.mappings ?? EMPTY_STUDIO_MAPPINGS,
                };
                const mapped = faceMapper.map(
                  sample.face,
                  loadedModel.parameters,
                  mapSettings,
                  dt / 1000,
                  activeTrack ? sample.trackingFace : null,
                );
                Object.assign(values, mapped);
                trackingLost = activeTrack ? sample.trackingLost : false;
                // Only use auto-blink while waiting for a face; real eye tracking drives blinks when detected.
                allowAutoBlink = st.autoBlink && !(activeTrack && sample.detected);
              } else {
                allowAutoBlink = st.autoBlink;
              }
              if (!st.autoBreath) values.ParamBreath = 0.4;
            } else {
              wasTracking = false;
              const mp = st.manualParams;
              values.ParamAngleX = mp.ParamAngleX;
              values.ParamAngleY = mp.ParamAngleY;
              values.ParamAngleZ = mp.ParamAngleZ;
              values.ParamBodyAngleX = mp.ParamBodyAngleX;
              values.ParamBodyAngleZ = mp.ParamBodyAngleX * 0.45;
              values.ParamEyeLOpen = mp.ParamEyeLOpen;
              values.ParamEyeROpen = mp.ParamEyeROpen;
              values.ParamEyeBallX = mp.ParamEyeBallX;
              values.ParamEyeBallY = mp.ParamEyeBallY;
              values.ParamMouthOpenY = mp.ParamMouthOpenY;
              values.ParamMouthForm = mp.ParamMouthForm;
              values.ParamCheek = mp.ParamCheek;
              if (!st.autoBreath) values.ParamBreath = mp.ParamBreath;
            }

            if (st.talkSim) {
              talkPhase += dt * 0.011;
              const wave =
                0.38 + 0.34 * Math.sin(talkPhase * 1.45) + 0.22 * Math.sin(talkPhase * 2.9 + 0.8);
              values.ParamMouthOpenY = Math.max(
                values.ParamMouthOpenY ?? 0,
                Math.max(0.06, Math.min(0.95, wave)),
              );
              values.ParamMouthForm = Math.max(
                values.ParamMouthForm ?? 0,
                0.35 * Math.sin(talkPhase * 0.65) + 0.2,
              );
            }
          }

          previewSettings.autoBlink = allowAutoBlink;
          previewSettings.physicsWind = Math.max(st.manualParams.wind, showcaseWind);

          // Gentle organic breathing when autoBreath is on (preserve FaceMapper breath while tracking).
          if (st.autoBreath && values.ParamBreath === undefined) {
            values.ParamBreath = 0.5 + 0.5 * Math.sin(now * 0.0022);
          }

          loadedModel.update({
            dtMs: dt,
            values,
            incomingParts: {},
            settings: previewSettings,
            passive: false,
            trackingLost,
            onMotionFinished: () => st.onMotionEnded(),
          });
          app.renderer.render(app.stage);
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      } catch {
        // Error surfaced in parent workflow state.
      }
    };
    void load();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      if (loadedModel) {
        if (app.stage && loadedModel.container.parent === app.stage) {
          app.stage.removeChild(loadedModel.container);
        }
        loadedModel.destroy();
      }
      if (modelRef.current === loadedModel) {
        modelRef.current = null;
      }
      for (const u of blobUrls) URL.revokeObjectURL(u);
    };
    // Rebuild Leaf2DModel ONLY on structural changes (pkg ref, structuralVersion, or new PIXI app).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pkg, structuralVersion, appReady]);

  // Apply fast non-structural live patches (Rig pins, Layer transforms/order/opacity/sway, Physics).
  useEffect(() => {
    modelRef.current?.applyDocumentPatch({
      Rig: doc.Rig,
      Layers: doc.Layers,
      Physics: doc.Physics,
    });
  }, [doc]);

  // Sync wireframe visibility live.
  useEffect(() => {
    modelRef.current?.setWireframeVisible(wireframe);
  }, [wireframe]);

  // Sync active expressions live.
  useEffect(() => {
    const model = modelRef.current;
    if (!model) return;
    const decoder = new TextDecoder();
    for (const ref of doc.FileReferences?.Expressions ?? []) {
      const bytes = pkg.files.get(ref.File);
      if (!bytes) continue;
      try {
        const data = JSON.parse(decoder.decode(bytes)) as CubismExpressionJson;
        model.setExpression(ref.Name, data, activeExpressions.has(ref.Name), 0.25);
      } catch {
        // Ignore malformed expression file.
      }
    }
  }, [activeExpressions, doc, pkg]);

  // Sync motion playback command live.
  useEffect(() => {
    const model = modelRef.current;
    if (!model) return;
    if (!motionCommand) {
      model.stopMotion();
      return;
    }
    const bytes = pkg.files.get(motionCommand.file);
    if (!bytes) return;
    try {
      const data = JSON.parse(new TextDecoder().decode(bytes)) as CubismMotionJson;
      model.playMotion(
        {
          id: motionCommand.id,
          name: motionCommand.id,
          group: motionCommand.id.split(':')[0] || '',
          file: motionCommand.file,
          data,
        },
        motionCommand.mode,
        false,
        0.2,
      );
    } catch {
      // Ignore malformed motion file.
    }
  }, [motionCommand, pkg]);

  // Compute scene <-> screen transform matching `fitModel`.
  const viewTransform = useMemo(() => {
    const baseScale = Math.min(
      (boxSize.width * 0.86) / doc.Canvas.Width,
      (boxSize.height * 0.88) / doc.Canvas.Height,
    );
    const scale = baseScale * zoom;
    const offsetX = boxSize.width / 2 + pan[0] - (doc.Canvas.Width * scale) / 2;
    const offsetY = boxSize.height / 2 + pan[1] - (doc.Canvas.Height * scale) / 2;
    return { scale, offsetX, offsetY };
  }, [boxSize.height, boxSize.width, doc.Canvas.Height, doc.Canvas.Width, pan, zoom]);

  const toScreen = (scene: Vec2): Vec2 => [
    viewTransform.offsetX + scene[0] * viewTransform.scale,
    viewTransform.offsetY + scene[1] * viewTransform.scale,
  ];

  // Compute skeleton joints, eye/mouth ovals, and draggable landmark pins for the Rig overlay.
  const rigGeometry = useMemo(() => {
    const headLayer = doc.Layers.find((l) => l.Id === doc.Rig.Head.Layer) ?? doc.Layers[0];
    const neckLayer = doc.Layers.find((l) => l.Id === doc.Rig.Neck.Layer) ?? headLayer;
    const waistLayer = doc.Layers.find((l) => l.Id === doc.Rig.Waist.Layer) ?? headLayer;
    if (!headLayer || !neckLayer || !waistLayer) return null;

    const headScale = headLayer.Scale * viewTransform.scale;
    const headRot = headLayer.Rotation ?? 0;

    const eyeLScene = layerPointToScene(headLayer, doc.Rig.Head.EyeL.Center);
    const eyeRScene = layerPointToScene(headLayer, doc.Rig.Head.EyeR.Center);
    const mouthScene = layerPointToScene(headLayer, doc.Rig.Head.Mouth.Center);
    const sphereScene = layerPointToScene(headLayer, doc.Rig.Head.Sphere.Center);
    const neckScene = layerPointToScene(neckLayer, doc.Rig.Neck.Point);
    const waistScene = layerPointToScene(waistLayer, doc.Rig.Waist.Point);

    const pins: { id: LandmarkPinId; label: string; color: string; screen: Vec2 }[] = [
      { id: 'eyeL', label: t('aiAvatar.pinEyeL'), color: '#e11d48', screen: toScreen(eyeLScene) },
      { id: 'eyeR', label: t('aiAvatar.pinEyeR'), color: '#e11d48', screen: toScreen(eyeRScene) },
      {
        id: 'mouth',
        label: t('aiAvatar.pinMouth'),
        color: '#f97316',
        screen: toScreen(mouthScene),
      },
      { id: 'neck', label: t('aiAvatar.pinNeck'), color: '#0284c7', screen: toScreen(neckScene) },
      {
        id: 'waist',
        label: t('aiAvatar.pinWaist'),
        color: '#16a34a',
        screen: toScreen(waistScene),
      },
    ];

    return {
      pins,
      waistScreen: toScreen(waistScene),
      neckScreen: toScreen(neckScene),
      sphereScreen: toScreen(sphereScene),
      eyeLEllipse: {
        center: toScreen(eyeLScene),
        rx: doc.Rig.Head.EyeL.Radius[0] * headScale,
        ry: doc.Rig.Head.EyeL.Radius[1] * headScale,
        rot: (doc.Rig.Head.EyeL.Rotation ?? 0) + headRot,
      },
      eyeREllipse: {
        center: toScreen(eyeRScene),
        rx: doc.Rig.Head.EyeR.Radius[0] * headScale,
        ry: doc.Rig.Head.EyeR.Radius[1] * headScale,
        rot: (doc.Rig.Head.EyeR.Rotation ?? 0) + headRot,
      },
      mouthEllipse: {
        center: toScreen(mouthScene),
        rx: doc.Rig.Head.Mouth.Radius[0] * headScale,
        ry: doc.Rig.Head.Mouth.Radius[1] * headScale,
        rot: (doc.Rig.Head.Mouth.Rotation ?? 0) + headRot,
      },
    };
  }, [doc, viewTransform]);

  function movePin(pinId: LandmarkPinId, clientX: number, clientY: number) {
    const host = hostRef.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    const scenePt: Vec2 = [
      (clientX - rect.left - viewTransform.offsetX) / viewTransform.scale,
      (clientY - rect.top - viewTransform.offsetY) / viewTransform.scale,
    ];
    const nextRig: Leaf2DRigSpec = structuredClone(doc.Rig);
    const headLayer = doc.Layers.find((l) => l.Id === nextRig.Head.Layer) ?? doc.Layers[0];
    const neckLayer = doc.Layers.find((l) => l.Id === nextRig.Neck.Layer) ?? headLayer;
    const waistLayer = doc.Layers.find((l) => l.Id === nextRig.Waist.Layer) ?? headLayer;
    if (!headLayer || !neckLayer || !waistLayer) return;

    if (pinId === 'eyeL') {
      const local = scenePointToLayer(headLayer, scenePt);
      const dx = local[0] - nextRig.Head.EyeL.Center[0];
      const dy = local[1] - nextRig.Head.EyeL.Center[1];
      nextRig.Head.EyeL.Center = local;
      if (nextRig.Head.BrowL) {
        nextRig.Head.BrowL.Center = [
          nextRig.Head.BrowL.Center[0] + dx,
          nextRig.Head.BrowL.Center[1] + dy,
        ];
      }
      if (nextRig.Head.CheekL) {
        nextRig.Head.CheekL.Center = [
          nextRig.Head.CheekL.Center[0] + dx,
          nextRig.Head.CheekL.Center[1] + dy,
        ];
      }
    } else if (pinId === 'eyeR') {
      const local = scenePointToLayer(headLayer, scenePt);
      const dx = local[0] - nextRig.Head.EyeR.Center[0];
      const dy = local[1] - nextRig.Head.EyeR.Center[1];
      nextRig.Head.EyeR.Center = local;
      if (nextRig.Head.BrowR) {
        nextRig.Head.BrowR.Center = [
          nextRig.Head.BrowR.Center[0] + dx,
          nextRig.Head.BrowR.Center[1] + dy,
        ];
      }
      if (nextRig.Head.CheekR) {
        nextRig.Head.CheekR.Center = [
          nextRig.Head.CheekR.Center[0] + dx,
          nextRig.Head.CheekR.Center[1] + dy,
        ];
      }
    } else if (pinId === 'mouth') {
      nextRig.Head.Mouth.Center = scenePointToLayer(headLayer, scenePt);
    } else if (pinId === 'neck') {
      nextRig.Neck.Point = scenePointToLayer(neckLayer, scenePt);
    } else if (pinId === 'waist') {
      nextRig.Waist.Point = scenePointToLayer(waistLayer, scenePt);
    }

    // Keep head sphere centered cleanly between eyes & mouth.
    nextRig.Head.Sphere.Center = [
      (nextRig.Head.EyeL.Center[0] + nextRig.Head.EyeR.Center[0]) / 2,
      (nextRig.Head.EyeL.Center[1] + nextRig.Head.EyeR.Center[1]) / 2 +
        Math.abs(nextRig.Head.Mouth.Center[1] - nextRig.Head.EyeL.Center[1]) * 0.14,
    ];
    onRigChange(nextRig);
  }

  const backdropClass =
    backdrop === 'dark'
      ? 'bg-[#1d1f2a]'
      : backdrop === 'light'
        ? 'bg-[#f1f2f6]'
        : backdrop === 'checker'
          ? 'studio-checkerboard'
          : 'bg-[#e5ebdd]';

  return (
    <div
      ref={hostRef}
      className={`relative h-full w-full overflow-hidden select-none ${backdropClass}`}
      onWheel={(e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.05 : 0.95;
        onZoomChange(Math.max(0.45, Math.min(2.6, Number((zoom * factor).toFixed(2)))));
      }}
      onPointerDown={(e) => {
        if (dragPinRef.current || e.button !== 0) return;
        dragPanRef.current = {
          id: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          origPan: pan,
        };
      }}
      onPointerMove={(e) => {
        if (dragPinRef.current) {
          movePin(dragPinRef.current, e.clientX, e.clientY);
          return;
        }
        if (dragPanRef.current && dragPanRef.current.id === e.pointerId) {
          const dx = e.clientX - dragPanRef.current.startX;
          const dy = e.clientY - dragPanRef.current.startY;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
            onPanChange([dragPanRef.current.origPan[0] + dx, dragPanRef.current.origPan[1] + dy]);
          }
        }
        const rect = e.currentTarget.getBoundingClientRect();
        pointerRef.current = {
          nx: Math.max(-1, Math.min(1, ((e.clientX - rect.left) / rect.width) * 2 - 1)),
          ny: Math.max(-1, Math.min(1, ((e.clientY - rect.top) / rect.height) * 2 - 1)),
        };
      }}
      onPointerUp={() => {
        dragPinRef.current = null;
        dragPanRef.current = null;
      }}
      onPointerCancel={() => {
        dragPinRef.current = null;
        dragPanRef.current = null;
      }}
      onPointerLeave={() => {
        if (!dragPinRef.current) pointerRef.current = { nx: 0, ny: 0 };
        dragPanRef.current = null;
      }}
    >
      <div ref={canvasHostRef} className="absolute inset-0 h-full w-full" />

      {/* Live Bone Skeleton & Facial Region SVG Overlay */}
      {showRig && rigGeometry && (
        <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
          {/* Bone hierarchy lines: Waist -> Neck -> Head Center */}
          <line
            x1={rigGeometry.waistScreen[0]}
            y1={rigGeometry.waistScreen[1]}
            x2={rigGeometry.neckScreen[0]}
            y2={rigGeometry.neckScreen[1]}
            stroke="#16a34a"
            strokeWidth={2}
            strokeDasharray="6 4"
            opacity={0.85}
          />
          <line
            x1={rigGeometry.neckScreen[0]}
            y1={rigGeometry.neckScreen[1]}
            x2={rigGeometry.sphereScreen[0]}
            y2={rigGeometry.sphereScreen[1]}
            stroke="#0284c7"
            strokeWidth={2}
            strokeDasharray="5 4"
            opacity={0.85}
          />
          <circle
            cx={rigGeometry.sphereScreen[0]}
            cy={rigGeometry.sphereScreen[1]}
            r={4}
            fill="#0284c7"
            opacity={0.8}
          />

          {/* Eye L / Eye R / Mouth Deformation Region Ellipses */}
          <ellipse
            cx={rigGeometry.eyeLEllipse.center[0]}
            cy={rigGeometry.eyeLEllipse.center[1]}
            rx={Math.max(4, rigGeometry.eyeLEllipse.rx)}
            ry={Math.max(3, rigGeometry.eyeLEllipse.ry)}
            transform={`rotate(${rigGeometry.eyeLEllipse.rot} ${rigGeometry.eyeLEllipse.center[0]} ${rigGeometry.eyeLEllipse.center[1]})`}
            fill="rgba(225, 29, 72, 0.14)"
            stroke="#e11d48"
            strokeWidth={1.6}
          />
          <ellipse
            cx={rigGeometry.eyeREllipse.center[0]}
            cy={rigGeometry.eyeREllipse.center[1]}
            rx={Math.max(4, rigGeometry.eyeREllipse.rx)}
            ry={Math.max(3, rigGeometry.eyeREllipse.ry)}
            transform={`rotate(${rigGeometry.eyeREllipse.rot} ${rigGeometry.eyeREllipse.center[0]} ${rigGeometry.eyeREllipse.center[1]})`}
            fill="rgba(225, 29, 72, 0.14)"
            stroke="#e11d48"
            strokeWidth={1.6}
          />
          <ellipse
            cx={rigGeometry.mouthEllipse.center[0]}
            cy={rigGeometry.mouthEllipse.center[1]}
            rx={Math.max(4, rigGeometry.mouthEllipse.rx)}
            ry={Math.max(3, rigGeometry.mouthEllipse.ry)}
            transform={`rotate(${rigGeometry.mouthEllipse.rot} ${rigGeometry.mouthEllipse.center[0]} ${rigGeometry.mouthEllipse.center[1]})`}
            fill="rgba(249, 115, 22, 0.16)"
            stroke="#f97316"
            strokeWidth={1.6}
          />
        </svg>
      )}

      {/* Draggable Landmark Handles */}
      {showRig &&
        rigGeometry &&
        rigGeometry.pins.map((pin) => (
          <button
            key={pin.id}
            type="button"
            data-rig-pin={pin.id}
            className="absolute -translate-x-1/2 -translate-y-1/2 flex items-center gap-1 rounded-full border-2 bg-white/85 px-1.5 py-0.5 text-[9.5px] font-semibold text-foreground shadow-sm backdrop-blur-xs cursor-grab active:cursor-grabbing hover:scale-105 hover:bg-white transition-transform"
            style={{ left: pin.screen[0], top: pin.screen[1], borderColor: pin.color }}
            onPointerDown={(e) => {
              e.stopPropagation();
              dragPinRef.current = pin.id;
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            }}
            onPointerUp={(e) => {
              if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
                (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
              }
              dragPinRef.current = null;
            }}
          >
            <span className="size-2 rounded-full" style={{ backgroundColor: pin.color }} />
            {pin.label}
          </button>
        ))}
    </div>
  );
}
