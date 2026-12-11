import * as PIXI from 'pixi.js';
import { invoke } from '@tauri-apps/api/core';
import { parseGIF, decompressFrames } from 'gifuct-js';
import { builtinBackgrounds, type SceneItem, type Composition } from './scenes';
import { outputBox, type Settings } from './state';
import type { AvatarStage, ModelInfo } from './renderer';
import { t } from './i18n';

export type SceneFrame = {
  index?: number;
  parameters?: Record<string, number>;
  parts?: Record<string, number>;
};
export type SceneFrames = Record<string, SceneFrame>;
type Visual = {
  node: PIXI.Container;
  item?: SceneItem;
  width: number;
  height: number;
  update: (dt: number, frame?: SceneFrame) => void;
  capture: () => SceneFrame;
  destroy: () => void;
  fade?: [InstanceType<typeof PIXI.filters.AlphaFilter>];
};

async function imageAsset(id: string): Promise<Visual> {
  const background = builtinBackgrounds.find((b) => b.id === id);
  const bytes = background
    ? await fetch(background.src).then((response) => {
        if (!response.ok)
          throw new Error(t('sceneRenderer.builtinBackgroundFailed', { name: t(background.name) }));
        return response.arrayBuffer();
      })
    : await invoke<ArrayBuffer>('read_asset', { id });
  let texture: PIXI.Texture;
  let update = (_dt: number, _frame?: SceneFrame) => {};
  let capture = (): SceneFrame => ({});
  let revoke = () => {};
  if (id.endsWith('.gif')) {
    const gif = parseGIF(bytes);
    const { width, height } = gif.lsd;
    const images = gif.frames.filter((f) => 'image' in f);
    if (
      !width ||
      !height ||
      width > 4096 ||
      height > 4096 ||
      images.length > 300 ||
      images.reduce(
        (sum, f) =>
          sum + ('image' in f ? f.image.descriptor.width * f.image.descriptor.height * 4 : 0),
        0,
      ) >
        64 * 1024 * 1024 ||
      images.some(
        (f) =>
          'image' in f &&
          (f.image.descriptor.width <= 0 ||
            f.image.descriptor.height <= 0 ||
            f.image.descriptor.left + f.image.descriptor.width > width ||
            f.image.descriptor.top + f.image.descriptor.height > height),
      )
    )
      throw new Error(t('sceneRenderer.gifTooLarge'));
    const frames = decompressFrames(gif, true);
    if (!frames.length) throw new Error(t('sceneRenderer.gifEmpty'));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d')!;
    const patch = document.createElement('canvas');
    const patchContext = patch.getContext('2d')!;
    texture = PIXI.Texture.from(canvas);
    let index = -1,
      elapsed = 0,
      saved: ImageData | undefined;
    const next = () => {
      const previous = frames[index];
      if (previous?.disposalType === 2)
        context.clearRect(
          previous.dims.left,
          previous.dims.top,
          previous.dims.width,
          previous.dims.height,
        );
      if (previous?.disposalType === 3 && saved) context.putImageData(saved, 0, 0);
      index = (index + 1) % frames.length;
      if (index === 0) context.clearRect(0, 0, width, height);
      const frame = frames[index];
      saved = frame.disposalType === 3 ? context.getImageData(0, 0, width, height) : undefined;
      patch.width = frame.dims.width;
      patch.height = frame.dims.height;
      // gifuct-js builds each patch as its own Uint8ClampedArray and never touches it again.
      patchContext.putImageData(
        new ImageData(frame.patch as Uint8ClampedArray<ArrayBuffer>, patch.width, patch.height),
        0,
        0,
      );
      context.drawImage(patch, frame.dims.left, frame.dims.top);
      texture.baseTexture.update();
    };
    next();
    capture = () => ({ index });
    update = (dt, source) => {
      if (source) {
        const target = source.index;
        if (Number.isInteger(target) && target! >= 0 && target! < frames.length)
          while (index !== target) next();
        return;
      }
      elapsed += Math.min(dt, 100);
      while (elapsed >= Math.max(20, frames[index].delay)) {
        elapsed -= Math.max(20, frames[index].delay);
        next();
      }
    };
  } else {
    const url = URL.createObjectURL(
      new Blob([bytes], { type: id.endsWith('.png') ? 'image/png' : 'image/jpeg' }),
    );
    revoke = () => URL.revokeObjectURL(url);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (
        image.naturalWidth > 8192 ||
        image.naturalHeight > 8192 ||
        image.naturalWidth * image.naturalHeight > 32 * 1024 * 1024
      )
        throw new Error(t('sceneRenderer.imageTooLarge'));
      texture = PIXI.Texture.from(image);
    } catch (error) {
      revoke();
      throw error;
    }
  }
  const node = new PIXI.Sprite(texture);
  node.anchor.set(0.5);
  return {
    node,
    width: texture.width,
    height: texture.height,
    update,
    capture,
    destroy: () => {
      node.destroy({ texture: true, baseTexture: true });
      revoke();
    },
  };
}

export class SceneLayers {
  readonly root = new PIXI.Container();
  private visuals: Visual[] = [];
  private signature = '';
  private generation = 0;
  constructor(private createModel: () => AvatarStage) {
    this.root.sortableChildren = true;
  }

  async load(composition: Composition, models: ModelInfo[], force = false) {
    const signature = JSON.stringify([
      composition.backgroundImage,
      composition.items.map(({ id, kind, source }) => [id, kind, source]),
    ]);
    const generation = ++this.generation;
    if (!force && this.signature === signature) return;
    const visuals: Visual[] = [];
    try {
      if (composition.backgroundImage) visuals.push(await imageAsset(composition.backgroundImage));
      for (const item of composition.items) {
        if (item.kind === 'image') visuals.push({ ...(await imageAsset(item.source)), item });
        else {
          const info = models.find((model) => model.path === item.source);
          if (!info) throw new Error(t('sceneRenderer.propMissing', { name: item.name }));
          const stage = this.createModel();
          try {
            await stage.load(info);
            stage.centeredItem();
            if (stage.motions[0]) stage.playMotion(stage.motions[0].id, 'loop', true);
            const bounds = stage.content.getLocalBounds();
            visuals.push({
              item,
              node: stage.content,
              width: bounds.width,
              height: bounds.height,
              update: (dt, frame) => stage.draw(frame?.parameters ?? {}, dt, frame?.parts),
              capture: () => ({ parameters: stage.frame, parts: stage.parts }),
              destroy: () => stage.destroy(),
              // Cubism ignores PIXI alpha and draws mesh by mesh, so fade the prop as one image.
              // Resolution 2 matches the sharpest stage (supersampling); lower targets downsample it.
              fade: [Object.assign(new PIXI.filters.AlphaFilter(), { resolution: 2 })],
            });
          } catch (error) {
            stage.destroy();
            throw error;
          }
        }
      }
      if (generation !== this.generation) {
        visuals.forEach((v) => v.destroy());
        return;
      }
      this.visuals.forEach((v) => v.destroy());
      this.visuals = visuals;
      this.signature = signature;
      for (const visual of visuals) this.root.addChild(visual.node);
    } catch (error) {
      visuals.forEach((v) => v.destroy());
      throw error;
    }
  }

  get frames(): SceneFrames {
    return Object.fromEntries(
      this.visuals.map((visual) => [visual.item?.id ?? 'background', visual.capture()]),
    );
  }

  get background() {
    return this.visuals.find((visual) => !visual.item)?.node;
  }

  draw(
    s: Settings,
    width: number,
    height: number,
    dt: number,
    frames?: SceneFrames,
    depthScale = 1,
  ) {
    // The background covers the whole stage; props share the avatar's output box.
    const box = outputBox(width, height, s.outputAspect);
    for (const visual of this.visuals) {
      const item = visual.item && s.composition.items.find((i) => i.id === visual.item!.id);
      const node = visual.node;
      if (visual.item && !item) {
        node.visible = false;
        continue;
      }
      // Assigning zIndex, even unchanged, makes PIXI re-sort the root on the next render.
      const zIndex = item ? (item.behind ? -500 : 1) + s.composition.items.indexOf(item) : -1000;
      if (node.zIndex !== zIndex) node.zIndex = zIndex;
      if (!item) {
        node.scale.set(Math.max(width / visual.width, height / visual.height));
        node.position.set(width / 2, height / 2);
      } else {
        node.visible = item.visible;
        if (visual.fade) {
          visual.fade[0].alpha = item.opacity;
          node.filters = item.opacity < 1 ? visual.fade : null;
        } else node.alpha = item.opacity;
        const attached = item.attach === 'model';
        const angle = attached ? (s.rotation * Math.PI) / 180 : 0;
        const zoom = attached ? s.zoom * depthScale : 1;
        const x = item.x * box.width * zoom,
          y = item.y * box.height * zoom;
        node.position.set(
          box.x +
            box.width * (0.5 + (attached ? s.x : 0)) +
            x * Math.cos(angle) -
            y * Math.sin(angle),
          box.y +
            box.height * (0.5 + (attached ? s.y : 0)) +
            x * Math.sin(angle) +
            y * Math.cos(angle),
        );
        node.scale.set(
          Math.min(box.width / visual.width, box.height / visual.height) * item.scale * zoom,
        );
        node.rotation = (item.rotation * Math.PI) / 180 + angle;
      }
      if (node.visible)
        visual.update(dt, frames && (frames[visual.item?.id ?? 'background'] ?? {}));
    }
  }

  destroy() {
    this.generation++;
    this.visuals.forEach((v) => v.destroy());
    this.visuals = [];
    this.root.destroy();
  }
}
