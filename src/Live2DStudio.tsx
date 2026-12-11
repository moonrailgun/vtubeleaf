import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bone,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  EyeOff,
  Grid3x3,
  Image as ImageIcon,
  ImagePlus,
  Layers,
  Loader2,
  MousePointer2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  RotateCcw,
  Save,
  ScanFace,
  SlidersHorizontal,
  Smile,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Video,
  Wand2,
  Wind,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './components/ui/select';
import { Slider } from './components/ui/slider';
import { Switch } from './components/ui/switch';
import {
  DEFAULT_LEAF2D_PHYSICS,
  appendLayerToPackage,
  base64ToUint8,
  buildLeaf2DPackage,
  buildRigSpecFromLandmarks,
  decomposeFineAiLayers,
  defaultBoneForRole,
  defaultDepthForRole,
  detectLandmarksOnImage,
  inferLayerRole,
  reprocessLayerImage,
  resplitBackHairForPackage,
  resplitFrontHairForPackage,
  syncLeaf2DPackage,
  uint8ToBase64,
  type AutoRigLayerInput,
  type DetectedFacialLandmarks,
  type Leaf2DDocument,
  type Leaf2DLayerRole,
  type Leaf2DLayerSpec,
  type Leaf2DPackage,
  type Leaf2DPhysicsSpec,
  type Leaf2DRigSpec,
  type Vec2,
} from './leaf2d';
import {
  DEFAULT_STUDIO_PARAMS,
  Live2DStudioCanvas,
  type StudioBackdrop,
  type StudioDriveMode,
  type StudioManualParams,
  type StudioMeshStats,
  type StudioMotionCommand,
} from './Live2DStudioCanvas';
import type { ModelInfo } from './renderer';
import type { Settings } from './state';
import type { FaceDetectionState, LiveTrackingSample } from './studio';
import { t, type Key as MessageKey } from './i18n';

type PickedImageFile = {
  name: string;
  mimeType: string;
  dataBase64: string;
};

type AiImageResponse = {
  images: { mimeType: string; dataBase64: string }[];
  text: string;
  usedNativeLayers: boolean;
};

type StagedLayer = {
  id: string;
  name: string;
  role: Leaf2DLayerRole;
  bytes: Uint8Array;
  mimeType: string;
  previewUrl: string;
};

type RawLayerSource = {
  bytes: Uint8Array;
  mimeType: string;
  removeBackground: boolean;
  tolerance: number;
  hadNativeAlpha?: boolean;
  mattingGroup?: 'backHair' | 'frontHair';
};

type SourceMode = 'generate' | 'single' | 'layers';
type LeftTab = 'source' | 'layers';
type RightTab = 'params' | 'rig' | 'actions';

const NANO_BANANA_3_MODEL = 'gemini-nano-banana-3';

const ROLE_OPTIONS: { value: Leaf2DLayerRole; labelKey: MessageKey }[] = [
  { value: 'bangs', labelKey: 'aiAvatar.roleBangs' },
  { value: 'hairSideL', labelKey: 'aiAvatar.roleSideL' },
  { value: 'hairSideR', labelKey: 'aiAvatar.roleSideR' },
  { value: 'browL', labelKey: 'aiAvatar.roleBrowL' },
  { value: 'browR', labelKey: 'aiAvatar.roleBrowR' },
  { value: 'eyelidL', labelKey: 'aiAvatar.roleEyelidL' },
  { value: 'eyelidR', labelKey: 'aiAvatar.roleEyelidR' },
  { value: 'eyelidLowerL', labelKey: 'aiAvatar.roleEyelidLowerL' },
  { value: 'eyelidLowerR', labelKey: 'aiAvatar.roleEyelidLowerR' },
  { value: 'eyeClosedL', labelKey: 'aiAvatar.roleEyeClosedL' },
  { value: 'eyeClosedR', labelKey: 'aiAvatar.roleEyeClosedR' },
  { value: 'eyeHighlightL', labelKey: 'aiAvatar.roleEyeHighlightL' },
  { value: 'eyeHighlightR', labelKey: 'aiAvatar.roleEyeHighlightR' },
  { value: 'irisL', labelKey: 'aiAvatar.roleIrisL' },
  { value: 'irisR', labelKey: 'aiAvatar.roleIrisR' },
  { value: 'eyeL', labelKey: 'aiAvatar.roleEyeL' },
  { value: 'eyeR', labelKey: 'aiAvatar.roleEyeR' },
  { value: 'nose', labelKey: 'aiAvatar.roleNose' },
  { value: 'mouthOpen', labelKey: 'aiAvatar.roleMouthOpen' },
  { value: 'mouthTeeth', labelKey: 'aiAvatar.roleMouthTeeth' },
  { value: 'mouthTongue', labelKey: 'aiAvatar.roleMouthTongue' },
  { value: 'mouthCavity', labelKey: 'aiAvatar.roleMouthCavity' },
  { value: 'mouth', labelKey: 'aiAvatar.roleMouth' },
  { value: 'blush', labelKey: 'aiAvatar.roleBlush' },
  { value: 'head', labelKey: 'aiAvatar.roleHead' },
  { value: 'earL', labelKey: 'aiAvatar.roleEarL' },
  { value: 'earR', labelKey: 'aiAvatar.roleEarR' },
  { value: 'body', labelKey: 'aiAvatar.roleBody' },
  { value: 'neck', labelKey: 'aiAvatar.roleNeck' },
  { value: 'backHair', labelKey: 'aiAvatar.roleBackHair' },
  { value: 'hairTailL', labelKey: 'aiAvatar.roleTailL' },
  { value: 'hairTailR', labelKey: 'aiAvatar.roleTailR' },
  { value: 'hair', labelKey: 'aiAvatar.roleHair' },
  { value: 'legs', labelKey: 'aiAvatar.roleLegs' },
  { value: 'wingL', labelKey: 'aiAvatar.roleWingL' },
  { value: 'wingR', labelKey: 'aiAvatar.roleWingR' },
  { value: 'accessory', labelKey: 'aiAvatar.roleAccessory' },
  { value: 'custom', labelKey: 'aiAvatar.roleCustom' },
];

const PROMPT_PRESETS: { id: string; labelKey: MessageKey; name: string; promptKey: MessageKey }[] =
  [
    {
      id: 'forest',
      labelKey: 'aiAvatar.presetForest',
      name: 'Mori',
      promptKey: 'aiAvatar.presetForestPrompt',
    },
    {
      id: 'catgirl',
      labelKey: 'aiAvatar.presetCatgirl',
      name: 'Neko',
      promptKey: 'aiAvatar.presetCatgirlPrompt',
    },
    {
      id: 'sakura',
      labelKey: 'aiAvatar.presetSakura',
      name: 'Sakura',
      promptKey: 'aiAvatar.presetSakuraPrompt',
    },
    {
      id: 'cyber',
      labelKey: 'aiAvatar.presetCyber',
      name: 'Nova',
      promptKey: 'aiAvatar.presetCyberPrompt',
    },
  ];

const STYLE_OPTIONS: { id: string; labelKey: MessageKey; prompt: string }[] = [
  {
    id: 'cel',
    labelKey: 'aiAvatar.styleCel',
    prompt:
      'clean Japanese anime Live2D VTuber character sheet, crisp thin dark lineart, cel-shaded pastel lighting',
  },
  {
    id: 'soft',
    labelKey: 'aiAvatar.styleSoft',
    prompt:
      'soft painted modern Japanese VTuber illustration, luminous anime eyes, delicate hair highlights',
  },
  {
    id: 'watercolor',
    labelKey: 'aiAvatar.styleWatercolor',
    prompt:
      'gentle botanical watercolor anime VTuber illustration, refined linework, warm airy tones',
  },
  {
    id: 'chibi',
    labelKey: 'aiAvatar.styleChibi',
    prompt:
      'cute semi-chibi anime VTuber bust illustration, expressive sparkling eyes, clean crisp edges',
  },
];

function buildPortraitPrompt(description: string, stylePrompt: string): string {
  return [
    `Create a front-facing bust-up VTuber Live2D model illustration (${stylePrompt}).`,
    `Character design: ${description.trim()}.`,
    'STRICT COMPOSITION: perfectly symmetrical front-facing pose, head straight and level, eyes open looking straight at camera, gentle closed smile, arms relaxed slightly away from torso so sleeves never fuse into clothing, clean even anime cel lighting with crisp dark outline, bust-up framed cleanly with generous margin on all sides.',
    'BACKGROUND: pure uniform solid white #FFFFFF background, ZERO cast shadow, ZERO vignette, ZERO text, ZERO watermark.',
  ].join(' ');
}

function buildNativeSplitPrompt(): string {
  return [
    'Decompose this front-facing anime VTuber illustration into 4 clean, pixel-aligned RGBA layers with transparent backgrounds and fully inpainted occluded regions for Live2D rigging:',
    '1. Back hair (COMPLETE continuous back-hair silhouette behind the head, temples, neck, shoulders, and twin-tails ONLY — paint the ENTIRE occluded area behind the head, face, temples, neck, and shoulders SOLID with natural darker shaded inner hair matching the hairstyle; NEVER leave a hollow white cutout hole in the middle of the head)',
    '2. Head & face (bald head base with forehead cleanly inpainted, eyes, brows, nose, closed mouth, ears, and neck ONLY; NO hair and NO clothes)',
    '3. Body & outfit (collar, clothes, torso, and arms ONLY; NO head and NO hair)',
    '4. Front hair (top crown, bangs, side locks, and hairpins ONLY, with empty transparent space where the face sits)',
    'Preserve the exact pixel coordinates, scale, lineart, and color palette of the reference image.',
  ].join('\n');
}

function buildSinglePassSplitPrompt(part: 'back_hair' | 'head' | 'body' | 'bangs'): string {
  const shared =
    'Keep the EXACT same pixel alignment, canvas framing, scale, lineart, and colors as the reference image. Output ONLY on a pure uniform solid white #FFFFFF background with ZERO shadow, ZERO text, and ZERO extra elements.';
  switch (part) {
    case 'back_hair':
      return `Isolate ONLY the BACK HAIR (the complete continuous back-hair silhouette behind the head, crown, temples, neck, shoulders, and twin-tails/ponytails including twin-tail hair ties/ribbons) from this reference character. CRITICAL FOR LIVE2D RIGGING: paint the ENTIRE occluded interior behind the head, face, temples, ears, neck, and shoulders 100% SOLID with natural darker shaded inner hair strands matching the character's hair color and flow — DO NOT leave a hollow white face cutout hole in the middle of the hair, and DO NOT expand hair outside the reference character's outer silhouette. Completely remove the face, skin, eyes, front forehead bangs, ears, neck, and all clothing/body. ${shared}`;
    case 'head':
      return `Isolate ONLY the HEAD, FACE, EARS, AND NECK (bald head base with forehead cleanly inpainted in matching skin tone, crisp dark jawline and cheek contour, exact same eyes, lashes, eyebrows, small nose, closed mouth, blush, ears, and neck) from this reference character. Completely remove ALL hair, ribbons, hairpins, and all clothing/body. ${shared}`;
    case 'body':
      return `Isolate ONLY the BODY, CLOTHING, COLLAR, AND ARMS (cleanly inpainting the collar opening and upper neck area where hair or chin overlapped) from this reference character. Completely remove the head, face, and ALL hair. ${shared}`;
    case 'bangs':
      return `Isolate ONLY the FRONT HAIR (top hair crown, ahoge, front forehead bangs, and cheek-framing front side locks ONLY — DO NOT include twin-tails, back hair, or rear twin-tail ribbons/bows) from this reference character. Completely remove the face, eyes, ears, neck, back hair/twin-tails, twin-tail ribbons, and all clothing/body, leaving pure white where the face sits. ${shared}`;
  }
}

function buildFacialRefinementPrompt(
  kind: 'head_blank' | 'head_no_iris' | 'head_eyes_closed' | 'head_mouth_open',
): string {
  switch (kind) {
    case 'head_blank':
      return 'Edit this exact bald anime head illustration to create a blank faceless skin base for Live2D rigging: COMPLETELY REMOVE both eyes (remove all eyelashes, irises, pupils, eye whites/sclera), REMOVE both eyebrows, and REMOVE the mouth line, smoothly inpainting seamless matching face skin across where the eyes, eyebrows, and mouth were. KEEP the EXACT same head silhouette, contour lineart, ears, small nose dot, soft cheek blush, neck, collarbone, lighting, scale, and pixel alignment. Pure uniform solid white #FFFFFF background, ZERO shadow, ZERO hair, ZERO text.';
    case 'head_no_iris':
      return 'Edit ONLY the inside of both eyes on this exact bald anime head illustration for Live2D rigging: COMPLETELY REMOVE the colored irises, black pupils, and white specular highlights from inside both eyes, filling the entire open eyeball interior with clean smooth off-white sclera (with the subtle soft pale grey shadow directly under the upper eyelash). DO NOT change ANYTHING else: keep the EXACT same upper eyelashes, lower eyelashes, eyelid crease, eyebrows, nose, mouth, cheek blush, head contour, ears, neck, collarbone, scale, and pixel coordinates. Pure uniform solid white #FFFFFF background, ZERO hair, ZERO text.';
    case 'head_eyes_closed':
      return 'Edit ONLY both eyes on this exact bald anime head illustration into clean, gracefully closed anime eyes (sleek downward-curved dark eyelash arcs resting naturally where the eyes were, with smooth matching face skin above and below). DO NOT change ANYTHING else: keep the EXACT same head outline, forehead, eyebrows, nose, mouth, cheek blush, ears, neck, collarbone, lighting, scale, and pixel coordinates. Pure uniform solid white #FFFFFF background, ZERO hair, ZERO text.';
    case 'head_mouth_open':
      return 'Edit ONLY the mouth on this exact bald anime head illustration into a cute happy open anime speaking mouth (medium open A/Ah vowel shape showing a neat upper row of white teeth and soft pink tongue inside a warm dark rose mouth cavity). DO NOT change ANYTHING else: keep the EXACT same head outline, forehead, eyes, irises, eyelashes, eyebrows, nose, cheek blush, ears, neck, collarbone, lighting, scale, and pixel coordinates. Pure uniform solid white #FFFFFF background, ZERO hair, ZERO text.';
  }
}

async function readBrowserFiles(fileList: FileList | null): Promise<PickedImageFile[]> {
  if (!fileList?.length) return [];
  const out: PickedImageFile[] = [];
  for (let i = 0; i < Math.min(fileList.length, 16); i++) {
    const file = fileList[i];
    const buf = new Uint8Array(await file.arrayBuffer());
    out.push({
      name: file.name,
      mimeType: file.type || 'image/png',
      dataBase64: uint8ToBase64(buf),
    });
  }
  return out;
}

function StudioSlider({
  id,
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
  onCommit,
  disabled,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format?: (v: number) => string;
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-[11px]">
        <span id={`${id}-label`} className="font-medium text-foreground/85">
          {label}
        </span>
        <output className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
          {format ? format(value) : value.toFixed(step >= 1 ? 0 : 2)}
        </output>
      </div>
      <Slider
        id={id}
        aria-labelledby={`${id}-label`}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={[value]}
        onValueChange={([next]) => flushSync(() => onChange(next))}
        onValueCommit={onCommit ? ([next]) => onCommit(next) : undefined}
      />
    </div>
  );
}

/** Fixed even-pixel GPU-composited spinner so WebKit never wobbles rotating SVGs or shifts sibling flex text. */
function StudioSpinner({ size = 14 }: { size?: 12 | 14 | 16 }) {
  // Explicit even CSS pixels (immune to `:root { font-size: 14px }` rem rounding like 12.25px).
  const boxClass = size === 12 ? 'size-[12px]' : size === 16 ? 'size-[16px]' : 'size-[14px]';
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center contain-layout ${boxClass}`}
    >
      <span className="studio-spinner-rotor inline-flex size-full items-center justify-center">
        <Loader2 className="block size-full shrink-0" strokeWidth={2.25} />
      </span>
    </span>
  );
}

export type Live2DStudioProps = {
  open: boolean;
  onClose: () => void;
  settings: Settings;
  onUpdateSetting: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
  initialModel?: ModelInfo | null;
  onLoadExistingModel: (entry: ModelInfo) => Promise<Leaf2DPackage>;
  onSaveNew: (pkg: Leaf2DPackage) => Promise<boolean>;
  onReplaceExisting: (id: string, pkg: Leaf2DPackage) => Promise<boolean>;
  onExportZip: (pkg: Leaf2DPackage) => Promise<boolean>;
  onRegisterDropHandler?: (handler: ((paths: string[]) => void) | null) => void;
  trackingState?: 'stopped' | 'starting' | 'running' | 'paused';
  faceStatus?: string;
  faceDetectionState?: FaceDetectionState;
  calibrating?: 'neutral' | 'eyes' | null;
  trackingReady?: boolean;
  trackingError?: string;
  onStartTracking?: () => Promise<number>;
  onStopTracking?: (sessionId?: number) => Promise<void>;
  onResumeTracking?: () => void;
  onCalibrateNeutral?: (
    targetModelPath: string | null,
    onStatus?: (message: string, isError?: boolean) => void,
    onResult?: (neutral: NonNullable<Settings['neutral']>) => void,
  ) => void;
  readLiveTracking?: () => LiveTrackingSample | null;
};

export function Live2DStudio({
  open,
  onClose,
  settings,
  onUpdateSetting,
  initialModel,
  onLoadExistingModel,
  onSaveNew,
  onReplaceExisting,
  onExportZip,
  onRegisterDropHandler,
  trackingState = 'stopped',
  faceStatus = '',
  faceDetectionState = 'idle',
  calibrating = null,
  trackingReady = true,
  trackingError = '',
  onStartTracking,
  onStopTracking,
  onResumeTracking,
  onCalibrateNeutral,
  readLiveTracking,
}: Live2DStudioProps) {
  const native = isTauri();

  // Workspace navigation state.
  const [leftTab, setLeftTab] = useState<LeftTab>('source');
  const [sourceMode, setSourceMode] = useState<SourceMode>('generate');
  const [rightTab, setRightTab] = useState<RightTab>('params');

  // Authoring form state.
  const [modelName, setModelName] = useState('Mori');
  const [prompt, setPrompt] = useState(() => t(PROMPT_PRESETS[0].promptKey));
  const [styleId, setStyleId] = useState(STYLE_OPTIONS[0].id);
  const [layeredSplit, setLayeredSplit] = useState(true);
  const [autoRemoveBg, setAutoRemoveBg] = useState(true);
  const [mattingTolerance, setMattingTolerance] = useState(36);
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiSettingsOpen, setApiSettingsOpen] = useState(false);

  // Staged local image inputs.
  const [singleImage, setSingleImage] = useState<StagedLayer | null>(null);
  const [stagedLayers, setStagedLayers] = useState<StagedLayer[]>([]);
  const [referenceImage, setReferenceImage] = useState<StagedLayer | null>(null);
  const [aiReferenceBytes, setAiReferenceBytes] = useState<{
    bytes: Uint8Array;
    mimeType: string;
  } | null>(null);

  // Active Leaf2D studio project state.
  const [pkg, setPkg] = useState<Leaf2DPackage | null>(null);
  const [doc, setDoc] = useState<Leaf2DDocument | null>(null);
  const [structuralVersion, setStructuralVersion] = useState(0);
  const [editingTarget, setEditingTarget] = useState<ModelInfo | null>(null);
  const [selectedLayerId, setSelectedLayerId] = useState<string>('');
  const [baseLayerPositions, setBaseLayerPositions] = useState<Record<string, Vec2>>({});
  const [rawLayerSources, setRawLayerSources] = useState<Record<string, RawLayerSource>>({});
  const [layerThumbs, setLayerThumbs] = useState<Record<string, string>>({});

  // Live viewport & tester state.
  const [driveMode, setDriveMode] = useState<StudioDriveMode>('mouse');
  const [manualParams, setManualParams] = useState<StudioManualParams>({
    ...DEFAULT_STUDIO_PARAMS,
  });
  const [wireframe, setWireframe] = useState(false);
  const [showRig, setShowRig] = useState(false);
  const [showcaseMode, setShowcaseMode] = useState(false);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [originalRefUrl, setOriginalRefUrl] = useState<string>('');
  const [backdrop, setBackdrop] = useState<StudioBackdrop>('sage');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<Vec2>([0, 0]);
  const [talkSim, setTalkSim] = useState(false);
  const [autoBlink, setAutoBlink] = useState(true);
  const [autoBreath, setAutoBreath] = useState(true);
  const [activeExpressions, setActiveExpressions] = useState<Set<string>>(new Set());
  const [motionCommand, setMotionCommand] = useState<StudioMotionCommand>(null);
  const [meshStats, setMeshStats] = useState<StudioMeshStats>({ vertices: 0, triangles: 0 });

  // Physics multipliers (applied cleanly over base physics spec).
  const [basePhysics, setBasePhysics] = useState<Leaf2DPhysicsSpec[]>(DEFAULT_LEAF2D_PHYSICS);
  const [physStiffness, setPhysStiffness] = useState(1);
  const [physDamping, setPhysDamping] = useState(1);
  const [physSwing, setPhysSwing] = useState(1);

  // Async pipeline state.
  const [busyStep, setBusyStep] = useState(0); // 0=idle, 1..4 active pipeline step
  const [busyLabel, setBusyLabel] = useState('');
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const [statusToast, setStatusToast] = useState('');
  const [draftNeutral, setDraftNeutral] = useState<Settings['neutral'] | undefined>(undefined);
  const [calibrationFeedback, setCalibrationFeedback] = useState<{
    message: string;
    error: boolean;
  } | null>(null);
  const opIdRef = useRef(0);
  const projectGenRef = useRef(0);
  const docRevisionRef = useRef(0);
  const stagedUrlsRef = useRef<Set<string>>(new Set());
  const ownedTrackingSessionRef = useRef(0);
  const autoStartTokenRef = useRef(0);
  const onStopTrackingRef = useRef(onStopTracking);
  onStopTrackingRef.current = onStopTracking;
  const pkgRef = useRef(pkg);
  pkgRef.current = pkg;
  const docRef = useRef(doc);
  docRef.current = doc;
  const modelNameRef = useRef(modelName);
  modelNameRef.current = modelName;
  const selectedLayerIdRef = useRef(selectedLayerId);
  selectedLayerIdRef.current = selectedLayerId;
  const driveModeRef = useRef(driveMode);
  driveModeRef.current = driveMode;
  const openRef = useRef(open);
  openRef.current = open;
  const statusToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const calibrationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const singleInputRef = useRef<HTMLInputElement>(null);
  const layersInputRef = useRef<HTMLInputElement>(null);
  const refInputRef = useRef<HTMLInputElement>(null);
  const addLayerInputRef = useRef<HTMLInputElement>(null);
  const replaceLayerInputRef = useRef<HTMLInputElement>(null);
  const apiKeyInputRef = useRef<HTMLInputElement>(null);
  const motionNonceRef = useRef(0);

  // Keep a clean object URL for the original un-rigged portrait so users can 1:1 compare against the live model.
  useEffect(() => {
    if (!aiReferenceBytes) {
      setOriginalRefUrl('');
      setCompareOriginal(false);
      return;
    }
    const url = URL.createObjectURL(
      new Blob(
        [
          aiReferenceBytes.bytes.buffer.slice(
            aiReferenceBytes.bytes.byteOffset,
            aiReferenceBytes.bytes.byteOffset + aiReferenceBytes.bytes.byteLength,
          ) as ArrayBuffer,
        ],
        { type: aiReferenceBytes.mimeType || 'image/png' },
      ),
    );
    setOriginalRefUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [aiReferenceBytes]);

  // Sync checkerboard thumbnails for every layer in `pkg.files`.
  useEffect(() => {
    if (!pkg || !doc) {
      setLayerThumbs({});
      return;
    }
    const created: Record<string, string> = {};
    for (const layer of doc.Layers) {
      const bytes = pkg.files.get(layer.File);
      if (!bytes) continue;
      created[layer.Id] = URL.createObjectURL(
        new Blob(
          [
            bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            ) as ArrayBuffer,
          ],
          { type: 'image/png' },
        ),
      );
    }
    setLayerThumbs(created);
    return () => {
      for (const url of Object.values(created)) URL.revokeObjectURL(url);
    };
  }, [pkg, doc, structuralVersion]);

  // Load initialModel automatically when Studio opens in "Edit existing model" mode.
  const loadedInitialRef = useRef<string>('');
  useEffect(() => {
    if (!open) {
      loadedInitialRef.current = '';
      return;
    }
    if (!initialModel) return;
    if (loadedInitialRef.current === initialModel.id) return;
    loadedInitialRef.current = initialModel.id;
    void openExistingIntoStudio(initialModel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialModel]);

  // Escape key exits studio cleanly unless a popover/select, text input, or save is active.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || saving || e.defaultPrevented) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (
        document.querySelector(
          '[data-radix-popper-content-wrapper], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]',
        )
      ) {
        return;
      }
      opIdRef.current += 1;
      setBusyStep(0);
      setBusyLabel('');
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, saving, onClose]);

  // Release any Studio-owned tracking session whenever the Studio closes.
  useEffect(() => {
    if (!open) {
      releaseAutoTracking();
    }
  }, [open]);

  // Clean up all created preview object URLs, timers & any Studio-owned tracking session on unmount.
  useEffect(() => {
    const urls = stagedUrlsRef.current;
    return () => {
      autoStartTokenRef.current += 1;
      const sid = ownedTrackingSessionRef.current;
      if (sid > 0) {
        ownedTrackingSessionRef.current = 0;
        void onStopTrackingRef.current?.(sid).catch(() => {});
      }
      if (statusToastTimerRef.current) clearTimeout(statusToastTimerRef.current);
      if (calibrationTimerRef.current) clearTimeout(calibrationTimerRef.current);
      for (const u of urls) URL.revokeObjectURL(u);
      urls.clear();
    };
  }, []);

  // Surface asynchronous tracking errors (e.g. camera lost/denied) when in face-tracking mode.
  const prevTrackingRef = useRef(trackingState);
  useEffect(() => {
    const prev = prevTrackingRef.current;
    prevTrackingRef.current = trackingState;
    if ((prev === 'starting' || prev === 'running') && trackingState === 'stopped') {
      ownedTrackingSessionRef.current = 0;
      if (driveMode === 'tracking' && trackingError) {
        setError(trackingError);
        setDriveMode('mouse');
      }
    }
  }, [driveMode, trackingError, trackingState]);

  function releaseAutoTracking() {
    autoStartTokenRef.current += 1;
    const sid = ownedTrackingSessionRef.current;
    if (sid <= 0) return;
    ownedTrackingSessionRef.current = 0;
    void onStopTrackingRef.current?.(sid).catch(() => {});
  }

  function handleStudioCalibrate() {
    if (!onCalibrateNeutral) return;
    if (calibrationTimerRef.current) {
      clearTimeout(calibrationTimerRef.current);
      calibrationTimerRef.current = null;
    }
    onCalibrateNeutral(
      editingTarget?.path ?? null,
      (message, isError) => {
        setCalibrationFeedback({ message, error: !!isError });
        if (calibrationTimerRef.current) clearTimeout(calibrationTimerRef.current);
        calibrationTimerRef.current = setTimeout(
          () => setCalibrationFeedback((cur) => (cur?.message === message ? null : cur)),
          isError ? 5000 : 3500,
        );
      },
      (neutral) => {
        setDraftNeutral(neutral);
      },
    );
  }

  function switchDriveMode(next: StudioDriveMode) {
    setShowcaseMode(false);
    if (next === 'tracking') {
      setCompareOriginal(false);
      setDriveMode('tracking');
      setError('');
      if (trackingState === 'stopped' && onStartTracking) {
        const token = ++autoStartTokenRef.current;
        void onStartTracking()
          .then((sessionId) => {
            if (!sessionId || sessionId <= 0) {
              if (autoStartTokenRef.current === token && driveModeRef.current === 'tracking') {
                setDriveMode('mouse');
              }
              return;
            }
            if (
              autoStartTokenRef.current !== token ||
              !openRef.current ||
              driveModeRef.current !== 'tracking'
            ) {
              void onStopTrackingRef.current?.(sessionId).catch(() => {});
              return;
            }
            ownedTrackingSessionRef.current = sessionId;
          })
          .catch((err) => {
            if (autoStartTokenRef.current === token) {
              setError(err instanceof Error ? err.message : String(err));
              setDriveMode('mouse');
            }
          });
      }
      // Note: if tracking is currently paused by the user on the stage, keep it paused
      // so the explicit HUD "Resume" button controls when camera capture resumes.
      return;
    }
    releaseAutoTracking();
    setDriveMode(next);
  }

  // Route Tauri file drag-and-drop into the Studio while open (so dropping PNGs loads them here!).
  const dropActionRef = useRef<(paths: string[]) => void>(() => {});
  useEffect(() => {
    if (!open || !onRegisterDropHandler) return;
    onRegisterDropHandler((paths) => dropActionRef.current(paths));
    return () => onRegisterDropHandler(null);
  }, [open, onRegisterDropHandler]);

  function flashStatus(msg: string) {
    setStatusToast(msg);
    if (statusToastTimerRef.current) clearTimeout(statusToastTimerRef.current);
    statusToastTimerRef.current = setTimeout(() => {
      setStatusToast((cur) => (cur === msg ? '' : cur));
      statusToastTimerRef.current = null;
    }, 3500);
  }

  function hydrateStudioPackage(
    nextPkg: Leaf2DPackage,
    sourceModel: ModelInfo | null,
    rawSources?: Record<string, RawLayerSource>,
  ) {
    projectGenRef.current += 1;
    docRevisionRef.current += 1;
    setPkg(nextPkg);
    const clonedDoc = structuredClone(nextPkg.document);
    setDoc(clonedDoc);
    setModelName(sourceModel?.builtin ? `${nextPkg.name} Remix` : nextPkg.name);
    setEditingTarget(sourceModel);
    const posMap: Record<string, Vec2> = {};
    for (const l of clonedDoc.Layers) posMap[l.Id] = [...l.Position];
    setBaseLayerPositions(posMap);
    setRawLayerSources(rawSources ?? {});
    const headId =
      clonedDoc.Layers.find((l) => l.Id === clonedDoc.Rig.Head.Layer)?.Id ??
      clonedDoc.Layers[clonedDoc.Layers.length - 1]?.Id ??
      '';
    setSelectedLayerId(headId);
    setBasePhysics(
      structuredClone(clonedDoc.Physics?.length ? clonedDoc.Physics : DEFAULT_LEAF2D_PHYSICS),
    );
    setPhysStiffness(1);
    setPhysDamping(1);
    setPhysSwing(1);
    setActiveExpressions(new Set());
    setMotionCommand(null);
    setTalkSim(false);
    setShowcaseMode(false);
    setCompareOriginal(false);
    setDraftNeutral(undefined);
    setCalibrationFeedback(null);
    setManualParams({ ...DEFAULT_STUDIO_PARAMS });
    releaseAutoTracking();
    setDriveMode('mouse');
    setZoom(1);
    setPan([0, 0]);
    setStructuralVersion((v) => v + 1);
    setLeftTab('layers');
  }

  function handleExitStudio() {
    if (saving) return;
    opIdRef.current += 1;
    setBusyStep(0);
    setBusyLabel('');
    onClose();
  }

  function handleCancelPipeline() {
    opIdRef.current += 1;
    setBusyStep(0);
    setBusyLabel('');
  }

  async function openExistingIntoStudio(entry: ModelInfo) {
    const op = ++opIdRef.current;
    setError('');
    setBusyStep(3);
    setBusyLabel(t('studio.loadingModel'));
    try {
      const loaded = await onLoadExistingModel(entry);
      if (opIdRef.current !== op) return;
      const refFile = loaded.document.Reference?.File;
      const refBytes = refFile ? loaded.files.get(refFile) : undefined;
      if (refFile && refBytes) {
        const refMime = /\.jpe?g$/i.test(refFile)
          ? 'image/jpeg'
          : /\.webp$/i.test(refFile)
            ? 'image/webp'
            : 'image/png';
        setAiReferenceBytes({ bytes: refBytes, mimeType: refMime });
      } else {
        setAiReferenceBytes(null);
      }
      hydrateStudioPackage(loaded, entry);
      flashStatus(t('aiAvatar.loadedEditNotice', { name: entry.name }));
    } catch (err) {
      if (opIdRef.current !== op) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (opIdRef.current === op) {
        setBusyStep(0);
        setBusyLabel('');
      }
    }
  }

  function resetProjectToEmpty() {
    opIdRef.current += 1;
    projectGenRef.current += 1;
    docRevisionRef.current += 1;
    setBusyStep(0);
    setBusyLabel('');
    setPkg(null);
    setDoc(null);
    setEditingTarget(null);
    setSelectedLayerId('');
    setRawLayerSources({});
    setBaseLayerPositions({});
    setActiveExpressions(new Set());
    setMotionCommand(null);
    setTalkSim(false);
    setShowcaseMode(false);
    setCompareOriginal(false);
    setAiReferenceBytes(null);
    setDraftNeutral(undefined);
    setCalibrationFeedback(null);
    setShowRig(false);
    setWireframe(false);
    setManualParams({ ...DEFAULT_STUDIO_PARAMS });
    releaseAutoTracking();
    setDriveMode('mouse');
    setZoom(1);
    setPan([0, 0]);
    setLeftTab('source');
    setError('');
  }

  function focusOnFace() {
    if (!doc) return;
    const headLayer = doc.Layers.find((l) => l.Id === doc.Rig.Head.Layer) ?? doc.Layers[0];
    if (!headLayer) return;
    const faceSceneX =
      headLayer.Position[0] +
      (doc.Rig.Head.Sphere.Center[0] - headLayer.Anchor[0]) * headLayer.Scale;
    const faceSceneY =
      headLayer.Position[1] +
      (doc.Rig.Head.Sphere.Center[1] - headLayer.Anchor[1]) * headLayer.Scale;
    const headDiameter = Math.max(
      doc.Rig.Head.Sphere.Radius[0] * 2.4,
      doc.Rig.Head.Sphere.Radius[1] * 2.4,
    );
    const desiredZoom = Math.max(
      1.25,
      Math.min(2.6, Number(((doc.Canvas.Height * 0.44) / Math.max(60, headDiameter)).toFixed(2))),
    );
    // Match Live2DStudioCanvas fitModel scaling across both viewport width and height.
    const approxCanvasW = Math.max(320, window.innerWidth - 616);
    const approxCanvasH = Math.max(320, window.innerHeight - 150);
    const baseScale = Math.min(
      (approxCanvasW * 0.86) / doc.Canvas.Width,
      (approxCanvasH * 0.88) / doc.Canvas.Height,
    );
    const panX = Math.round((doc.Canvas.Width / 2 - faceSceneX) * baseScale * desiredZoom);
    const panY = Math.round((doc.Canvas.Height / 2 - faceSceneY) * baseScale * desiredZoom);
    setZoom(desiredZoom);
    setPan([panX, panY]);
  }

  async function pickImages(
    multiple: boolean,
    inputRef: React.RefObject<HTMLInputElement | null>,
  ): Promise<PickedImageFile[]> {
    if (picking) return [];
    setPicking(true);
    setError('');
    try {
      if (native) {
        return await invoke<PickedImageFile[]>('choose_image_files', { multiple });
      }
      return await new Promise<PickedImageFile[]>((resolve) => {
        const input = inputRef.current;
        if (!input) return resolve([]);
        let settled = false;
        const finish = (files: PickedImageFile[]) => {
          if (settled) return;
          settled = true;
          input.onchange = null;
          input.removeEventListener('cancel', onCancel);
          window.removeEventListener('focus', onFocus);
          resolve(files);
        };
        const onCancel = () => finish([]);
        const onFocus = () => {
          setTimeout(() => {
            if (!settled && (!input.files || input.files.length === 0)) finish([]);
          }, 300);
        };
        input.value = '';
        input.onchange = async () => finish(await readBrowserFiles(input.files));
        input.addEventListener('cancel', onCancel, { once: true });
        window.addEventListener('focus', onFocus, { once: true });
        input.click();
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return [];
    } finally {
      setPicking(false);
    }
  }

  function toStaged(file: PickedImageFile, index: number, total: number): StagedLayer {
    const bytes = base64ToUint8(file.dataBase64);
    const url = URL.createObjectURL(
      new Blob(
        [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
        { type: file.mimeType },
      ),
    );
    stagedUrlsRef.current.add(url);
    const stem = file.name.replace(/\.[^.]+$/, '');
    return {
      id: `layer-${Date.now()}-${index}`,
      name: stem || `Layer ${index + 1}`,
      role: inferLayerRole(stem, index, total),
      bytes,
      mimeType: file.mimeType,
      previewUrl: url,
    };
  }

  function applyPickedSingleFile(file: PickedImageFile) {
    const prevName = singleImage?.name;
    if (singleImage) {
      URL.revokeObjectURL(singleImage.previewUrl);
      stagedUrlsRef.current.delete(singleImage.previewUrl);
    }
    const staged = toStaged(file, 0, 1);
    setSingleImage(staged);
    if (!pkgRef.current) {
      const nextName =
        !modelName || modelName === 'Mori' || (prevName && modelName === prevName)
          ? staged.name
          : modelName;
      setModelName(nextName);
    }
  }

  function clearSingleImage() {
    if (singleImage) {
      URL.revokeObjectURL(singleImage.previewUrl);
      stagedUrlsRef.current.delete(singleImage.previewUrl);
    }
    setSingleImage(null);
    if (pkg && doc && doc.Layers.length === 1 && !editingTarget) {
      resetProjectToEmpty();
    }
  }

  async function appendPickedFilesToActiveProject(files: PickedImageFile[]) {
    const gen = projectGenRef.current;
    const basePkg = pkgRef.current;
    const baseDoc = docRef.current;
    if (!basePkg || !baseDoc || !files.length) return;

    const stagedResults: {
      layer: Leaf2DLayerSpec;
      fileBytes: Uint8Array;
      raw: RawLayerSource;
    }[] = [];
    let scratchPkg: Leaf2DPackage = {
      ...basePkg,
      name: modelNameRef.current,
      document: structuredClone(baseDoc),
      files: new Map(basePkg.files),
    };
    for (const file of files) {
      const bytes = base64ToUint8(file.dataBase64);
      const stem = file.name.replace(/\.[^.]+$/, '');
      const res = await appendLayerToPackage(
        scratchPkg,
        { name: stem || 'Layer', bytes, mimeType: file.mimeType },
        { removeBackground: autoRemoveBg, tolerance: mattingTolerance },
      );
      if (projectGenRef.current !== gen) return;
      const pngBytes = res.pkg.files.get(res.layer.File);
      if (pngBytes) {
        stagedResults.push({
          layer: res.layer,
          fileBytes: pngBytes,
          raw: {
            bytes,
            mimeType: file.mimeType,
            removeBackground: autoRemoveBg,
            tolerance: mattingTolerance,
            hadNativeAlpha: res.hadNativeAlpha,
          },
        });
      }
      scratchPkg = res.pkg;
    }

    if (projectGenRef.current !== gen || !stagedResults.length) return;
    const latestPkg = pkgRef.current;
    const latestDoc = docRef.current;
    if (!latestPkg || !latestDoc) return;

    const mergedFiles = new Map(latestPkg.files);
    const mergedDoc = structuredClone(latestDoc);
    const existingIds = new Set(mergedDoc.Layers.map((l) => l.Id));
    const existingFiles = new Set(mergedDoc.Layers.map((l) => l.File));
    const addedRaw: Record<string, RawLayerSource> = {};
    let lastId = selectedLayerIdRef.current;

    for (const item of stagedResults) {
      const layer = structuredClone(item.layer);
      let id = layer.Id;
      let n = 2;
      while (existingIds.has(id)) {
        id = `${layer.Id}_${n++}`;
      }
      layer.Id = id;
      existingIds.add(id);

      let filePath = layer.File;
      let fn = 2;
      while (existingFiles.has(filePath) || mergedFiles.has(filePath)) {
        filePath = `layers/${id}_${fn++}.png`;
      }
      layer.File = filePath;
      existingFiles.add(filePath);

      mergedFiles.set(filePath, item.fileBytes);
      mergedDoc.Layers.push(layer);
      addedRaw[id] = item.raw;
      lastId = id;
    }

    docRevisionRef.current += 1;
    const mergedPkg: Leaf2DPackage = {
      ...latestPkg,
      name: modelNameRef.current,
      document: mergedDoc,
      files: mergedFiles,
    };
    setPkg(mergedPkg);
    setDoc(structuredClone(mergedDoc));
    setBaseLayerPositions((prev) => {
      const next = { ...prev };
      for (const l of mergedDoc.Layers) {
        if (!next[l.Id]) next[l.Id] = [...l.Position];
      }
      return next;
    });
    setRawLayerSources((prev) => ({ ...prev, ...addedRaw }));
    setSelectedLayerId(lastId);
    setStructuralVersion((v) => v + 1);
    flashStatus(t('aiAvatar.layerAddedToast', { count: stagedResults.length }));
  }

  dropActionRef.current = async (paths: string[]) => {
    if (!native || !paths.length || isBusy || picking) return;
    try {
      const files = await invoke<PickedImageFile[]>('read_image_paths', { paths });
      if (!files.length) return;
      if (leftTab === 'layers' && pkgRef.current && docRef.current) {
        await appendPickedFilesToActiveProject(files);
      } else if (files.length === 1 && sourceMode !== 'layers') {
        setLeftTab('source');
        setSourceMode('single');
        applyPickedSingleFile(files[0]);
      } else {
        setLeftTab('source');
        setSourceMode('layers');
        const next = files.map((f, i) =>
          toStaged(f, stagedLayers.length + i, stagedLayers.length + files.length),
        );
        setStagedLayers((prev) => [...prev, ...next]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  async function runAiLayerSplit(
    portraitBytes: Uint8Array,
    portraitMime: string,
    op: number,
    tolerance: number,
  ): Promise<{
    layers: AutoRigLayerInput[];
    exactLandmarks?: DetectedFacialLandmarks;
    mouthMode?: 'layer' | 'procedural';
  }> {
    const refInput = [{ mimeType: portraitMime, dataBase64: uint8ToBase64(portraitBytes) }];
    setBusyStep(2);

    // Only attempt experimental single-shot `outputLayers` on official Google Gemini endpoints;
    // OpenAI Images / Chat and third-party Gemini proxies return a single image per call so go
    // straight to our 2-wave fine decomposition pipeline!
    const baseLower = (settings.aiApiBaseUrl ?? '').trim().toLowerCase().replace(/\/+$/, '');
    const isGeminiNative =
      baseLower.includes('googleapis.com') &&
      (settings.aiApiProtocol === 'gemini' || settings.aiApiProtocol === 'auto');

    if (isGeminiNative) {
      setBusyLabel(t('aiAvatar.stepSplitting'));
      const nativeRes = await invoke<AiImageResponse>('ai_generate_image', {
        baseUrl: settings.aiApiBaseUrl,
        apiKey: settings.aiApiKey,
        model: settings.aiApiModel,
        prompt: buildNativeSplitPrompt(),
        referenceImages: refInput,
        outputLayers: true,
        aspectRatio: '3:4',
        protocol: settings.aiApiProtocol,
      });
      if (opIdRef.current !== op) return { layers: [] };

      if (nativeRes.images.length >= 4) {
        const backHair = {
          bytes: base64ToUint8(nativeRes.images[0].dataBase64),
          mimeType: nativeRes.images[0].mimeType,
        };
        const headFull = {
          bytes: base64ToUint8(nativeRes.images[1].dataBase64),
          mimeType: nativeRes.images[1].mimeType,
        };
        const body = {
          bytes: base64ToUint8(nativeRes.images[2].dataBase64),
          mimeType: nativeRes.images[2].mimeType,
        };
        const frontHair = {
          bytes: base64ToUint8(nativeRes.images[3].dataBase64),
          mimeType: nativeRes.images[3].mimeType,
        };
        const decomposed = await decomposeFineAiLayers({
          backHair,
          body,
          headFull,
          frontHair,
          tolerance,
        });
        if (opIdRef.current !== op) return { layers: [] };
        const extras: AutoRigLayerInput[] = nativeRes.images.slice(4, 6).map((img, i) => ({
          id: i === 0 ? 'accessory' : `layer_${i + 5}`,
          name: i === 0 ? 'Accessory' : `Layer ${i + 5}`,
          role: i === 0 ? 'accessory' : 'custom',
          bytes: base64ToUint8(img.dataBase64),
          mimeType: img.mimeType,
        }));
        return {
          ...decomposed,
          layers: [...decomposed.layers, ...extras],
        };
      }
    }

    // Wave 1: Split structural base layers (`head`, `back_hair`, `body`, `bangs`) with 2x concurrency!
    const parts: {
      key: 'back_hair' | 'head' | 'body' | 'bangs';
      role: Leaf2DLayerRole;
      name: string;
      labelKey: MessageKey;
    }[] = [
      { key: 'head', role: 'head', name: 'Head & Face', labelKey: 'aiAvatar.roleHead' },
      { key: 'back_hair', role: 'backHair', name: 'Back Hair', labelKey: 'aiAvatar.roleBackHair' },
      { key: 'body', role: 'body', name: 'Body & Outfit', labelKey: 'aiAvatar.roleBody' },
      { key: 'bangs', role: 'bangs', name: 'Front Hair', labelKey: 'aiAvatar.roleBangs' },
    ];
    const baseParts: Partial<
      Record<'back_hair' | 'head' | 'body' | 'bangs', { bytes: Uint8Array; mimeType: string }>
    > = {};

    let completed = 0;
    for (let i = 0; i < parts.length; i += 2) {
      if (opIdRef.current !== op) return { layers: [] };
      const batch = parts.slice(i, i + 2);
      setBusyLabel(
        t('aiAvatar.stepSplittingPart', {
          current: Math.min(parts.length, completed + 1),
          total: parts.length,
          part: batch.map((p) => t(p.labelKey)).join(' / '),
        }),
      );
      const batchRes = await Promise.all(
        batch.map(async (p) => {
          const res = await invoke<AiImageResponse>('ai_generate_image', {
            baseUrl: settings.aiApiBaseUrl,
            apiKey: settings.aiApiKey,
            model: settings.aiApiModel,
            prompt: buildSinglePassSplitPrompt(p.key),
            referenceImages: refInput,
            outputLayers: false,
            aspectRatio: '3:4',
            protocol: settings.aiApiProtocol,
          });
          const first = res.images[0];
          return first
            ? { key: p.key, bytes: base64ToUint8(first.dataBase64), mimeType: first.mimeType }
            : null;
        }),
      );
      if (opIdRef.current !== op) return { layers: [] };
      for (const item of batchRes) {
        if (item) baseParts[item.key] = { bytes: item.bytes, mimeType: item.mimeType };
      }
      completed += batch.length;
    }

    if (!baseParts.head) {
      return {
        layers: parts
          .filter((p) => baseParts[p.key])
          .map((p) => ({
            id: p.key,
            name: p.name,
            role: p.role,
            bytes: baseParts[p.key]!.bytes,
            mimeType: baseParts[p.key]!.mimeType,
          })),
      };
    }

    // Wave 2: Fine facial decomposition from `head_full` (4 concurrent calls: blank face + no-iris sclera + artist-drawn closed eyes + AI open mouth)!
    // Uses Promise.allSettled so even if an optional facial call fails, the pipeline still finishes cleanly.
    setBusyStep(3);
    setBusyLabel(t('aiAvatar.stepSplittingFacial'));
    const headRef = [
      { mimeType: baseParts.head.mimeType, dataBase64: uint8ToBase64(baseParts.head.bytes) },
    ];
    const [blankSettled, noIrisSettled, eyesClosedSettled, mouthOpenSettled] =
      await Promise.allSettled(
        (['head_blank', 'head_no_iris', 'head_eyes_closed', 'head_mouth_open'] as const).map(
          async (kind) => {
            const res = await invoke<AiImageResponse>('ai_generate_image', {
              baseUrl: settings.aiApiBaseUrl,
              apiKey: settings.aiApiKey,
              model: settings.aiApiModel,
              prompt: buildFacialRefinementPrompt(kind),
              referenceImages: headRef,
              outputLayers: false,
              aspectRatio: '3:4',
              protocol: settings.aiApiProtocol,
            });
            const first = res.images[0];
            return first
              ? { bytes: base64ToUint8(first.dataBase64), mimeType: first.mimeType }
              : undefined;
          },
        ),
      );
    if (opIdRef.current !== op) return { layers: [] };

    const headBlank = blankSettled.status === 'fulfilled' ? blankSettled.value : undefined;
    const headNoIris = noIrisSettled.status === 'fulfilled' ? noIrisSettled.value : undefined;
    const headEyesClosed =
      eyesClosedSettled.status === 'fulfilled' ? eyesClosedSettled.value : undefined;
    const headMouthOpen =
      mouthOpenSettled.status === 'fulfilled' ? mouthOpenSettled.value : undefined;

    return decomposeFineAiLayers({
      backHair: baseParts.back_hair,
      body: baseParts.body,
      headFull: baseParts.head,
      frontHair: baseParts.bangs,
      headBlank,
      headNoIris,
      headEyesClosed,
      headMouthOpen,
      tolerance,
    });
  }

  const isLocalEndpoint = /^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(
    (settings.aiApiBaseUrl ?? '').trim(),
  );
  const hasApiKey = (settings.aiApiKey ?? '').trim().length > 0;
  const hasApiAuth = hasApiKey || isLocalEndpoint;

  async function handleAiGenerate() {
    setError('');
    if (!native) {
      setError(t('aiAvatar.apiNeedsDesktop'));
      return;
    }
    if (!hasApiAuth) {
      setApiSettingsOpen(true);
      setError(t('aiAvatar.missingApiKey'));
      setTimeout(() => apiKeyInputRef.current?.focus(), 60);
      return;
    }
    if (!prompt.trim()) {
      setError(t('aiAvatar.missingPrompt'));
      return;
    }
    const op = ++opIdRef.current;
    const style = STYLE_OPTIONS.find((s) => s.id === styleId) ?? STYLE_OPTIONS[0];
    setBusyStep(1);
    setBusyLabel(t('aiAvatar.stepPortrait'));
    try {
      const portrait = await invoke<AiImageResponse>('ai_generate_image', {
        baseUrl: settings.aiApiBaseUrl,
        apiKey: settings.aiApiKey,
        model: settings.aiApiModel,
        prompt: buildPortraitPrompt(prompt, style.prompt),
        referenceImages: [],
        outputLayers: false,
        aspectRatio: '3:4',
        protocol: settings.aiApiProtocol,
      });
      if (opIdRef.current !== op) return;
      const baseImg = portrait.images[0];
      const baseBytes = base64ToUint8(baseImg.dataBase64);

      let layerInputs: AutoRigLayerInput[];
      let exactLandmarks: DetectedFacialLandmarks | undefined;
      let mouthMode: 'layer' | 'procedural' | undefined;
      if (layeredSplit) {
        const split = await runAiLayerSplit(baseBytes, baseImg.mimeType, op, mattingTolerance);
        layerInputs = split.layers;
        exactLandmarks = split.exactLandmarks;
        mouthMode = split.mouthMode;
        if (opIdRef.current !== op || !layerInputs.length) return;
      } else {
        layerInputs = [
          {
            id: 'character',
            name: modelName || 'Character',
            role: 'head',
            bytes: baseBytes,
            mimeType: baseImg.mimeType,
          },
        ];
      }

      setBusyStep(4);
      setBusyLabel(t('aiAvatar.stepRigging'));
      const built = await buildLeaf2DPackage({
        name: modelName || 'AI Avatar',
        layers: layerInputs,
        reference: layeredSplit ? { bytes: baseBytes, mimeType: baseImg.mimeType } : undefined,
        exactLandmarks,
        mouthMode,
        autoRemoveBackground: true,
        mattingTolerance,
        generator: `VTubeLeaf Live2D Studio (${settings.aiApiModel || settings.aiApiProtocol})`,
      });
      if (opIdRef.current !== op) return;
      const rawMap: Record<string, RawLayerSource> = {};
      for (const layer of built.document.Layers) {
        const match = layerInputs.find((x) => x.id === layer.Id || x.role === layer.Role);
        if (match) {
          rawMap[layer.Id] = {
            bytes: match.bytes,
            mimeType: match.mimeType ?? 'image/png',
            removeBackground: true,
            tolerance: mattingTolerance,
            hadNativeAlpha: built.layerNativeAlpha?.[layer.Id],
          };
        }
      }
      setAiReferenceBytes({ bytes: baseBytes, mimeType: baseImg.mimeType });
      hydrateStudioPackage(built, null, rawMap);
      flashStatus(t('aiAvatar.rigCompleteToast'));
    } catch (err) {
      if (opIdRef.current !== op) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (opIdRef.current === op) {
        setBusyStep(0);
        setBusyLabel('');
      }
    }
  }

  async function handleRigSingle(overrideImage?: StagedLayer, overrideName?: string) {
    const targetImage = overrideImage ?? singleImage;
    const sourceBytes = targetImage?.bytes ?? aiReferenceBytes?.bytes;
    const sourceMime = targetImage?.mimeType ?? aiReferenceBytes?.mimeType ?? 'image/png';
    const sourceName = overrideName ?? modelName ?? targetImage?.name ?? 'Character';
    if (!sourceBytes) return;
    setError('');
    if (!native || !hasApiAuth) {
      if (native) {
        if (leftTab !== 'source') {
          setLeftTab('source');
          setSourceMode('single');
        }
        setApiSettingsOpen(true);
        setError(t('aiAvatar.missingApiKey'));
        setTimeout(() => apiKeyInputRef.current?.focus(), 60);
      } else {
        setError(t('aiAvatar.apiNeedsDesktop'));
      }
      return;
    }
    const op = ++opIdRef.current;
    setBusyStep(2);
    setBusyLabel(t('aiAvatar.stepSplitting'));
    try {
      const split = await runAiLayerSplit(sourceBytes, sourceMime, op, mattingTolerance);
      const layerInputs = split.layers;
      if (opIdRef.current !== op || !layerInputs.length) return;
      setBusyStep(4);
      setBusyLabel(t('aiAvatar.stepRigging'));
      const built = await buildLeaf2DPackage({
        name: sourceName || targetImage?.name || 'Character',
        layers: layerInputs,
        reference: { bytes: sourceBytes, mimeType: sourceMime },
        exactLandmarks: split.exactLandmarks,
        mouthMode: split.mouthMode,
        autoRemoveBackground: autoRemoveBg,
        mattingTolerance,
      });
      if (opIdRef.current !== op) return;
      const rawMap: Record<string, RawLayerSource> = {};
      for (const layer of built.document.Layers) {
        const match = layerInputs.find((x) => x.id === layer.Id || x.role === layer.Role);
        if (match) {
          rawMap[layer.Id] = {
            bytes: match.bytes,
            mimeType: match.mimeType ?? 'image/png',
            removeBackground: autoRemoveBg,
            tolerance: mattingTolerance,
            hadNativeAlpha: built.layerNativeAlpha?.[layer.Id],
          };
        }
      }
      setAiReferenceBytes({ bytes: sourceBytes, mimeType: sourceMime });
      hydrateStudioPackage(built, null, rawMap);
      flashStatus(t('aiAvatar.rigCompleteToast'));
    } catch (err) {
      if (opIdRef.current !== op) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (opIdRef.current === op) {
        setBusyStep(0);
        setBusyLabel('');
      }
    }
  }

  async function handleRigLayers() {
    if (!stagedLayers.length) return;
    const op = ++opIdRef.current;
    setError('');
    setBusyStep(4);
    setBusyLabel(t('aiAvatar.stepRigging'));
    try {
      const preparedInputs = stagedLayers.map((l, idx) => ({
        id: `${l.role}_${idx + 1}`,
        name: l.name,
        role: l.role,
        bytes: l.bytes,
        mimeType: l.mimeType,
      }));
      const built = await buildLeaf2DPackage({
        name: modelName || 'Layered Avatar',
        layers: preparedInputs,
        reference: referenceImage
          ? { bytes: referenceImage.bytes, mimeType: referenceImage.mimeType }
          : undefined,
        autoRemoveBackground: autoRemoveBg,
        mattingTolerance,
      });
      if (opIdRef.current !== op) return;
      const srcById = new Map(preparedInputs.map((item) => [item.id, item]));
      const rawMap: Record<string, RawLayerSource> = {};
      for (const layer of built.document.Layers) {
        const src = srcById.get(layer.Id);
        if (src) {
          rawMap[layer.Id] = {
            bytes: src.bytes,
            mimeType: src.mimeType,
            removeBackground: autoRemoveBg,
            tolerance: mattingTolerance,
            hadNativeAlpha: built.layerNativeAlpha?.[layer.Id],
          };
        }
      }
      setAiReferenceBytes(
        referenceImage ? { bytes: referenceImage.bytes, mimeType: referenceImage.mimeType } : null,
      );
      hydrateStudioPackage(built, null, rawMap);
      flashStatus(t('aiAvatar.rigCompleteToast'));
    } catch (err) {
      if (opIdRef.current !== op) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (opIdRef.current === op) {
        setBusyStep(0);
        setBusyLabel('');
      }
    }
  }

  // ---- Live Project Mutation Helpers ----

  function commitDocPatch(updater: (draft: Leaf2DDocument) => void, rebuild = false) {
    docRevisionRef.current += 1;
    setDoc((prev) => {
      if (!prev) return prev;
      const next = structuredClone(prev);
      updater(next);
      return next;
    });
    if (rebuild) setStructuralVersion((v) => v + 1);
  }

  function updateSelectedLayer(updater: (layer: Leaf2DLayerSpec) => void, rebuild = false) {
    if (!selectedLayerId) return;
    commitDocPatch((draft) => {
      const target = draft.Layers.find((l) => l.Id === selectedLayerId);
      if (target) updater(target);
    }, rebuild);
  }

  function updateLayerById(
    layerId: string,
    updater: (layer: Leaf2DLayerSpec) => void,
    rebuild = false,
  ) {
    commitDocPatch((draft) => {
      const target = draft.Layers.find((l) => l.Id === layerId);
      if (target) updater(target);
    }, rebuild);
  }

  function moveLayerOrder(layerId: string, direction: 'forward' | 'backward') {
    commitDocPatch((draft) => {
      const idx = draft.Layers.findIndex((l) => l.Id === layerId);
      if (idx < 0) return;
      // Layers array is back-to-front: higher index = closer to front.
      const nextIdx = direction === 'forward' ? idx + 1 : idx - 1;
      if (nextIdx < 0 || nextIdx >= draft.Layers.length) return;
      const [moved] = draft.Layers.splice(idx, 1);
      draft.Layers.splice(nextIdx, 0, moved);
    });
  }

  function setAsHeadLayer(layerId: string) {
    if (!doc) return;
    commitDocPatch((draft) => {
      draft.Rig.Head.Layer = layerId;
      const target = draft.Layers.find((l) => l.Id === layerId);
      if (target) {
        target.Role = 'head';
        target.Bone = 'head';
      }
    });
    setSelectedLayerId(layerId);
    flashStatus(t('aiAvatar.setAsHeadToast'));
  }

  function deleteLayer(layerId: string) {
    if (!doc || doc.Layers.length <= 1) return;
    const remaining = doc.Layers.filter((l) => l.Id !== layerId);
    const fallbackHead =
      remaining.find((l) => l.Role === 'head')?.Id ?? remaining[remaining.length - 1].Id;
    commitDocPatch((draft) => {
      draft.Layers = draft.Layers.filter((l) => l.Id !== layerId);
      if (draft.Rig.Head.Layer === layerId) draft.Rig.Head.Layer = fallbackHead;
      if (draft.Rig.Neck.Layer === layerId) draft.Rig.Neck.Layer = fallbackHead;
      if (draft.Rig.Waist.Layer === layerId) draft.Rig.Waist.Layer = fallbackHead;
      if (draft.Rig.Body?.Layer === layerId) draft.Rig.Body.Layer = fallbackHead;
    }, true);
    if (selectedLayerId === layerId) setSelectedLayerId(fallbackHead);
  }

  async function handleAddLayerToProject() {
    if (!pkgRef.current || !docRef.current) return;
    setError('');
    try {
      const picked = await pickImages(true, addLayerInputRef);
      if (!picked.length) return;
      await appendPickedFilesToActiveProject(picked);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleReplaceLayerImage(layerId: string) {
    const startGen = projectGenRef.current;
    const startDoc = docRef.current;
    if (!pkgRef.current || !startDoc) return;
    setError('');
    try {
      const picked = await pickImages(false, replaceLayerInputRef);
      const first = picked[0];
      if (!first || projectGenRef.current !== startGen) return;
      const currentDoc = docRef.current;
      const targetLayer = currentDoc?.Layers.find((l) => l.Id === layerId);
      if (!currentDoc || !targetLayer) return;
      const rawBytes = base64ToUint8(first.dataBase64);
      const processed = await reprocessLayerImage(rawBytes, first.mimeType, {
        removeBackground: autoRemoveBg,
        tolerance: mattingTolerance,
        role: targetLayer.Role,
      });
      if (projectGenRef.current !== startGen) return;
      const latestDoc = docRef.current;
      const latestLayer = latestDoc?.Layers.find((l) => l.Id === layerId);
      if (!latestDoc || !latestLayer) return;
      const cw = latestDoc.Canvas.Width;
      const ch = latestDoc.Canvas.Height;
      const nextAnchor: Vec2 = [processed.width / 2, processed.height / 2];
      const sizeChanged =
        Math.abs(latestLayer.Anchor[0] * 2 - processed.width) > 2 ||
        Math.abs(latestLayer.Anchor[1] * 2 - processed.height) > 2;
      const nextScale = sizeChanged
        ? processed.width === cw && processed.height === ch
          ? 1
          : Math.min(cw / processed.width, ch / processed.height)
        : latestLayer.Scale;
      setPkg((prev) => {
        if (!prev) return prev;
        const nextFiles = new Map(prev.files);
        nextFiles.set(latestLayer.File, processed.pngBytes);
        return { ...prev, files: nextFiles };
      });
      commitDocPatch((draft) => {
        const target = draft.Layers.find((l) => l.Id === layerId);
        if (target) {
          target.Anchor = nextAnchor;
          target.Scale = nextScale;
        }
      }, true);
      setRawLayerSources((prev) => ({
        ...prev,
        [layerId]: {
          bytes: rawBytes,
          mimeType: first.mimeType,
          removeBackground: autoRemoveBg,
          tolerance: mattingTolerance,
          hadNativeAlpha: processed.hadNativeAlpha,
        },
      }));
      flashStatus(t('aiAvatar.layerReplacedToast', { name: latestLayer.Name }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleReprocessLayerMatting(
    layerId: string,
    removeBg: boolean,
    tolerance: number,
  ) {
    const src = rawLayerSources[layerId];
    const startGen = projectGenRef.current;
    const activePkg = pkgRef.current;
    const activeDoc = docRef.current;
    if (!activePkg || !activeDoc || !src) return;
    const targetLayer = activeDoc.Layers.find((l) => l.Id === layerId);
    if (!targetLayer) return;
    const group = src.mattingGroup;
    const groupRoles: Leaf2DLayerRole[] =
      group === 'backHair'
        ? ['backHair', 'hairTailL', 'hairTailR']
        : group === 'frontHair'
          ? ['bangs', 'hair', 'hairSideL', 'hairSideR']
          : [];
    setRawLayerSources((prev) => {
      const next = { ...prev };
      if (group && groupRoles.length) {
        for (const l of activeDoc.Layers) {
          if (groupRoles.includes(l.Role) && prev[l.Id]?.mattingGroup === group) {
            next[l.Id] = { ...prev[l.Id], removeBackground: removeBg, tolerance };
          }
        }
      } else {
        const current = prev[layerId] ?? src;
        next[layerId] = { ...current, removeBackground: removeBg, tolerance };
      }
      return next;
    });
    try {
      if (group === 'backHair' || group === 'frontHair') {
        const snapshotPkg: Leaf2DPackage = {
          ...activePkg,
          document: structuredClone(activeDoc),
          files: new Map(activePkg.files),
        };
        const resplit =
          group === 'backHair'
            ? await resplitBackHairForPackage(
                src.bytes,
                src.mimeType,
                snapshotPkg,
                tolerance,
                removeBg,
              )
            : await resplitFrontHairForPackage(
                src.bytes,
                src.mimeType,
                snapshotPkg,
                tolerance,
                removeBg,
              );
        if (projectGenRef.current !== startGen) return;
        const latestDoc = docRef.current;
        if (!latestDoc) return;
        docRevisionRef.current += 1;
        setRawLayerSources((prev) => {
          const next = { ...prev };
          for (const l of latestDoc.Layers) {
            if (groupRoles.includes(l.Role) && prev[l.Id]?.mattingGroup === group) {
              next[l.Id] = {
                ...prev[l.Id],
                removeBackground: removeBg,
                tolerance,
                hadNativeAlpha: resplit.hadNativeAlpha,
              };
            }
          }
          return next;
        });
        setPkg((prev) => {
          if (!prev) return prev;
          const nextFiles = new Map(prev.files);
          for (const [file, bytes] of resplit.updates) {
            nextFiles.set(file, bytes);
          }
          return { ...prev, files: nextFiles };
        });
        setStructuralVersion((v) => v + 1);
        return;
      }

      const processed = await reprocessLayerImage(src.bytes, src.mimeType, {
        removeBackground: removeBg,
        tolerance,
        role: targetLayer.Role,
      });
      if (projectGenRef.current !== startGen) return;
      const latestLayer = docRef.current?.Layers.find((l) => l.Id === layerId);
      if (!latestLayer) return;
      docRevisionRef.current += 1;
      setRawLayerSources((prev) => {
        const current = prev[layerId] ?? src;
        return {
          ...prev,
          [layerId]: {
            ...current,
            removeBackground: removeBg,
            tolerance,
            hadNativeAlpha: processed.hadNativeAlpha,
          },
        };
      });
      setPkg((prev) => {
        if (!prev) return prev;
        const nextFiles = new Map(prev.files);
        nextFiles.set(latestLayer.File, processed.pngBytes);
        return { ...prev, files: nextFiles };
      });
      setStructuralVersion((v) => v + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRegenerateSingleLayerWithAi(layer: Leaf2DLayerSpec) {
    const startGen = projectGenRef.current;
    if (!pkgRef.current || !docRef.current || !aiReferenceBytes || !native || !hasApiAuth) return;
    const partMap: Partial<Record<Leaf2DLayerRole, 'back_hair' | 'head' | 'body' | 'bangs'>> = {
      backHair: 'back_hair',
      hairTailL: 'back_hair',
      hairTailR: 'back_hair',
      head: 'head',
      body: 'body',
      bangs: 'bangs',
      hair: 'bangs',
      hairSideL: 'bangs',
      hairSideR: 'bangs',
    };
    const partKey = partMap[layer.Role];
    if (!partKey) return;
    const op = ++opIdRef.current;
    setError('');
    setBusyStep(2);
    setBusyLabel(t('aiAvatar.regeneratingLayer', { name: layer.Name }));
    try {
      const res = await invoke<AiImageResponse>('ai_generate_image', {
        baseUrl: settings.aiApiBaseUrl,
        apiKey: settings.aiApiKey,
        model: settings.aiApiModel,
        prompt: buildSinglePassSplitPrompt(partKey),
        referenceImages: [
          {
            mimeType: aiReferenceBytes.mimeType,
            dataBase64: uint8ToBase64(aiReferenceBytes.bytes),
          },
        ],
        outputLayers: false,
        aspectRatio: '3:4',
        protocol: settings.aiApiProtocol,
      });
      if (opIdRef.current !== op || projectGenRef.current !== startGen) return;
      const first = res.images[0];
      if (!first) return;
      const latestPkg = pkgRef.current;
      const latestDoc = docRef.current;
      if (!latestPkg || !latestDoc) return;
      const rawBytes = base64ToUint8(first.dataBase64);
      const snapshotPkg: Leaf2DPackage = {
        ...latestPkg,
        document: structuredClone(latestDoc),
        files: new Map(latestPkg.files),
      };

      if (partKey === 'back_hair' || partKey === 'bangs') {
        const resplit =
          partKey === 'back_hair'
            ? await resplitBackHairForPackage(
                rawBytes,
                first.mimeType,
                snapshotPkg,
                mattingTolerance,
                true,
              )
            : await resplitFrontHairForPackage(
                rawBytes,
                first.mimeType,
                snapshotPkg,
                mattingTolerance,
                true,
              );
        if (opIdRef.current !== op || projectGenRef.current !== startGen) return;
        const currentDoc = docRef.current;
        if (!currentDoc) return;
        docRevisionRef.current += 1;
        setPkg((prev) => {
          if (!prev) return prev;
          const nextFiles = new Map(prev.files);
          for (const [file, bytes] of resplit.updates) {
            nextFiles.set(file, bytes);
          }
          return { ...prev, files: nextFiles };
        });
        const group: 'backHair' | 'frontHair' = partKey === 'back_hair' ? 'backHair' : 'frontHair';
        const roles: Leaf2DLayerRole[] =
          partKey === 'back_hair'
            ? ['backHair', 'hairTailL', 'hairTailR']
            : ['bangs', 'hair', 'hairSideL', 'hairSideR'];
        setRawLayerSources((prev) => {
          const next = { ...prev };
          for (const l of currentDoc.Layers) {
            if (roles.includes(l.Role)) {
              next[l.Id] = {
                bytes: rawBytes,
                mimeType: first.mimeType,
                removeBackground: true,
                tolerance: mattingTolerance,
                hadNativeAlpha: resplit.hadNativeAlpha,
                mattingGroup: group,
              };
            }
          }
          return next;
        });
      } else {
        const processed = await reprocessLayerImage(rawBytes, first.mimeType, {
          removeBackground: true,
          tolerance: mattingTolerance,
          role: layer.Role,
        });
        if (opIdRef.current !== op || projectGenRef.current !== startGen) return;
        const currentLayer = docRef.current?.Layers.find((l) => l.Id === layer.Id);
        if (!currentLayer) return;
        docRevisionRef.current += 1;
        setPkg((prev) => {
          if (!prev) return prev;
          const nextFiles = new Map(prev.files);
          nextFiles.set(currentLayer.File, processed.pngBytes);
          return { ...prev, files: nextFiles };
        });
        setRawLayerSources((prev) => ({
          ...prev,
          [layer.Id]: {
            bytes: rawBytes,
            mimeType: first.mimeType,
            removeBackground: true,
            tolerance: mattingTolerance,
            hadNativeAlpha: processed.hadNativeAlpha,
          },
        }));
      }
      setStructuralVersion((v) => v + 1);
      flashStatus(t('aiAvatar.layerRegeneratedToast', { name: layer.Name }));
    } catch (err) {
      if (opIdRef.current !== op) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (opIdRef.current === op) {
        setBusyStep(0);
        setBusyLabel('');
      }
    }
  }

  async function handleAutoRedetectFace() {
    if (!pkg || !doc) return;
    const headLayer = doc.Layers.find((l) => l.Id === doc.Rig.Head.Layer) ?? doc.Layers[0];
    if (!headLayer) return;
    const headBytes = pkg.files.get(headLayer.File);
    if (!headBytes) return;
    const op = ++opIdRef.current;
    setError('');
    setBusyStep(4);
    setBusyLabel(t('aiAvatar.stepRigging'));
    try {
      const isHeadOnly = doc.Layers.length > 1 && headLayer.Role === 'head';
      const landmarks = await detectLandmarksOnImage(headBytes, 'image/png', isHeadOnly);
      if (opIdRef.current !== op) return;
      const bodyLayer = doc.Layers.find((l) => l.Role === 'body');
      const waistLayer = doc.Layers.find((l) => l.Role === 'legs') ?? bodyLayer ?? headLayer;
      const nextRig = buildRigSpecFromLandmarks({
        headLayerId: headLayer.Id,
        bodyLayerId: bodyLayer?.Id,
        waistLayerId: waistLayer.Id,
        canvasWidth: doc.Canvas.Width,
        canvasHeight: doc.Canvas.Height,
        landmarks,
        mouthMode: doc.Rig.Head.Mouth.Mode ?? 'procedural',
      });
      commitDocPatch((draft) => {
        draft.Rig = nextRig;
      });
      setShowRig(true);
      flashStatus(t('aiAvatar.redetectedToast'));
    } catch (err) {
      if (opIdRef.current !== op) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (opIdRef.current === op) {
        setBusyStep(0);
        setBusyLabel('');
      }
    }
  }

  function applyPhysicsMultipliers(stiff: number, damp: number, swing: number) {
    setPhysStiffness(stiff);
    setPhysDamping(damp);
    setPhysSwing(swing);
    commitDocPatch((draft) => {
      draft.Physics = basePhysics.map((spec) => ({
        ...spec,
        Stiffness: Number((spec.Stiffness * stiff).toFixed(2)),
        Damping: Number((spec.Damping * damp).toFixed(2)),
        GravityGain:
          spec.GravityGain !== undefined
            ? Number((spec.GravityGain * swing).toFixed(4))
            : undefined,
        HeadXVelGain:
          spec.HeadXVelGain !== undefined
            ? Number((spec.HeadXVelGain * swing).toFixed(5))
            : undefined,
        HeadZVelGain:
          spec.HeadZVelGain !== undefined
            ? Number((spec.HeadZVelGain * swing).toFixed(5))
            : undefined,
        WindGain:
          spec.WindGain !== undefined ? Number((spec.WindGain * swing).toFixed(3)) : undefined,
      }));
    });
  }

  function setParamSlider<K extends keyof StudioManualParams>(key: K, value: number) {
    if (showcaseMode) setShowcaseMode(false);
    if (key !== 'wind' && driveMode !== 'manual') {
      releaseAutoTracking();
      setDriveMode('manual');
    }
    setManualParams((prev) => ({ ...prev, [key]: value }));
  }

  async function buildSyncedPackage(): Promise<Leaf2DPackage | null> {
    if (!pkg || !doc) return null;
    const prepared: Leaf2DPackage = {
      ...pkg,
      name: modelName.trim() || pkg.name || 'AI Avatar',
      document: structuredClone(doc),
      files: new Map(pkg.files),
    };
    return await syncLeaf2DPackage(prepared, true);
  }

  async function handleSave(mode: 'new' | 'replace') {
    const startGen = projectGenRef.current;
    const startRev = docRevisionRef.current;
    setError('');
    setSaving(true);
    try {
      const synced = await buildSyncedPackage();
      if (!synced) return;
      const saved =
        mode === 'replace' && editingTarget && !editingTarget.builtin
          ? await onReplaceExisting(editingTarget.id, synced)
          : await onSaveNew(synced);
      if (!saved) {
        if (!native) setError(t('studio.aiSaveNeedsDesktop'));
        return;
      }
      if (projectGenRef.current === startGen && docRevisionRef.current === startRev) {
        onClose();
      } else {
        flashStatus(t('aiAvatar.savedWithPendingEdits'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleExportZip() {
    setError('');
    setExporting(true);
    try {
      const synced = await buildSyncedPackage();
      if (!synced) return;
      const exported = await onExportZip(synced);
      if (exported) flashStatus(t('aiAvatar.exportedZipToast'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  const motionsList = useMemo(() => {
    if (!doc?.FileReferences?.Motions) return [];
    const list: { id: string; group: string; name: string; file: string }[] = [];
    for (const [group, items] of Object.entries(doc.FileReferences.Motions)) {
      items.forEach((item, i) => {
        const stem =
          item.File.split('/')
            .pop()
            ?.replace(/\.motion3\.json$/i, '') ?? `${group}_${i + 1}`;
        list.push({ id: `${group}:${i}`, group, name: stem, file: item.File });
      });
    }
    return list;
  }, [doc]);

  if (!open) return null;

  const isBusy = busyStep > 0;
  const selectedLayer = doc?.Layers.find((l) => l.Id === selectedLayerId) ?? doc?.Layers[0] ?? null;
  const selectedRawSource = selectedLayer ? rawLayerSources[selectedLayer.Id] : undefined;
  const expressions = doc?.FileReferences?.Expressions ?? [];

  // Display layers front-to-back in the Layer Studio stack (topmost visual layer first).
  const layersFrontToBack = doc ? [...doc.Layers].reverse() : [];

  const canReplaceExisting = !!editingTarget && !editingTarget.builtin;
  const activeWorkflowStep = !pkg || leftTab === 'source' ? 1 : rightTab === 'rig' ? 2 : 3;
  const activeSingleLayerId = doc && doc.Layers.length === 1 ? doc.Layers[0].Id : '';
  const activeSingleRaw = activeSingleLayerId ? rawLayerSources[activeSingleLayerId] : undefined;

  const apiSettingsCard = (
    <div className="rounded-xl border border-border bg-[#fcfafd]">
      <button
        id="ai-api-settings-toggle"
        type="button"
        onClick={() => setApiSettingsOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-semibold"
      >
        <span className="truncate">{t('aiAvatar.apiSettings')}</span>
        <span className="flex items-center gap-1.5 shrink-0">
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
              hasApiAuth ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
            }`}
          >
            <span
              className={`size-1.5 rounded-full ${hasApiAuth ? 'bg-emerald-500' : 'bg-amber-500'}`}
            />
            {hasApiAuth ? t('aiAvatar.apiReady') : t('aiAvatar.apiMissing')}
          </span>
          {apiSettingsOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </span>
      </button>
      {apiSettingsOpen && (
        <div className="border-t border-border px-3 py-2.5 space-y-2.5">
          <p className="text-[10.5px] leading-relaxed text-muted-foreground">
            {t('aiAvatar.apiPrivacyNote')}
          </p>
          <div className="space-y-1">
            <label htmlFor="ai-api-protocol" className="text-[11px] font-medium">
              {t('aiAvatar.protocolLabel')}
            </label>
            <Select
              value={settings.aiApiProtocol}
              onValueChange={(value) =>
                onUpdateSetting('aiApiProtocol', value as Settings['aiApiProtocol'])
              }
            >
              <SelectTrigger id="ai-api-protocol" className="min-h-0 h-8 py-0 text-xs bg-white">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t('aiAvatar.protocolAuto')}</SelectItem>
                <SelectItem value="openai-images">{t('aiAvatar.protocolOpenAiImages')}</SelectItem>
                <SelectItem value="gemini">{t('aiAvatar.protocolGemini')}</SelectItem>
                <SelectItem value="openai-chat">{t('aiAvatar.protocolOpenAiChat')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label htmlFor="ai-api-url" className="text-[11px] font-medium">
              {t('aiAvatar.baseUrlLabel')}
            </label>
            <Input
              id="ai-api-url"
              value={settings.aiApiBaseUrl}
              onChange={(e) => onUpdateSetting('aiApiBaseUrl', e.target.value)}
              placeholder={
                settings.aiApiProtocol === 'openai-images'
                  ? 'https://api.openai.com/v1'
                  : settings.aiApiProtocol === 'openai-chat'
                    ? 'https://openrouter.ai/api/v1'
                    : 'https://generativelanguage.googleapis.com/v1beta'
              }
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="ai-api-key" className="text-[11px] font-medium">
              {t('aiAvatar.apiKeyLabel')}
            </label>
            <div className="flex gap-1.5">
              <Input
                ref={apiKeyInputRef}
                id="ai-api-key"
                type={showApiKey ? 'text' : 'password'}
                value={settings.aiApiKey}
                onChange={(e) => onUpdateSetting('aiApiKey', e.target.value)}
                placeholder={isLocalEndpoint ? t('aiAvatar.localKeyOptional') : 'AIza...'}
                className="h-8 text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label={t('aiAvatar.toggleKeyVisibility')}
                onClick={() => setShowApiKey((v) => !v)}
              >
                {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
              </Button>
            </div>
          </div>
          <div className="space-y-1">
            <label htmlFor="ai-api-model" className="text-[11px] font-medium">
              {t('aiAvatar.modelIdLabel')}
            </label>
            <Input
              id="ai-api-model"
              value={settings.aiApiModel}
              onChange={(e) => onUpdateSetting('aiApiModel', e.target.value)}
              placeholder={
                settings.aiApiProtocol === 'openai-images' || isLocalEndpoint
                  ? t('aiAvatar.modelOptionalPlaceholder')
                  : NANO_BANANA_3_MODEL
              }
              className="h-8 text-xs"
            />
            <div className="flex flex-wrap gap-1 pt-0.5">
              <button
                id="ai-model-preset-nb3"
                data-ai-model-preset={NANO_BANANA_3_MODEL}
                type="button"
                onClick={() => onUpdateSetting('aiApiModel', NANO_BANANA_3_MODEL)}
                className="rounded-md border border-border bg-white px-2 py-0.5 font-mono text-[10px] text-muted-foreground hover:border-primary/50 hover:text-foreground"
              >
                Nano Banana 3 · {NANO_BANANA_3_MODEL}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div
      id="live2d-studio"
      data-studio-modal="true"
      role="dialog"
      aria-modal="true"
      aria-labelledby="live2d-studio-title"
      className="fixed inset-0 z-30 flex flex-col bg-[#f7f4f6] text-foreground overflow-hidden"
    >
      {/* Hidden native browser file inputs for non-Tauri / drag-and-drop fallback */}
      <input ref={singleInputRef} type="file" accept="image/*" className="hidden" />
      <input ref={layersInputRef} type="file" accept="image/*" multiple className="hidden" />
      <input ref={refInputRef} type="file" accept="image/*" className="hidden" />
      <input ref={addLayerInputRef} type="file" accept="image/*" multiple className="hidden" />
      <input ref={replaceLayerInputRef} type="file" accept="image/*" className="hidden" />

      {/* ===== TOP STUDIO HEADER BAR ===== */}
      <header className="flex h-[58px] shrink-0 items-center justify-between gap-3 border-b border-border bg-white/95 px-4 shadow-xs">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button
            id="studio-back"
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={handleExitStudio}
            className="gap-1.5 shrink-0"
          >
            <ArrowLeft size={14} aria-hidden="true" />
            {t('aiAvatar.backToStage')}
          </Button>
          <div className="flex items-center gap-2 shrink-0">
            <span className="grid size-8 place-items-center rounded-xl bg-primary/12 text-primary">
              <Wand2 size={17} aria-hidden="true" />
            </span>
            <h1 id="live2d-studio-title" className="text-[14.5px] font-semibold tracking-tight">
              {t('aiAvatar.title')}
            </h1>
          </div>

          <span className="h-5 w-px bg-border shrink-0" aria-hidden="true" />

          <div className="flex items-center gap-2 min-w-0">
            <Input
              id="studio-model-name"
              aria-label={t('aiAvatar.nameLabel')}
              value={modelName}
              onChange={(e) => {
                docRevisionRef.current += 1;
                setModelName(e.target.value);
              }}
              placeholder="Mori"
              className="h-8 w-36 text-xs font-medium bg-background"
            />
            <span className="hidden xl:inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground shrink-0">
              {canReplaceExisting
                ? t('aiAvatar.modeEditing')
                : editingTarget?.builtin
                  ? t('aiAvatar.modeSampleCopy')
                  : t('aiAvatar.modeNew')}
            </span>
          </div>
        </div>

        {/* Center 3-Step Workflow Stepper */}
        <nav
          aria-label={t('aiAvatar.workflowAria')}
          className="hidden lg:flex items-center gap-1 rounded-full border border-border bg-[#fbf8fa] px-1.5 py-1 text-[11px]"
        >
          {(
            [
              { step: 1, label: t('aiAvatar.step1'), onClick: () => setLeftTab('source') },
              {
                step: 2,
                label: t('aiAvatar.step2'),
                disabled: !pkg,
                onClick: () => {
                  setLeftTab('layers');
                  setRightTab('rig');
                  setShowRig(true);
                },
              },
              {
                step: 3,
                label: t('aiAvatar.step3'),
                disabled: !pkg,
                onClick: () => {
                  setLeftTab('layers');
                  setRightTab('params');
                },
              },
            ] as const
          ).map((item, idx) => {
            const done = item.step === 1 && !!pkg;
            const current = activeWorkflowStep === item.step;
            return (
              <div key={item.step} className="flex items-center gap-1">
                {idx > 0 && <span className="text-muted-foreground/50">→</span>}
                <button
                  type="button"
                  disabled={'disabled' in item && item.disabled}
                  onClick={item.onClick}
                  className={`flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-medium transition-colors disabled:opacity-40 ${
                    current
                      ? 'bg-primary text-primary-foreground shadow-xs'
                      : done
                        ? 'text-emerald-700 hover:bg-emerald-50'
                        : 'text-muted-foreground hover:bg-muted'
                  }`}
                >
                  <span
                    className={`grid size-4 place-items-center rounded-full text-[10px] font-bold ${
                      current
                        ? 'bg-white/25 text-white'
                        : done
                          ? 'bg-emerald-600 text-white'
                          : 'bg-muted-foreground/15 text-muted-foreground'
                    }`}
                  >
                    {done && !current ? <Check size={10} /> : item.step}
                  </span>
                  {item.label}
                </button>
              </div>
            );
          })}
        </nav>

        {/* Right Primary Actions */}
        <div className="flex items-center gap-2 shrink-0">
          {pkg && (
            <Button
              id="studio-reset-project"
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={resetProjectToEmpty}
              className="gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              <RotateCcw size={13} aria-hidden="true" />
              {t('aiAvatar.resetProject')}
            </Button>
          )}
          <Button
            id="studio-export-zip"
            type="button"
            variant="outline"
            size="sm"
            disabled={!pkg || isBusy || saving || exporting}
            onClick={() => void handleExportZip()}
            className="gap-1.5 text-xs"
          >
            {exporting ? <StudioSpinner size={14} /> : <Download size={13} aria-hidden="true" />}
            {t('aiAvatar.exportZip')}
          </Button>

          {canReplaceExisting ? (
            <>
              <Button
                id="studio-save-as-new"
                type="button"
                variant="outline"
                size="sm"
                disabled={!pkg || saving || isBusy}
                onClick={() => void handleSave('new')}
                className="text-xs"
              >
                {t('aiAvatar.saveAsNew')}
              </Button>
              <Button
                id="studio-save-update"
                type="button"
                size="sm"
                disabled={!pkg || saving || isBusy}
                onClick={() => void handleSave('replace')}
                className="gap-1.5 text-xs"
              >
                {saving ? <StudioSpinner size={14} /> : <Save size={13} aria-hidden="true" />}
                {saving ? t('aiAvatar.saving') : t('aiAvatar.saveChanges')}
              </Button>
            </>
          ) : (
            <Button
              id="ai-save-model"
              type="button"
              size="sm"
              disabled={!pkg || saving || isBusy}
              onClick={() => void handleSave('new')}
              className="gap-1.5 text-xs"
            >
              {saving ? <StudioSpinner size={14} /> : <Save size={13} aria-hidden="true" />}
              {saving ? t('aiAvatar.saving') : t('aiAvatar.saveToLibrary')}
            </Button>
          )}
        </div>
      </header>

      {/* ===== MAIN 3-COLUMN STUDIO BODY ===== */}
      <div className="grid flex-1 min-h-0 grid-cols-[312px_minmax(0,1fr)_304px]">
        {/* ---------- LEFT COLUMN: SOURCE & LAYER STUDIO ---------- */}
        <aside className="flex flex-col min-h-0 border-r border-border bg-white/95">
          {/* Top Switch: Source vs Layer Studio */}
          <div className="flex h-[46px] shrink-0 items-center gap-1 border-b border-border px-2.5 bg-[#fcfafd]">
            <button
              type="button"
              data-studio-left="source"
              onClick={() => setLeftTab('source')}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition-colors ${
                leftTab === 'source'
                  ? 'bg-primary text-primary-foreground shadow-xs'
                  : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
              }`}
            >
              <Sparkles size={13} aria-hidden="true" />
              {t('aiAvatar.leftSourceTab')}
            </button>
            <button
              type="button"
              data-studio-left="layers"
              disabled={!doc}
              onClick={() => setLeftTab('layers')}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
                leftTab === 'layers'
                  ? 'bg-primary text-primary-foreground shadow-xs'
                  : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
              }`}
            >
              <Layers size={13} aria-hidden="true" />
              {t('aiAvatar.leftLayersTab')}
              {doc && (
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10px] ${
                    leftTab === 'layers' ? 'bg-white/25 text-white' : 'bg-muted text-foreground/75'
                  }`}
                >
                  {doc.Layers.length}
                </span>
              )}
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-3.5 ai-dialog-controls">
            {leftTab === 'source' ? (
              <>
                {/* Creation Mode Sub-Tabs */}
                <div className="grid grid-cols-3 gap-1 rounded-xl bg-muted/70 p-1" role="tablist">
                  {(
                    [
                      { id: 'generate', label: t('aiAvatar.tabGenerate'), icon: Sparkles },
                      { id: 'single', label: t('aiAvatar.tabSingle'), icon: ImagePlus },
                      { id: 'layers', label: t('aiAvatar.tabLayers'), icon: Layers },
                    ] as const
                  ).map((item) => {
                    const Icon = item.icon;
                    const active = sourceMode === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          setSourceMode(item.id);
                          setError('');
                        }}
                        className={`flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium transition-colors ${
                          active
                            ? 'bg-white text-foreground shadow-xs'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <Icon size={12.5} aria-hidden="true" />
                        {item.label}
                      </button>
                    );
                  })}
                </div>

                {/* Live 4-Step Pipeline Progress Banner */}
                {isBusy && (
                  <div className="rounded-xl border border-primary/25 bg-primary/5 p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs font-semibold text-primary">
                      <div className="flex min-w-0 items-center gap-2">
                        <StudioSpinner size={14} />
                        <span className="min-w-0 truncate">{busyLabel}</span>
                      </div>
                      <button
                        type="button"
                        onClick={handleCancelPipeline}
                        aria-label={t('aiAvatar.cancelTask')}
                        title={t('aiAvatar.cancelTask')}
                        className="rounded-md p-0.5 text-primary/70 hover:bg-primary/10 hover:text-primary shrink-0"
                      >
                        <X size={13} />
                      </button>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {[1, 2, 3, 4].map((step) => (
                        <div
                          key={step}
                          className={`h-1.5 rounded-full transition-colors ${
                            step < busyStep
                              ? 'bg-emerald-500'
                              : step === busyStep
                                ? 'bg-primary animate-pulse'
                                : 'bg-primary/15'
                          }`}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {sourceMode === 'generate' && (
                  <div className="space-y-3">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label htmlFor="ai-prompt" className="text-xs font-semibold">
                          {t('aiAvatar.promptLabel')}
                        </label>
                        <span className="text-[10.5px] text-muted-foreground">
                          {t('aiAvatar.presetsLabel')}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {PROMPT_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => {
                              setPrompt(t(preset.promptKey));
                              setModelName(preset.name);
                            }}
                            className="rounded-full border border-border bg-[#fbf8fa] px-2.5 py-0.5 text-[11px] font-medium text-foreground/85 hover:border-primary/50 hover:bg-primary/5"
                          >
                            {t(preset.labelKey)}
                          </button>
                        ))}
                      </div>
                      <textarea
                        id="ai-prompt"
                        rows={4}
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                        placeholder={t('aiAvatar.promptPlaceholder')}
                        className="w-full rounded-xl border border-input bg-background px-3 py-2 text-xs leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label className="block text-xs font-medium">
                        {t('aiAvatar.styleLabel')}
                      </label>
                      <div className="grid grid-cols-2 gap-2.5 items-stretch">
                        <Select value={styleId} onValueChange={setStyleId}>
                          <SelectTrigger className="min-h-0 h-9 py-0 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {STYLE_OPTIONS.map((opt) => (
                              <SelectItem key={opt.id} value={opt.id}>
                                {t(opt.labelKey)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <div className="flex h-9 items-center justify-between rounded-md border border-input bg-[#fcfafd] px-3 shadow-xs">
                          <label htmlFor="ai-layered-split" className="text-xs font-medium">
                            {t('aiAvatar.layeredSplit')}
                          </label>
                          <Switch
                            id="ai-layered-split"
                            checked={layeredSplit}
                            onCheckedChange={setLayeredSplit}
                          />
                        </div>
                      </div>
                    </div>

                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      {t('aiAvatar.layeredSplitHint')}
                    </p>

                    {/* Primary CTA ALWAYS visible above the fold! */}
                    <Button
                      id="ai-generate-btn"
                      type="button"
                      className="w-full h-9 overflow-hidden px-3.5 gap-2 text-xs font-semibold shadow-xs"
                      disabled={isBusy}
                      onClick={() => void handleAiGenerate()}
                    >
                      {isBusy ? (
                        <StudioSpinner size={14} />
                      ) : (
                        <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                      )}
                      <span className="min-w-0 truncate">
                        {isBusy ? busyLabel : t('aiAvatar.generateButton')}
                      </span>
                    </Button>

                    {/* Collapsible API Settings with live status pill */}
                    {apiSettingsCard}
                  </div>
                )}

                {sourceMode === 'single' && (
                  <div className="space-y-3">
                    <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                      {t('aiAvatar.singleIntro')}
                    </p>
                    {singleImage ? (
                      <div className="rounded-xl border border-border bg-[#fcfafd] p-3 space-y-2.5">
                        <div className="flex items-center gap-3">
                          <img
                            src={singleImage.previewUrl}
                            alt=""
                            className="size-14 shrink-0 rounded-lg object-contain studio-checkerboard border border-border"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-semibold">{singleImage.name}</p>
                            <p className="text-[11px] text-muted-foreground">
                              {Math.round(singleImage.bytes.length / 1024)} KB
                            </p>
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <Button
                            id="ai-pick-single"
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isBusy || picking}
                            onClick={async () => {
                              const files = await pickImages(false, singleInputRef);
                              if (files[0]) applyPickedSingleFile(files[0]);
                            }}
                            className="h-8 gap-1.5 text-xs"
                          >
                            <Upload size={12.5} aria-hidden="true" />
                            {t('aiAvatar.replaceImage')}
                          </Button>
                          <Button
                            id="ai-clear-single"
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isBusy || picking}
                            onClick={clearSingleImage}
                            className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-destructive"
                          >
                            <X size={12.5} aria-hidden="true" />
                            {t('aiAvatar.clearImage')}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <button
                        id="ai-pick-single"
                        type="button"
                        disabled={isBusy || picking}
                        onClick={async () => {
                          const files = await pickImages(false, singleInputRef);
                          if (files[0]) applyPickedSingleFile(files[0]);
                        }}
                        className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-border bg-[#fcfafd] p-4 text-center hover:border-primary/50 hover:bg-primary/5 transition-colors disabled:opacity-50"
                      >
                        <span className="grid size-10 place-items-center rounded-xl bg-primary/10 text-primary">
                          <Upload size={18} aria-hidden="true" />
                        </span>
                        <span className="text-xs font-semibold">
                          {t('aiAvatar.chooseSingleImage')}
                        </span>
                        <span className="text-[10.5px] text-muted-foreground">
                          {t('aiAvatar.dropImageHint')}
                        </span>
                      </button>
                    )}

                    <div className="rounded-xl border border-border bg-[#fcfafd] p-3 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <label htmlFor="ai-remove-bg" className="text-xs font-medium">
                          {t('aiAvatar.autoRemoveBg')}
                        </label>
                        <Switch
                          id="ai-remove-bg"
                          checked={autoRemoveBg}
                          onCheckedChange={(checked) => {
                            setAutoRemoveBg(checked);
                            if (activeSingleLayerId && activeSingleRaw) {
                              void handleReprocessLayerMatting(
                                activeSingleLayerId,
                                checked,
                                mattingTolerance,
                              );
                            }
                          }}
                        />
                      </div>
                      {autoRemoveBg && (
                        <StudioSlider
                          id="ai-matting-tolerance"
                          label={t('aiAvatar.mattingTolerance')}
                          value={mattingTolerance}
                          min={12}
                          max={68}
                          step={2}
                          format={(v) => `${Math.round(v)}`}
                          onChange={setMattingTolerance}
                          onCommit={(v) => {
                            if (activeSingleLayerId && activeSingleRaw) {
                              void handleReprocessLayerMatting(activeSingleLayerId, true, v);
                            }
                          }}
                        />
                      )}
                      {activeSingleRaw?.hadNativeAlpha && (
                        <p className="text-[10.5px] leading-snug text-muted-foreground">
                          {t('aiAvatar.nativeAlphaHint')}
                        </p>
                      )}
                    </div>

                    <Button
                      id="ai-rig-single-split"
                      type="button"
                      className="w-full h-9 overflow-hidden px-3.5 gap-2 text-xs font-semibold shadow-xs"
                      disabled={!singleImage || isBusy}
                      onClick={() => void handleRigSingle()}
                    >
                      {isBusy ? (
                        <StudioSpinner size={14} />
                      ) : (
                        <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                      )}
                      <span className="min-w-0 truncate">
                        {isBusy ? busyLabel : t('aiAvatar.rigWithAiSplitButton')}
                      </span>
                    </Button>

                    {apiSettingsCard}
                  </div>
                )}

                {sourceMode === 'layers' && (
                  <div className="space-y-3">
                    <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                      {t('aiAvatar.layersIntro')}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="flex-1 min-w-[110px] gap-1.5 text-xs"
                        disabled={isBusy}
                        onClick={async () => {
                          const files = await pickImages(true, layersInputRef);
                          if (!files.length) return;
                          const next = files.map((f, i) =>
                            toStaged(
                              f,
                              stagedLayers.length + i,
                              stagedLayers.length + files.length,
                            ),
                          );
                          setStagedLayers((prev) => [...prev, ...next]);
                        }}
                      >
                        <Plus size={13} aria-hidden="true" />
                        {t('aiAvatar.addLayersButton')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="flex-1 min-w-[110px] text-xs"
                        disabled={isBusy}
                        onClick={async () => {
                          const files = await pickImages(false, refInputRef);
                          if (!files[0]) return;
                          if (referenceImage) URL.revokeObjectURL(referenceImage.previewUrl);
                          setReferenceImage(toStaged(files[0], 0, 1));
                        }}
                      >
                        <span className="truncate">
                          {referenceImage
                            ? t('aiAvatar.replaceReference')
                            : t('aiAvatar.optionalReference')}
                        </span>
                      </Button>
                    </div>

                    {stagedLayers.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                          <span>{t('aiAvatar.stagedCount', { count: stagedLayers.length })}</span>
                          <button
                            type="button"
                            onClick={() => {
                              for (const item of stagedLayers) {
                                URL.revokeObjectURL(item.previewUrl);
                                stagedUrlsRef.current.delete(item.previewUrl);
                              }
                              setStagedLayers([]);
                            }}
                            className="text-[11px] font-medium text-muted-foreground hover:text-destructive"
                          >
                            {t('aiAvatar.clearImage')}
                          </button>
                        </div>
                        <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
                          {stagedLayers.map((layer) => (
                            <div
                              key={layer.id}
                              className="flex items-center gap-2 rounded-xl border border-border bg-[#fcfafd] p-1.5"
                            >
                              <img
                                src={layer.previewUrl}
                                alt=""
                                className="size-9 rounded-lg object-contain studio-checkerboard border border-border shrink-0"
                              />
                              <div className="min-w-0 flex-1 space-y-1">
                                <p className="truncate text-[11px] font-semibold">{layer.name}</p>
                                <Select
                                  value={layer.role}
                                  onValueChange={(role) =>
                                    setStagedLayers((prev) =>
                                      prev.map((item) =>
                                        item.id === layer.id
                                          ? { ...item, role: role as Leaf2DLayerRole }
                                          : item,
                                      ),
                                    )
                                  }
                                >
                                  <SelectTrigger className="min-h-0 h-6 py-0 text-[10.5px]">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ROLE_OPTIONS.map((opt) => (
                                      <SelectItem key={opt.value} value={opt.value}>
                                        {t(opt.labelKey)}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                aria-label={t('aiAvatar.deleteLayer')}
                                onClick={() => {
                                  URL.revokeObjectURL(layer.previewUrl);
                                  stagedUrlsRef.current.delete(layer.previewUrl);
                                  setStagedLayers((prev) =>
                                    prev.filter((item) => item.id !== layer.id),
                                  );
                                }}
                              >
                                <Trash2 size={13} />
                              </Button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <Button
                      type="button"
                      className="w-full h-9 overflow-hidden px-3.5 gap-2 text-xs font-semibold"
                      disabled={!stagedLayers.length || isBusy}
                      onClick={() => void handleRigLayers()}
                    >
                      {isBusy ? (
                        <StudioSpinner size={14} />
                      ) : (
                        <Wand2 className="size-3.5 shrink-0" aria-hidden="true" />
                      )}
                      <span className="min-w-0 truncate">{t('aiAvatar.assembleLayersButton')}</span>
                    </Button>
                  </div>
                )}
              </>
            ) : (
              /* ---- LEFT TAB 2: FULL LAYER STUDIO ---- */
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <Button
                    id="studio-layers-back-source"
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setLeftTab('source')}
                    className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    <ArrowLeft size={12} aria-hidden="true" />
                    {t('aiAvatar.backToSource')}
                  </Button>
                  <Button
                    id="studio-add-layer"
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isBusy || picking}
                    onClick={() => void handleAddLayerToProject()}
                    className="h-7 gap-1 px-2 text-[11px]"
                  >
                    <Plus size={12} aria-hidden="true" />
                    {t('aiAvatar.addLayerBtn')}
                  </Button>
                </div>

                {doc && doc.Layers.length === 1 && aiReferenceBytes && (
                  <div className="rounded-xl border border-primary/25 bg-primary/[0.04] p-2.5 space-y-2">
                    <p className="text-[11px] leading-snug text-foreground/85">
                      {t('aiAvatar.singleLayerUpgradeHint')}
                    </p>
                    <Button
                      id="studio-upgrade-ai-split"
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isBusy}
                      onClick={() => void handleRigSingle()}
                      className="h-7.5 w-full gap-1.5 border-primary/35 bg-white text-[11px] font-medium text-primary hover:bg-primary/5"
                    >
                      <Sparkles size={12} aria-hidden="true" />
                      {t('aiAvatar.splitWithAiNow')}
                    </Button>
                  </div>
                )}

                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('aiAvatar.layerStackOrder')}
                  </span>
                </div>

                <div
                  className="space-y-1.5"
                  role="listbox"
                  aria-label={t('aiAvatar.leftLayersTab')}
                >
                  {layersFrontToBack.map((layer, visualIdx) => {
                    const selected = selectedLayer?.Id === layer.Id;
                    const visible = layer.Visible !== false && (layer.Opacity ?? 1) > 0.01;
                    const isFrontmost = visualIdx === 0;
                    const isBackmost = visualIdx === layersFrontToBack.length - 1;
                    const canAiRegen =
                      !!aiReferenceBytes &&
                      native &&
                      hasApiAuth &&
                      [
                        'backHair',
                        'hairTailL',
                        'hairTailR',
                        'head',
                        'body',
                        'bangs',
                        'hair',
                        'hairSideL',
                        'hairSideR',
                      ].includes(layer.Role);
                    return (
                      <div
                        key={layer.Id}
                        role="option"
                        aria-selected={selected}
                        data-studio-layer={layer.Id}
                        onClick={() => setSelectedLayerId(layer.Id)}
                        className={`rounded-xl border p-2 transition-colors cursor-pointer ${
                          selected
                            ? 'border-primary bg-primary/[0.04] shadow-xs'
                            : 'border-border bg-[#fcfafd] hover:border-primary/35'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <div className="size-10 shrink-0 rounded-lg border border-border studio-checkerboard overflow-hidden grid place-items-center">
                            {layerThumbs[layer.Id] ? (
                              <img
                                src={layerThumbs[layer.Id]}
                                alt=""
                                className="size-full object-contain"
                              />
                            ) : (
                              <Layers size={14} className="text-muted-foreground" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-1">
                              <span className="truncate text-xs font-semibold">{layer.Name}</span>
                              {doc?.Rig.Head.Layer === layer.Id && (
                                <span className="rounded bg-primary/12 px-1 py-0.2 text-[9.5px] font-semibold text-primary shrink-0">
                                  {t('aiAvatar.headBadge')}
                                </span>
                              )}
                            </div>
                            <Select
                              value={layer.Role}
                              onValueChange={(nextRole) => {
                                const role = nextRole as Leaf2DLayerRole;
                                updateLayerById(layer.Id, (target) => {
                                  target.Role = role;
                                  target.Bone = defaultBoneForRole(role);
                                  target.Depth = defaultDepthForRole(role);
                                });
                              }}
                            >
                              <SelectTrigger
                                className="min-h-0 h-6.5 py-0 text-[10.5px] bg-white"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {ROLE_OPTIONS.map((opt) => (
                                  <SelectItem key={opt.value} value={opt.value}>
                                    {t(opt.labelKey)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        </div>

                        {/* Layer Quick Toolbar */}
                        <div
                          className="mt-1.5 flex items-center justify-between gap-1 border-t border-border/60 pt-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex items-center gap-0.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="size-6"
                              title={visible ? t('app.leaf2dHidePart') : t('app.leaf2dShowPart')}
                              aria-label={
                                visible ? t('app.leaf2dHidePart') : t('app.leaf2dShowPart')
                              }
                              onClick={() =>
                                updateLayerById(layer.Id, (target) => {
                                  target.Visible = !visible;
                                })
                              }
                            >
                              {visible ? (
                                <Eye size={12.5} className="text-foreground" />
                              ) : (
                                <EyeOff size={12.5} className="text-muted-foreground" />
                              )}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="size-6"
                              disabled={isFrontmost}
                              title={t('aiAvatar.moveLayerForward')}
                              aria-label={t('aiAvatar.moveLayerForward')}
                              onClick={() => moveLayerOrder(layer.Id, 'forward')}
                            >
                              <ArrowUp size={12.5} />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="size-6"
                              disabled={isBackmost}
                              title={t('aiAvatar.moveLayerBackward')}
                              aria-label={t('aiAvatar.moveLayerBackward')}
                              onClick={() => moveLayerOrder(layer.Id, 'backward')}
                            >
                              <ArrowDown size={12.5} />
                            </Button>
                          </div>

                          <div className="flex items-center gap-0.5">
                            {doc?.Rig.Head.Layer !== layer.Id && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                className="size-6 text-muted-foreground hover:text-primary"
                                disabled={isBusy}
                                title={t('aiAvatar.setAsHead')}
                                aria-label={t('aiAvatar.setAsHead')}
                                onClick={() => setAsHeadLayer(layer.Id)}
                              >
                                <ScanFace size={12} />
                              </Button>
                            )}
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="size-6"
                              disabled={isBusy || picking}
                              title={t('aiAvatar.replaceLayerImage')}
                              aria-label={t('aiAvatar.replaceLayerImage')}
                              onClick={() => void handleReplaceLayerImage(layer.Id)}
                            >
                              <Upload size={12} />
                            </Button>
                            {canAiRegen && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                className="size-6 text-primary"
                                disabled={isBusy}
                                title={t('aiAvatar.aiRegenerateLayer')}
                                aria-label={t('aiAvatar.aiRegenerateLayer')}
                                onClick={() => void handleRegenerateSingleLayerWithAi(layer)}
                              >
                                <RefreshCw size={12} />
                              </Button>
                            )}
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="size-6 text-destructive/80 hover:text-destructive"
                              disabled={!doc || doc.Layers.length <= 1 || isBusy}
                              title={t('aiAvatar.deleteLayer')}
                              aria-label={t('aiAvatar.deleteLayer')}
                              onClick={() => deleteLayer(layer.Id)}
                            >
                              <Trash2 size={12} />
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Per-Layer Real-Time Background Matting Refinement */}
                {selectedLayer && selectedRawSource && (
                  <div className="rounded-xl border border-border bg-[#fcfafd] p-3 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11.5px] font-semibold">
                        {t('aiAvatar.layerMattingTitle')}
                      </span>
                      <Switch
                        checked={selectedRawSource.removeBackground}
                        onCheckedChange={(checked) =>
                          void handleReprocessLayerMatting(
                            selectedLayer.Id,
                            checked,
                            selectedRawSource.tolerance,
                          )
                        }
                      />
                    </div>
                    {selectedRawSource.removeBackground && (
                      <StudioSlider
                        id="layer-matting-tolerance"
                        label={t('aiAvatar.mattingTolerance')}
                        value={selectedRawSource.tolerance}
                        min={12}
                        max={68}
                        step={2}
                        format={(v) => `${Math.round(v)}`}
                        onChange={(v) =>
                          setRawLayerSources((prev) => ({
                            ...prev,
                            [selectedLayer.Id]: { ...selectedRawSource, tolerance: v },
                          }))
                        }
                        onCommit={(v) =>
                          void handleReprocessLayerMatting(selectedLayer.Id, true, v)
                        }
                      />
                    )}
                    {selectedRawSource.hadNativeAlpha && (
                      <p className="text-[10.5px] leading-snug text-muted-foreground">
                        {t('aiAvatar.nativeAlphaHint')}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Bottom Error / Toast Strip in Left Column */}
          {(error || statusToast) && (
            <div className="shrink-0 border-t border-border p-2.5">
              {error ? (
                <p className="rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-[11px] leading-snug text-destructive">
                  {error}
                </p>
              ) : (
                <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] leading-snug text-emerald-800">
                  {statusToast}
                </p>
              )}
            </div>
          )}
        </aside>

        {/* ---------- CENTER COLUMN: LIVE 60FPS WEBGL VIEWPORT ---------- */}
        <section className="relative flex flex-col min-w-0 min-h-0 overflow-hidden bg-[#e5ebdd]">
          {/* Top Viewport Toolbar — single 46px row flush with left & right panel headers */}
          <div
            id="studio-viewport-toolbar"
            className="z-10 flex h-[46px] shrink-0 items-center justify-between gap-1 overflow-x-auto border-b border-border/70 bg-white/90 px-2 backdrop-blur-sm"
          >
            {/* Drive Mode & Visual Overlays */}
            <div className="flex shrink-0 items-center gap-1">
              <div
                className="inline-flex shrink-0 rounded-lg border border-border bg-[#fbf8fa] p-0.5"
                role="group"
                aria-label={t('aiAvatar.driveModeGroup')}
              >
                <button
                  id="studio-drive-mouse"
                  type="button"
                  disabled={!pkg}
                  title={t('aiAvatar.driveMouseFull')}
                  onClick={() => switchDriveMode('mouse')}
                  className={`flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                    driveMode === 'mouse' && !showcaseMode
                      ? 'bg-primary text-primary-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <MousePointer2 size={11.5} aria-hidden="true" />
                  {t('aiAvatar.driveMouse')}
                </button>
                <button
                  id="studio-drive-tracking"
                  type="button"
                  disabled={!pkg || (trackingState === 'stopped' && !trackingReady)}
                  title={t('aiAvatar.driveTrackingFull')}
                  onClick={() => switchDriveMode('tracking')}
                  className={`flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                    driveMode === 'tracking' && !showcaseMode
                      ? 'bg-primary text-primary-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {driveMode === 'tracking' && trackingState === 'starting' ? (
                    <StudioSpinner size={12} />
                  ) : (
                    <Video size={11.5} aria-hidden="true" />
                  )}
                  {t('aiAvatar.driveTracking')}
                  {trackingState === 'running' && (
                    <span
                      className={`size-1.5 rounded-full ${
                        driveMode === 'tracking' && !showcaseMode
                          ? 'bg-emerald-300 animate-pulse'
                          : 'bg-emerald-500'
                      }`}
                      aria-hidden="true"
                    />
                  )}
                </button>
                <button
                  id="studio-drive-manual"
                  type="button"
                  disabled={!pkg}
                  title={t('aiAvatar.driveManualFull')}
                  onClick={() => switchDriveMode('manual')}
                  className={`flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                    driveMode === 'manual' && !showcaseMode
                      ? 'bg-primary text-primary-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <SlidersHorizontal size={11.5} aria-hidden="true" />
                  {t('aiAvatar.driveManual')}
                </button>
              </div>

              <Button
                id="studio-toggle-showcase"
                type="button"
                size="sm"
                variant={showcaseMode ? 'default' : 'outline'}
                disabled={!pkg}
                title={t('aiAvatar.showcaseToggleFull')}
                aria-label={t('aiAvatar.showcaseToggleFull')}
                onClick={() => {
                  setShowcaseMode((v) => {
                    const next = !v;
                    if (next) {
                      setCompareOriginal(false);
                      releaseAutoTracking();
                      if (driveModeRef.current === 'tracking') setDriveMode('mouse');
                    }
                    return next;
                  });
                }}
                className="h-7 shrink-0 gap-1 whitespace-nowrap px-2 text-[11px]"
              >
                {showcaseMode ? (
                  <Pause size={11.5} aria-hidden="true" />
                ) : (
                  <Play size={11.5} aria-hidden="true" />
                )}
                <span className="hidden min-[1400px]:inline">{t('aiAvatar.showcaseToggle')}</span>
              </Button>
              {originalRefUrl && (
                <Button
                  id="studio-toggle-compare"
                  type="button"
                  size="sm"
                  variant={compareOriginal ? 'default' : 'outline'}
                  disabled={!pkg}
                  title={t('aiAvatar.compareOriginalFull')}
                  aria-label={t('aiAvatar.compareOriginalFull')}
                  onClick={() => {
                    setCompareOriginal((v) => {
                      const next = !v;
                      if (next) setShowcaseMode(false);
                      return next;
                    });
                  }}
                  className="h-7 shrink-0 gap-1 whitespace-nowrap px-2 text-[11px]"
                >
                  <ImageIcon size={11.5} aria-hidden="true" />
                  <span className="hidden min-[1400px]:inline">
                    {t('aiAvatar.compareOriginal')}
                  </span>
                </Button>
              )}
              <Button
                id="studio-toggle-wireframe"
                type="button"
                size="sm"
                variant={wireframe ? 'default' : 'outline'}
                disabled={!pkg}
                title={t('aiAvatar.showMeshFull')}
                aria-label={t('aiAvatar.showMeshFull')}
                onClick={() => setWireframe((v) => !v)}
                className="h-7 shrink-0 gap-1 whitespace-nowrap px-2 text-[11px]"
              >
                <Grid3x3 size={11.5} aria-hidden="true" />
                <span className="hidden min-[1400px]:inline">{t('aiAvatar.showMesh')}</span>
              </Button>
              <Button
                id="studio-toggle-rig"
                type="button"
                size="sm"
                variant={showRig ? 'default' : 'outline'}
                disabled={!pkg}
                title={t('aiAvatar.rigOverlayToggleFull')}
                aria-label={t('aiAvatar.rigOverlayToggleFull')}
                onClick={() => setShowRig((v) => !v)}
                className="h-7 shrink-0 gap-1 whitespace-nowrap px-2 text-[11px]"
              >
                <Bone size={11.5} aria-hidden="true" />
                <span className="hidden min-[1400px]:inline">{t('aiAvatar.rigOverlayToggle')}</span>
              </Button>
            </div>

            {/* Backdrop Swatches & Zoom Controls */}
            <div className="flex shrink-0 items-center gap-1">
              <div
                className="flex shrink-0 items-center gap-1 rounded-lg border border-border bg-[#fbf8fa] px-1.5 py-1"
                role="group"
                aria-label={t('aiAvatar.backdropLabel')}
              >
                {(
                  [
                    { id: 'sage', label: t('aiAvatar.bgSage'), cls: 'bg-[#e5ebdd]' },
                    { id: 'checker', label: t('aiAvatar.bgChecker'), cls: 'studio-checkerboard' },
                    { id: 'light', label: t('aiAvatar.bgLight'), cls: 'bg-[#f1f2f6]' },
                    { id: 'dark', label: t('aiAvatar.bgDark'), cls: 'bg-[#1d1f2a]' },
                  ] as const
                ).map((sw) => (
                  <button
                    key={sw.id}
                    type="button"
                    title={sw.label}
                    aria-label={sw.label}
                    aria-pressed={backdrop === sw.id}
                    onClick={() => setBackdrop(sw.id)}
                    className={`size-3.5 rounded-full border ${sw.cls} ${
                      backdrop === sw.id
                        ? 'ring-2 ring-primary ring-offset-1 border-primary'
                        : 'border-black/15'
                    }`}
                  />
                ))}
              </div>

              <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-[#fbf8fa] px-1 py-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6"
                  disabled={!pkg}
                  aria-label={t('aiAvatar.zoomOut')}
                  onClick={() => setZoom((z) => Math.max(0.45, Number((z - 0.15).toFixed(2))))}
                >
                  <ZoomOut size={12} />
                </Button>
                <span className="w-8 text-center font-mono text-[10.5px] tabular-nums text-muted-foreground">
                  {Math.round(zoom * 100)}%
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6"
                  disabled={!pkg}
                  aria-label={t('aiAvatar.zoomIn')}
                  onClick={() => setZoom((z) => Math.min(2.6, Number((z + 0.15).toFixed(2))))}
                >
                  <ZoomIn size={12} />
                </Button>
                <Button
                  id="studio-focus-face"
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6"
                  disabled={!pkg}
                  title={t('aiAvatar.focusFace')}
                  aria-label={t('aiAvatar.focusFace')}
                  onClick={focusOnFace}
                >
                  <ScanFace size={12} />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6"
                  disabled={!pkg}
                  title={t('aiAvatar.resetView')}
                  aria-label={t('aiAvatar.resetView')}
                  onClick={() => {
                    setZoom(1);
                    setPan([0, 0]);
                  }}
                >
                  <RotateCcw size={11.5} />
                </Button>
              </div>
            </div>
          </div>

          {/* Center WebGL Canvas OR Interactive Quick-Start Empty State */}
          <div className="relative flex-1 min-h-0 min-w-0">
            {pkg && doc ? (
              <>
                <Live2DStudioCanvas
                  pkg={pkg}
                  structuralVersion={structuralVersion}
                  doc={doc}
                  driveMode={driveMode}
                  manualParams={manualParams}
                  readLiveTracking={readLiveTracking}
                  draftNeutral={draftNeutral}
                  targetModelPath={editingTarget?.path ?? null}
                  wireframe={wireframe}
                  showRig={showRig}
                  backdrop={backdrop}
                  zoom={zoom}
                  pan={pan}
                  onZoomChange={setZoom}
                  onPanChange={setPan}
                  talkSim={talkSim}
                  showcaseMode={showcaseMode}
                  autoBlink={autoBlink}
                  autoBreath={autoBreath}
                  activeExpressions={activeExpressions}
                  motionCommand={motionCommand}
                  onMotionEnded={() => setMotionCommand(null)}
                  onStats={setMeshStats}
                  onRigChange={(nextRig) =>
                    commitDocPatch((draft) => {
                      draft.Rig = nextRig;
                    })
                  }
                />
                {driveMode === 'tracking' && !showcaseMode && !compareOriginal && (
                  <div className="absolute left-3 top-3 z-10 flex flex-col items-start gap-1.5">
                    <div
                      id="studio-tracking-hud"
                      className="flex items-center gap-2 rounded-full border border-border/80 bg-white/92 px-2.5 py-1 text-[11px] shadow-xs backdrop-blur-sm"
                    >
                      <span
                        className={`size-2 shrink-0 rounded-full ${
                          trackingState === 'running' && faceDetectionState === 'detected'
                            ? 'bg-emerald-500 animate-pulse'
                            : trackingState === 'running' || trackingState === 'starting'
                              ? 'bg-amber-400 animate-pulse'
                              : 'bg-muted-foreground/45'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="max-w-[200px] truncate font-medium text-foreground/90">
                        {trackingState === 'starting'
                          ? t('aiAvatar.trackingStartingHint')
                          : faceStatus || t('aiAvatar.trackingActiveHint')}
                      </span>
                      {trackingState === 'running' && onCalibrateNeutral && (
                        <Button
                          id="studio-tracking-calibrate"
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!!calibrating}
                          onClick={handleStudioCalibrate}
                          className="h-5.5 rounded-full px-2 text-[10.5px]"
                        >
                          {calibrating
                            ? t('app.calibratingEllipsis')
                            : t('aiAvatar.trackingCalibrateBtn')}
                        </Button>
                      )}
                      {trackingState === 'paused' && onResumeTracking && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={onResumeTracking}
                          className="h-5.5 rounded-full px-2 text-[10.5px]"
                        >
                          {t('aiAvatar.trackingResumeBtn')}
                        </Button>
                      )}
                      {trackingState === 'stopped' && onStartTracking && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!trackingReady}
                          onClick={() => switchDriveMode('tracking')}
                          className="h-5.5 rounded-full px-2 text-[10.5px]"
                        >
                          {t('app.startTracking')}
                        </Button>
                      )}
                    </div>
                    {calibrationFeedback && (
                      <div
                        id="studio-calibration-feedback"
                        className={`max-w-[340px] rounded-xl border px-2.5 py-1 text-[11px] leading-snug shadow-xs backdrop-blur-sm ${
                          calibrationFeedback.error
                            ? 'border-destructive/30 bg-white/95 text-destructive'
                            : 'border-emerald-200 bg-white/95 text-emerald-800'
                        }`}
                      >
                        {calibrationFeedback.message}
                      </div>
                    )}
                  </div>
                )}
                {compareOriginal && originalRefUrl && (
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setCompareOriginal(false)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') setCompareOriginal(false);
                    }}
                    className={`absolute inset-0 z-20 flex items-center justify-center overflow-hidden cursor-pointer ${
                      backdrop === 'dark'
                        ? 'bg-[#1d1f2a]'
                        : backdrop === 'light'
                          ? 'bg-[#f1f2f6]'
                          : backdrop === 'checker'
                            ? 'studio-checkerboard'
                            : 'bg-[#e5ebdd]'
                    }`}
                  >
                    <img
                      src={originalRefUrl}
                      alt={t('aiAvatar.compareOriginal')}
                      className="max-h-[88%] max-w-[86%] rounded-xl object-contain select-none pointer-events-none shadow-md ring-1 ring-black/10"
                      style={{
                        transform: `translate(${pan[0]}px, ${pan[1]}px) scale(${zoom})`,
                      }}
                    />
                    <span className="absolute left-3 top-3 rounded-full bg-black/70 px-2.5 py-1 text-[11px] font-medium text-white shadow-sm backdrop-blur-xs">
                      {t('aiAvatar.originalBadge')}
                    </span>
                  </div>
                )}
              </>
            ) : (
              <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                <div className="w-full max-w-lg rounded-2xl border border-white/80 bg-white/88 p-6 shadow-sm backdrop-blur-sm space-y-5">
                  <div className="mx-auto grid size-12 place-items-center rounded-2xl bg-primary/12 text-primary">
                    <Wand2 size={24} aria-hidden="true" />
                  </div>
                  <div className="space-y-1.5">
                    <h2 className="text-base font-semibold">{t('aiAvatar.emptyHeroTitle')}</h2>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {t('aiAvatar.emptyHeroDesc')}
                    </p>
                  </div>
                  <div className="grid grid-cols-3 gap-2.5 text-left">
                    <button
                      type="button"
                      onClick={() => {
                        setLeftTab('source');
                        setSourceMode('generate');
                      }}
                      className="rounded-xl border border-border bg-[#fcfafd] p-3 space-y-1.5 hover:border-primary/50 hover:bg-primary/5 transition-colors"
                    >
                      <Sparkles size={16} className="text-primary" />
                      <p className="text-xs font-semibold">{t('aiAvatar.quickAiTitle')}</p>
                      <p className="text-[10.5px] leading-snug text-muted-foreground">
                        {t('aiAvatar.quickAiDesc')}
                      </p>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setLeftTab('source');
                        setSourceMode('single');
                      }}
                      className="rounded-xl border border-border bg-[#fcfafd] p-3 space-y-1.5 hover:border-primary/50 hover:bg-primary/5 transition-colors"
                    >
                      <ImagePlus size={16} className="text-primary" />
                      <p className="text-xs font-semibold">{t('aiAvatar.quickImportTitle')}</p>
                      <p className="text-[10.5px] leading-snug text-muted-foreground">
                        {t('aiAvatar.quickImportDesc')}
                      </p>
                    </button>
                    <button
                      id="studio-empty-layers"
                      type="button"
                      onClick={() => {
                        setLeftTab('source');
                        setSourceMode('layers');
                      }}
                      className="rounded-xl border border-border bg-[#fcfafd] p-3 space-y-1.5 hover:border-primary/50 hover:bg-primary/5 transition-colors"
                    >
                      <Layers size={16} className="text-primary" />
                      <p className="text-xs font-semibold">{t('aiAvatar.quickLayersTitle')}</p>
                      <p className="text-[10.5px] leading-snug text-muted-foreground">
                        {t('aiAvatar.quickLayersDesc')}
                      </p>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Bottom Telemetry & Quick Test Bar */}
          {pkg && doc && (
            <div className="z-10 flex items-center justify-between gap-2 border-t border-border/70 bg-white/90 px-3 py-1.5 text-[11px] backdrop-blur-sm">
              <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-muted-foreground">
                <span className="shrink-0 font-medium text-foreground">
                  {t('aiAvatar.statsSummary', {
                    layers: doc.Layers.length,
                    triangles: meshStats.triangles.toLocaleString(),
                    width: doc.Canvas.Width,
                    height: doc.Canvas.Height,
                  })}
                </span>
                {typeof doc.FidelityScore === 'number' && (
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold tabular-nums ${
                      doc.FidelityScore >= 92
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : doc.FidelityScore >= 82
                          ? 'bg-amber-50 text-amber-700 border border-amber-200'
                          : 'bg-rose-50 text-rose-700 border border-rose-200'
                    }`}
                  >
                    {t('aiAvatar.fidelityBadge', { score: doc.FidelityScore.toFixed(1) })}
                  </span>
                )}
                <span className="hidden xl:block min-w-0 truncate text-muted-foreground/80">
                  ·{' '}
                  {showRig
                    ? t('aiAvatar.dragPinsHint')
                    : driveMode === 'tracking'
                      ? t('aiAvatar.trackingStageHint')
                      : driveMode === 'manual'
                        ? t('aiAvatar.manualStageHint')
                        : t('aiAvatar.moveMouseHint')}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  id="studio-quick-talk"
                  type="button"
                  size="sm"
                  variant={talkSim ? 'default' : 'outline'}
                  onClick={() => setTalkSim((v) => !v)}
                  className="h-6.5 gap-1 px-2 text-[11px]"
                >
                  <Smile size={11.5} aria-hidden="true" />
                  {t('aiAvatar.talkTest')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setManualParams({ ...DEFAULT_STUDIO_PARAMS });
                    setActiveExpressions(new Set());
                    setMotionCommand(null);
                    setTalkSim(false);
                    setShowcaseMode(false);
                    setCompareOriginal(false);
                  }}
                  className="h-6.5 gap-1 px-2 text-[11px]"
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  {t('aiAvatar.resetPose')}
                </Button>
              </div>
            </div>
          )}
        </section>

        {/* ---------- RIGHT COLUMN: PARAMETER TESTER, RIG/PHYSICS & ACTIONS ---------- */}
        <aside className="flex flex-col min-h-0 border-l border-border bg-white/95">
          <div className="grid h-[46px] shrink-0 grid-cols-3 items-center gap-1 border-b border-border px-2 bg-[#fcfafd]">
            {(
              [
                { id: 'params', label: t('aiAvatar.rightParamsTab'), icon: SlidersHorizontal },
                { id: 'rig', label: t('aiAvatar.rightRigTab'), icon: Bone },
                { id: 'actions', label: t('aiAvatar.rightActionsTab'), icon: Smile },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = rightTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-studio-right={item.id}
                  onClick={() => setRightTab(item.id)}
                  className={`flex items-center justify-center gap-1 rounded-lg py-1.5 text-[11.5px] font-semibold transition-colors ${
                    active
                      ? 'bg-primary text-primary-foreground shadow-xs'
                      : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                  }`}
                >
                  <Icon size={12.5} aria-hidden="true" />
                  {item.label}
                </button>
              );
            })}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-4 ai-dialog-controls">
            {!doc ? (
              <div className="flex h-full flex-col items-center justify-center text-center text-xs text-muted-foreground px-4 space-y-2">
                <SlidersHorizontal size={22} className="opacity-35" />
                <p>{t('aiAvatar.inspectorEmptyHint')}</p>
              </div>
            ) : rightTab === 'params' ? (
              /* ---- RIGHT TAB 1: CUBISM-STYLE LIVE PARAMETER TESTER ---- */
              <div className="space-y-4">
                <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-[#fcfafd] px-2.5 py-2">
                  <span className="truncate text-[11px] font-medium text-muted-foreground">
                    {driveMode === 'tracking'
                      ? trackingState === 'starting'
                        ? t('aiAvatar.trackingStartingHint')
                        : t('aiAvatar.trackingActiveHint')
                      : driveMode === 'manual'
                        ? t('aiAvatar.manualActiveHint')
                        : t('aiAvatar.mouseActiveHint')}
                  </span>
                  <div className="flex shrink-0 gap-1">
                    {driveMode === 'tracking' &&
                      trackingState === 'running' &&
                      onCalibrateNeutral && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!!calibrating}
                          className="h-6 px-2 text-[10.5px]"
                          onClick={handleStudioCalibrate}
                        >
                          {calibrating
                            ? t('app.calibratingEllipsis')
                            : t('aiAvatar.trackingCalibrateBtn')}
                        </Button>
                      )}
                    {driveMode === 'manual' && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[10.5px]"
                        onClick={() => switchDriveMode('mouse')}
                      >
                        {t('aiAvatar.driveMouse')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-[10.5px]"
                      onClick={() => setManualParams({ ...DEFAULT_STUDIO_PARAMS })}
                    >
                      {t('aiAvatar.zeroAll')}
                    </Button>
                  </div>
                </div>

                <div className="space-y-3">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('aiAvatar.groupHeadBody')}
                  </h3>
                  <StudioSlider
                    id="param-angle-x"
                    label={t('face.yaw')}
                    value={manualParams.ParamAngleX}
                    min={-22}
                    max={22}
                    step={0.5}
                    format={(v) => `${v.toFixed(1)}°`}
                    onChange={(v) => setParamSlider('ParamAngleX', v)}
                  />
                  <StudioSlider
                    id="param-angle-y"
                    label={t('face.pitch')}
                    value={manualParams.ParamAngleY}
                    min={-16}
                    max={16}
                    step={0.5}
                    format={(v) => `${v.toFixed(1)}°`}
                    onChange={(v) => setParamSlider('ParamAngleY', v)}
                  />
                  <StudioSlider
                    id="param-angle-z"
                    label={t('face.roll')}
                    value={manualParams.ParamAngleZ}
                    min={-18}
                    max={18}
                    step={0.5}
                    format={(v) => `${v.toFixed(1)}°`}
                    onChange={(v) => setParamSlider('ParamAngleZ', v)}
                  />
                  <StudioSlider
                    id="param-body-x"
                    label={t('aiAvatar.paramBodyYaw')}
                    value={manualParams.ParamBodyAngleX}
                    min={-6}
                    max={6}
                    step={0.25}
                    format={(v) => `${v.toFixed(1)}°`}
                    onChange={(v) => setParamSlider('ParamBodyAngleX', v)}
                  />
                </div>

                <div className="space-y-3 border-t border-border pt-3">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('aiAvatar.groupEyesGaze')}
                  </h3>
                  <StudioSlider
                    id="param-eye-l"
                    label={t('face.eyeLeft')}
                    value={manualParams.ParamEyeLOpen}
                    min={0}
                    max={1}
                    step={0.02}
                    onChange={(v) => setParamSlider('ParamEyeLOpen', v)}
                  />
                  <StudioSlider
                    id="param-eye-r"
                    label={t('face.eyeRight')}
                    value={manualParams.ParamEyeROpen}
                    min={0}
                    max={1}
                    step={0.02}
                    onChange={(v) => setParamSlider('ParamEyeROpen', v)}
                  />
                  <StudioSlider
                    id="param-gaze-x"
                    label={t('aiAvatar.paramGazeX')}
                    value={manualParams.ParamEyeBallX}
                    min={-1}
                    max={1}
                    step={0.05}
                    onChange={(v) => setParamSlider('ParamEyeBallX', v)}
                  />
                  <StudioSlider
                    id="param-gaze-y"
                    label={t('aiAvatar.paramGazeY')}
                    value={manualParams.ParamEyeBallY}
                    min={-1}
                    max={1}
                    step={0.05}
                    onChange={(v) => setParamSlider('ParamEyeBallY', v)}
                  />
                </div>

                <div className="space-y-3 border-t border-border pt-3">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('aiAvatar.groupMouthWind')}
                  </h3>
                  <StudioSlider
                    id="param-mouth-open"
                    label={t('face.mouthOpen')}
                    value={manualParams.ParamMouthOpenY}
                    min={0}
                    max={1}
                    step={0.02}
                    onChange={(v) => setParamSlider('ParamMouthOpenY', v)}
                  />
                  <StudioSlider
                    id="param-mouth-form"
                    label={t('face.mouthSmile')}
                    value={manualParams.ParamMouthForm}
                    min={-1}
                    max={1}
                    step={0.05}
                    onChange={(v) => setParamSlider('ParamMouthForm', v)}
                  />
                  <StudioSlider
                    id="param-cheek"
                    label={t('aiAvatar.paramCheek')}
                    value={manualParams.ParamCheek}
                    min={0}
                    max={1}
                    step={0.05}
                    onChange={(v) => setParamSlider('ParamCheek', v)}
                  />
                  <StudioSlider
                    id="param-wind"
                    label={t('aiAvatar.paramWind')}
                    value={manualParams.wind}
                    min={-1}
                    max={1}
                    step={0.05}
                    onChange={(v) => setParamSlider('wind', v)}
                  />
                </div>
              </div>
            ) : rightTab === 'rig' ? (
              /* ---- RIGHT TAB 2: SELECTED LAYER, FACE RIG & PHYSICS ---- */
              <div className="space-y-4">
                {selectedLayer && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                        {t('aiAvatar.sectionLayerTune')}
                      </h3>
                      <span className="rounded-md bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-primary max-w-[140px] truncate">
                        {selectedLayer.Name}
                      </span>
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor="layer-name-input"
                        className="text-[11px] font-medium text-foreground/85"
                      >
                        {t('aiAvatar.layerNameLabel')}
                      </label>
                      <Input
                        id="layer-name-input"
                        value={selectedLayer.Name}
                        onChange={(e) =>
                          updateSelectedLayer((l) => {
                            l.Name = e.target.value;
                          })
                        }
                        className="h-8 text-xs bg-[#fcfafd]"
                      />
                    </div>
                    <StudioSlider
                      id="layer-depth"
                      label={t('aiAvatar.layerDepth')}
                      value={selectedLayer.Depth ?? 1}
                      min={-0.35}
                      max={1.3}
                      step={0.01}
                      onChange={(v) =>
                        updateSelectedLayer((l) => {
                          l.Depth = v;
                        })
                      }
                    />
                    <StudioSlider
                      id="layer-sway"
                      label={t('aiAvatar.layerSwayAmp')}
                      value={
                        selectedLayer.Sway?.[0]?.Amplitude ??
                        (selectedLayer.Role === 'backHair' ||
                        selectedLayer.Role === 'hairTailL' ||
                        selectedLayer.Role === 'hairTailR'
                          ? 0.12
                          : selectedLayer.Role === 'bangs'
                            ? 0.04
                            : 0)
                      }
                      min={0}
                      max={0.22}
                      step={0.005}
                      format={(v) => `${Math.round(v * 100)}%`}
                      onChange={(v) =>
                        updateSelectedLayer((l) => {
                          if (v <= 0.001) {
                            l.Sway = [];
                            return;
                          }
                          const param =
                            l.Role === 'bangs'
                              ? 'ParamHairFront'
                              : l.Role === 'hairSideL' || l.Role === 'hairSideR'
                                ? 'ParamHairSide'
                                : 'ParamHairBack';
                          const existing = l.Sway?.[0];
                          l.Sway = [
                            {
                              Pivot: existing?.Pivot ?? [l.Anchor[0], l.Anchor[1] * 0.45],
                              Length: existing?.Length ?? Math.max(120, l.Anchor[1] * 0.9),
                              Amplitude: v,
                              Power: existing?.Power ?? 1.4,
                              Axis: existing?.Axis ?? 'rotate',
                              RegionX: existing?.RegionX,
                              RegionY: existing?.RegionY,
                              Param: existing?.Param ?? param,
                            },
                            ...(l.Sway?.slice(1) ?? []),
                          ];
                        })
                      }
                    />
                    <div className="grid grid-cols-2 gap-2.5">
                      <StudioSlider
                        id="layer-pos-x"
                        label={t('aiAvatar.layerOffsetX')}
                        value={Math.round(
                          selectedLayer.Position[0] -
                            (baseLayerPositions[selectedLayer.Id]?.[0] ?? doc.Canvas.Width / 2),
                        )}
                        min={-80}
                        max={80}
                        step={0.5}
                        format={(v) => `${v > 0 ? '+' : ''}${Math.round(v)}`}
                        onChange={(v) => {
                          const originX =
                            baseLayerPositions[selectedLayer.Id]?.[0] ?? doc.Canvas.Width / 2;
                          updateSelectedLayer((l) => {
                            l.Position = [originX + v, l.Position[1]];
                          });
                        }}
                      />
                      <StudioSlider
                        id="layer-pos-y"
                        label={t('aiAvatar.layerOffsetY')}
                        value={Math.round(
                          selectedLayer.Position[1] -
                            (baseLayerPositions[selectedLayer.Id]?.[1] ?? doc.Canvas.Height / 2),
                        )}
                        min={-80}
                        max={80}
                        step={0.5}
                        format={(v) => `${v > 0 ? '+' : ''}${Math.round(v)}`}
                        onChange={(v) => {
                          const originY =
                            baseLayerPositions[selectedLayer.Id]?.[1] ?? doc.Canvas.Height / 2;
                          updateSelectedLayer((l) => {
                            l.Position = [l.Position[0], originY + v];
                          });
                        }}
                      />
                    </div>
                    <StudioSlider
                      id="layer-scale"
                      label={t('aiAvatar.layerScale')}
                      value={selectedLayer.Scale}
                      min={0.8}
                      max={1.25}
                      step={0.005}
                      format={(v) => `${Math.round(v * 100)}%`}
                      onChange={(v) =>
                        updateSelectedLayer((l) => {
                          l.Scale = v;
                        })
                      }
                    />
                    <StudioSlider
                      id="layer-opacity"
                      label={t('aiAvatar.layerOpacity')}
                      value={selectedLayer.Opacity ?? 1}
                      min={0}
                      max={1}
                      step={0.05}
                      format={(v) => `${Math.round(v * 100)}%`}
                      onChange={(v) =>
                        updateSelectedLayer((l) => {
                          l.Opacity = v;
                        })
                      }
                    />
                    <StudioSlider
                      id="layer-mesh-step"
                      label={t('aiAvatar.layerMeshDensity')}
                      value={selectedLayer.Step ?? 8}
                      min={4}
                      max={16}
                      step={1}
                      format={(v) => `${Math.round(v)} px`}
                      onChange={(v) =>
                        updateSelectedLayer((l) => {
                          l.Step = v;
                        })
                      }
                      onCommit={(v) =>
                        updateSelectedLayer((l) => {
                          l.Step = v;
                        }, true)
                      }
                    />
                  </div>
                )}

                {/* Face Rig & Landmark Bounds */}
                <div className="space-y-2.5 border-t border-border pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {t('aiAvatar.sectionFaceRig')}
                    </h3>
                    <Button
                      id="studio-redetect-face"
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isBusy}
                      onClick={() => void handleAutoRedetectFace()}
                      className="h-6 gap-1 px-2 text-[10.5px]"
                    >
                      <ScanFace size={11.5} aria-hidden="true" />
                      {t('aiAvatar.autoRedetectFace')}
                    </Button>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <StudioSlider
                      id="rig-eye-rx"
                      label={t('aiAvatar.eyeRadiusX')}
                      value={doc.Rig.Head.EyeL.Radius[0]}
                      min={6}
                      max={90}
                      step={1}
                      format={(v) => `${Math.round(v)}`}
                      onChange={(v) =>
                        commitDocPatch((draft) => {
                          draft.Rig.Head.EyeL.Radius[0] = v;
                          draft.Rig.Head.EyeR.Radius[0] = v;
                        })
                      }
                    />
                    <StudioSlider
                      id="rig-eye-ry"
                      label={t('aiAvatar.eyeRadiusY')}
                      value={doc.Rig.Head.EyeL.Radius[1]}
                      min={5}
                      max={80}
                      step={1}
                      format={(v) => `${Math.round(v)}`}
                      onChange={(v) =>
                        commitDocPatch((draft) => {
                          draft.Rig.Head.EyeL.Radius[1] = v;
                          draft.Rig.Head.EyeR.Radius[1] = v;
                        })
                      }
                    />
                    <StudioSlider
                      id="rig-mouth-rx"
                      label={t('aiAvatar.mouthRadiusX')}
                      value={doc.Rig.Head.Mouth.Radius[0]}
                      min={5}
                      max={70}
                      step={1}
                      format={(v) => `${Math.round(v)}`}
                      onChange={(v) =>
                        commitDocPatch((draft) => {
                          draft.Rig.Head.Mouth.Radius[0] = v;
                        })
                      }
                    />
                    <StudioSlider
                      id="rig-mouth-ry"
                      label={t('aiAvatar.mouthRadiusY')}
                      value={doc.Rig.Head.Mouth.Radius[1]}
                      min={4}
                      max={50}
                      step={1}
                      format={(v) => `${Math.round(v)}`}
                      onChange={(v) =>
                        commitDocPatch((draft) => {
                          draft.Rig.Head.Mouth.Radius[1] = v;
                        })
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-foreground/85">
                      {t('aiAvatar.mouthModeLabel')}
                    </label>
                    <Select
                      value={doc.Rig.Head.Mouth.Mode ?? 'procedural'}
                      onValueChange={(mode) =>
                        commitDocPatch((draft) => {
                          draft.Rig.Head.Mouth.Mode = mode as 'layer' | 'procedural' | 'squash';
                        })
                      }
                    >
                      <SelectTrigger className="min-h-0 h-8 py-0 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="layer">{t('aiAvatar.mouthModeLayer')}</SelectItem>
                        <SelectItem value="procedural">
                          {t('aiAvatar.mouthModeProcedural')}
                        </SelectItem>
                        <SelectItem value="squash">{t('aiAvatar.mouthModeSquash')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* Global Hair & Body Spring Physics */}
                <div className="space-y-2.5 border-t border-border pt-3">
                  <div className="flex items-center gap-1.5">
                    <Wind size={12.5} className="text-muted-foreground" aria-hidden="true" />
                    <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {t('aiAvatar.sectionPhysics')}
                    </h3>
                  </div>
                  <StudioSlider
                    id="phys-stiffness"
                    label={t('aiAvatar.physStiffness')}
                    value={physStiffness}
                    min={0.4}
                    max={2.2}
                    step={0.05}
                    format={(v) => `${v.toFixed(2)}×`}
                    onChange={(v) => applyPhysicsMultipliers(v, physDamping, physSwing)}
                  />
                  <StudioSlider
                    id="phys-damping"
                    label={t('aiAvatar.physDamping')}
                    value={physDamping}
                    min={0.4}
                    max={2.2}
                    step={0.05}
                    format={(v) => `${v.toFixed(2)}×`}
                    onChange={(v) => applyPhysicsMultipliers(physStiffness, v, physSwing)}
                  />
                  <StudioSlider
                    id="phys-swing"
                    label={t('aiAvatar.physSwing')}
                    value={physSwing}
                    min={0.2}
                    max={2.0}
                    step={0.05}
                    format={(v) => `${v.toFixed(2)}×`}
                    onChange={(v) => applyPhysicsMultipliers(physStiffness, physDamping, v)}
                  />
                </div>
              </div>
            ) : (
              /* ---- RIGHT TAB 3: EXPRESSIONS, MOTIONS & AUTONOMY ---- */
              <div className="space-y-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {t('aiAvatar.sectionExpressions')}
                    </h3>
                    {activeExpressions.size > 0 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[10.5px]"
                        onClick={() => setActiveExpressions(new Set())}
                      >
                        {t('aiAvatar.clearExpressions')}
                      </Button>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {expressions.map((exp) => {
                      const active = activeExpressions.has(exp.Name);
                      return (
                        <button
                          key={exp.Name}
                          type="button"
                          onClick={() =>
                            setActiveExpressions((prev) => {
                              const next = new Set(prev);
                              if (next.has(exp.Name)) next.delete(exp.Name);
                              else next.add(exp.Name);
                              return next;
                            })
                          }
                          className={`flex items-center justify-between rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
                            active
                              ? 'border-primary bg-primary text-primary-foreground shadow-xs'
                              : 'border-border bg-[#fcfafd] text-foreground hover:border-primary/40'
                          }`}
                        >
                          <span className="truncate">{exp.Name}</span>
                          {active && <Check size={12} />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2 border-t border-border pt-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {t('aiAvatar.sectionMotions')}
                    </h3>
                    {motionCommand && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 gap-1 px-2 text-[10.5px]"
                        onClick={() => setMotionCommand(null)}
                      >
                        <Square size={10} />
                        {t('aiAvatar.stopMotion')}
                      </Button>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    {motionsList.map((mot) => {
                      const playing = motionCommand?.id === mot.id;
                      return (
                        <div
                          key={mot.id}
                          className={`flex items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 ${
                            playing
                              ? 'border-primary bg-primary/[0.06]'
                              : 'border-border bg-[#fcfafd]'
                          }`}
                        >
                          <span className="truncate text-xs font-medium">{mot.name}</span>
                          <div className="flex items-center gap-1 shrink-0">
                            <Button
                              type="button"
                              variant={
                                playing && motionCommand?.mode === 'once' ? 'default' : 'outline'
                              }
                              size="icon-sm"
                              className="size-6"
                              title={t('aiAvatar.playOnce')}
                              aria-label={`${mot.name} ${t('aiAvatar.playOnce')}`}
                              onClick={() => {
                                motionNonceRef.current += 1;
                                setMotionCommand({
                                  id: mot.id,
                                  file: mot.file,
                                  mode: 'once',
                                  nonce: motionNonceRef.current,
                                });
                              }}
                            >
                              <Play size={11} />
                            </Button>
                            <Button
                              type="button"
                              variant={
                                playing && motionCommand?.mode === 'loop' ? 'default' : 'outline'
                              }
                              size="icon-sm"
                              className="size-6"
                              title={t('aiAvatar.playLoop')}
                              aria-label={`${mot.name} ${t('aiAvatar.playLoop')}`}
                              onClick={() => {
                                if (playing && motionCommand?.mode === 'loop') {
                                  setMotionCommand(null);
                                  return;
                                }
                                motionNonceRef.current += 1;
                                setMotionCommand({
                                  id: mot.id,
                                  file: mot.file,
                                  mode: 'loop',
                                  nonce: motionNonceRef.current,
                                });
                              }}
                            >
                              <Repeat size={11} />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2.5 border-t border-border pt-3">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('aiAvatar.sectionAutonomy')}
                  </h3>
                  <div className="flex items-center justify-between">
                    <label htmlFor="studio-auto-blink" className="text-xs font-medium">
                      {t('aiAvatar.studioAutoBlink')}
                    </label>
                    <Switch
                      id="studio-auto-blink"
                      checked={autoBlink}
                      onCheckedChange={setAutoBlink}
                    />
                  </div>
                  <div className="flex items-center justify-between">
                    <label htmlFor="studio-auto-breath" className="text-xs font-medium">
                      {t('aiAvatar.autoBreath')}
                    </label>
                    <Switch
                      id="studio-auto-breath"
                      checked={autoBreath}
                      onCheckedChange={setAutoBreath}
                    />
                  </div>
                  <div className="flex items-center justify-between">
                    <label htmlFor="studio-talk-sim" className="text-xs font-medium">
                      {t('aiAvatar.talkTest')}
                    </label>
                    <Switch id="studio-talk-sim" checked={talkSim} onCheckedChange={setTalkSim} />
                  </div>
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
