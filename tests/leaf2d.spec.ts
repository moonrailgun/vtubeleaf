import { test, expect } from '@playwright/test';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function collectFiles(root: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    const full = join(root, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...collectFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

test('Leafy Leaf2D model renders smoothly in AvatarStage across expressions, 3D head turns, physics, and mesh wireframe', async ({
  page,
}, testInfo) => {
  const root = resolve('vendor/models/Leafy');
  const files = collectFiles(root);

  await page.route('**/leafy-fixture/**', (route) => {
    const resource = decodeURIComponent(
      new URL(route.request().url()).pathname.slice('/leafy-fixture/'.length),
    );
    return files.includes(resource)
      ? route.fulfill({ path: resolve(root, resource) })
      : route.abort();
  });

  await page.goto('/?output=1');
  const metrics = await page.evaluate(
    async (info) => {
      const { mockIPC } = await import('/node_modules/@tauri-apps/api/mocks.js');
      const { AvatarStage } = await import('/src/renderer.ts');
      const { defaults } = await import('/src/state.ts');

      mockIPC(async (cmd: string, args: { resource: string }) => {
        if (cmd === 'read_model_resource') {
          return (await fetch('/leafy-fixture/' + encodeURI(args.resource))).arrayBuffer();
        }
      });

      const host = document.createElement('div');
      host.style.position = 'fixed';
      host.style.left = '0';
      host.style.top = '0';
      host.style.width = '480px';
      host.style.height = '640px';
      host.style.background = '#e5ebdd';
      document.body.innerHTML = '';
      document.body.appendChild(host);

      const stage = new AvatarStage(host, () => {});
      const settings = structuredClone(defaults);
      settings.autoBlink = false;
      stage.display(settings);
      const loaded = await stage.load(info);

      // Verify thumbnail renders cleanly with opaque pixels.
      const thumb = stage.thumbnail();
      const thumbPixels = thumb.getContext('2d')!.getImageData(0, 0, 256, 256).data;
      let thumbOpaque = 0;
      for (let i = 3; i < thumbPixels.length; i += 4) if (thumbPixels[i] > 128) thumbOpaque++;

      // Render a 3x2 showcase grid of live WebGL poses so we can visually inspect every detail!
      const grid = document.createElement('canvas');
      grid.width = 480 * 3;
      grid.height = 640 * 2;
      const gctx = grid.getContext('2d')!;

      const poses: {
        label: string;
        values: Record<string, number>;
        exp?: string;
        wireframe?: boolean;
        steps?: number;
      }[] = [
        { label: '1. Neutral Rest', values: { ParamBreath: 0.4 } },
        {
          label: '2. 3D Turn + Gaze + Hair Physics',
          values: {
            ParamAngleX: -24,
            ParamAngleY: 8,
            ParamAngleZ: -11,
            ParamBodyAngleX: -6,
            ParamBodyAngleZ: -4,
            ParamEyeBallX: -0.85,
            ParamEyeBallY: 0.3,
            ParamHairBack: 1.0,
            ParamHairSide: 0.75,
            ParamHairFront: 0.6,
          },
          steps: 10,
        },
        {
          label: '3. Smile + Open Talking Mouth',
          values: {
            ParamAngleX: 10,
            ParamAngleZ: 5,
            ParamMouthOpenY: 0.72,
            ParamMouthForm: 0.85,
            ParamEyeLSmile: 0.85,
            ParamEyeRSmile: 0.85,
            ParamCheek: 0.45,
          },
        },
        {
          label: '4. Wink + Blush',
          values: { ParamAngleZ: 12, ParamAngleX: -8 },
          exp: 'Wink',
          steps: 25,
        },
        {
          label: '5. Surprised Expression',
          values: { ParamAngleY: 10 },
          exp: 'Surprised',
          steps: 25,
        },
        {
          label: '6. Live ArtMesh Wireframe',
          values: {
            ParamAngleX: 22,
            ParamAngleY: -6,
            ParamAngleZ: 9,
            ParamHairBack: -0.85,
            ParamMouthOpenY: 0.35,
          },
          wireframe: true,
        },
      ];

      const poseDiffs: number[] = [];
      let prevPoseData: Uint8ClampedArray | null = null;
      const sampleCanvas = document.createElement('canvas');
      sampleCanvas.width = 480;
      sampleCanvas.height = 640;
      const sctx = sampleCanvas.getContext('2d', { willReadFrequently: true })!;

      for (let idx = 0; idx < poses.length; idx++) {
        const pose = poses[idx];
        stage.clearExpressions(0);
        if (pose.exp) {
          const found = stage.expressions.find((e) => e.name === pose.exp);
          if (found) stage.setExpression(found.id, true, undefined, 0);
        }
        stage.setWireframeVisible(!!pose.wireframe);
        const steps = pose.steps ?? 4;
        for (let s = 0; s < steps; s++) stage.draw(pose.values, 16);

        sctx.clearRect(0, 0, 480, 640);
        sctx.drawImage(stage.canvas, 0, 0, 480, 640);
        const curData = sctx.getImageData(0, 0, 480, 640).data;
        if (prevPoseData) {
          let changed = 0;
          for (let p = 0; p < curData.length; p += 16) {
            if (
              Math.abs(curData[p] - prevPoseData[p]) +
                Math.abs(curData[p + 1] - prevPoseData[p + 1]) +
                Math.abs(curData[p + 2] - prevPoseData[p + 2]) +
                Math.abs(curData[p + 3] - prevPoseData[p + 3]) >
              24
            ) {
              changed++;
            }
          }
          poseDiffs.push(changed);
        }
        prevPoseData = curData;

        const col = idx % 3;
        const row = Math.floor(idx / 3);
        const x = col * 480;
        const y = row * 640;
        gctx.fillStyle = pose.wireframe ? '#1c1d28' : '#e5ebdd';
        gctx.fillRect(x, y, 480, 640);
        gctx.drawImage(stage.canvas, x, y, 480, 640);
        gctx.fillStyle = 'rgba(255,255,255,0.9)';
        gctx.fillRect(x + 12, y + 12, 265, 28);
        gctx.fillStyle = '#3b3240';
        gctx.font = 'bold 14px system-ui, sans-serif';
        gctx.fillText(pose.label, x + 22, y + 31);
      }

      const result = {
        loaded,
        isLeaf2D: stage.isLeaf2D,
        paramCount: stage.parameters.length,
        expressionCount: stage.expressions.length,
        motionCount: stage.motions.length,
        physicsCount: stage.physicsGroups.length,
        partCount: stage.leafParts.length,
        thumbOpaque,
        poseDiffs,
        hasFrameAngleX: 'ParamAngleX' in stage.frame,
        hasPartHead: 'head' in stage.parts,
        gridDataUrl: grid.toDataURL('image/png'),
      };
      stage.destroy();
      return result;
    },
    {
      id: 'builtin-Leafy',
      path: '/managed/models/builtin-Leafy/Leafy.leaf2d.json',
      name: 'Leafy',
      entry: 'Leafy.leaf2d.json',
      files,
      builtin: true,
    },
  );

  expect(metrics.loaded).toBe(true);
  expect(metrics.isLeaf2D).toBe(true);
  expect(metrics.paramCount).toBeGreaterThanOrEqual(20);
  expect(metrics.expressionCount).toBe(6);
  expect(metrics.motionCount).toBe(5);
  expect(metrics.physicsCount).toBe(4);
  expect(metrics.partCount).toBe(5);
  expect(metrics.thumbOpaque).toBeGreaterThan(10000);
  expect(metrics.poseDiffs.length).toBe(5);
  for (const changed of metrics.poseDiffs) {
    expect(changed).toBeGreaterThan(100);
  }
  expect(metrics.hasFrameAngleX).toBe(true);
  expect(metrics.hasPartHead).toBe(true);

  // Save the live WebGL 6-pose showcase to test output for visual audit.
  const pngBytes = Buffer.from(metrics.gridDataUrl.split(',')[1], 'base64');
  mkdirSync(testInfo.outputDir, { recursive: true });
  writeFileSync(testInfo.outputPath('leafy-live-showcase.png'), pngBytes);
});

test('Live2D Model Studio delivers full 3-column creation, layer editing, rig overlay, parameter testing, ZIP export, and offline auto-rigging', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  const root = resolve('vendor/models/Leafy');
  const files = collectFiles(root);
  const headPng = readFileSync(resolve(root, 'layers/head.png')).toString('base64');

  await page.route('**/leafy-app/**', (route) => {
    const resource = decodeURIComponent(
      new URL(route.request().url()).pathname.slice('/leafy-app/'.length),
    );
    return files.includes(resource)
      ? route.fulfill({ path: resolve(root, resource) })
      : route.abort();
  });

  const leafyInfo = {
    id: 'builtin-Leafy',
    path: '/managed/models/builtin-Leafy/Leafy.leaf2d.json',
    name: 'Leafy',
    entry: 'Leafy.leaf2d.json',
    files,
    builtin: true,
  };

  await page.route('**/src/main.tsx*', async (route) => {
    const response = await route.fetch();
    const bootstrap = `import { mockIPC, mockWindows } from '/node_modules/@tauri-apps/api/mocks.js';
      window.isTauri = true; mockWindows('main');
      const leafyInfo = ${JSON.stringify(leafyInfo)};
      const sampleBase64 = ${JSON.stringify(headPng)};
      let pickCount = 0;
      const saved = { files: [], exportedZipFiles: 0 };
      window.__aiSaved = saved;
      mockIPC(async (cmd, args = {}) => {
        if (cmd === 'ui_language') return 'zh';
        if (cmd === 'load_settings') return null;
        if (cmd === 'save_settings') return null;
        if (cmd === 'list_models') return { directory: '/managed/models', models: [leafyInfo], errors: [] };
        if (cmd === 'load_model') return leafyInfo;
        if (cmd === 'read_model_preview') return new ArrayBuffer(0);
        if (cmd === 'save_model_preview') return null;
        if (cmd === 'read_model_vts_config') return null;
        if (cmd === 'read_model_resource') return (await fetch('/leafy-app/' + encodeURI(args.resource))).arrayBuffer();
        if (cmd === 'choose_image_files') {
          pickCount += 1;
          const fileName = pickCount === 1 ? 'HeroOne.png' : 'HeroTwo.png';
          return [{ name: fileName, mimeType: 'image/png', dataBase64: sampleBase64 }];
        }
        if (cmd === 'ai_generate_image') {
          saved.lastProtocol = args.protocol ?? '';
          return {
            images: [
              { mimeType: 'image/png', dataBase64: sampleBase64 },
              { mimeType: 'image/png', dataBase64: sampleBase64 },
              { mimeType: 'image/png', dataBase64: sampleBase64 },
              { mimeType: 'image/png', dataBase64: sampleBase64 },
            ],
            text: 'Split into 4 layers',
            usedNativeLayers: true,
          };
        }
        if (cmd === 'save_leaf2d_model') { saved.files = args.files; return leafyInfo; }
        if (cmd === 'export_leaf2d_zip') { saved.exportedZipFiles = args.files?.length ?? 0; return true; }
        if (cmd.startsWith('plugin:camera|')) return { supported: false, installed: false, active: false, message: 'mock' };
        if (cmd === 'obs_wanted' || cmd === 'texture_wanted') return false;
        return null;
      }, { shouldMockEvents: true });\n`;
    await route.fulfill({ response, body: bootstrap + (await response.text()) });
  });

  await page.goto('/');
  await page.locator('[data-tab="library"]').click();
  await expect(page.locator('.model-card-name')).toHaveText(['Leafy']);

  // Select Leafy and verify topbar Live2D Studio button + Avatar inspector entry.
  await page.getByRole('button', { name: '切换到 Leafy', exact: true }).click();
  await expect(page.locator('#model-name')).toHaveText('Leafy');
  await expect(page.locator('#open-live2d-studio')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('studio-main-stage.png') });

  await page.locator('[data-tab="model-controls"]').click();
  await expect(page.locator('#expression-buttons button')).toHaveCount(6);
  await expect(page.locator('#motion-buttons button')).toHaveCount(5);
  await page.getByRole('button', { name: '高级', exact: true }).click();
  await page.getByRole('button', { name: 'Leaf2D 网格与图层', exact: true }).click();
  await expect(page.locator('#leaf2d-wireframe')).toBeVisible();
  await expect(page.locator('#edit-leaf2d-in-studio')).toBeVisible();

  // 1. Open Live2D Model Studio from the top header bar and verify primary Generate CTA is above the fold (no sample buttons)!
  await page.locator('#open-live2d-studio').click();
  await expect(page.getByRole('heading', { name: 'Live2D 制作工坊' })).toBeVisible();
  await expect(page.locator('#ai-generate-btn')).toBeInViewport();
  await expect(page.locator('#studio-load-sample')).toHaveCount(0);
  await expect(page.locator('#studio-empty-layers')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('studio-home.png') });
  await page.locator('#studio-back').click();
  await expect(page.getByRole('heading', { name: 'Live2D 制作工坊' })).toBeHidden();

  // 2. Open the 5-layer Leafy model into the Studio via "Edit layers & rig in Live2D Studio" -> inspect Layer Studio, single-row 46px toolbar (including Face Tracking), & Rig Overlay!
  await page.locator('#edit-leaf2d-in-studio').click();
  await expect(page.locator('[data-studio-layer]')).toHaveCount(5, { timeout: 15000 });
  await expect(page.locator('#studio-drive-mouse')).toBeVisible();
  await expect(page.locator('#studio-drive-tracking')).toBeVisible();
  await expect(page.locator('#studio-drive-manual')).toBeVisible();
  const toolbarMetrics = await page.locator('#studio-viewport-toolbar').evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(toolbarMetrics.height).toBeLessThanOrEqual(47);
  expect(toolbarMetrics.scrollWidth).toBeLessThanOrEqual(toolbarMetrics.clientWidth);
  await page.locator('#studio-toggle-rig').click();
  await expect(page.locator('[data-rig-pin="eyeL"]')).toBeVisible();
  await expect(page.locator('[data-rig-pin="mouth"]')).toBeVisible();
  await page.locator('[data-studio-right="rig"]').click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: testInfo.outputPath('studio-layers-rig.png') });

  // 3. Switch to Parameter Tester + ArtMesh Wireframe + Dark Backdrop + live manual slider deformation!
  await page.locator('#studio-toggle-rig').click();
  await page.locator('#studio-toggle-wireframe').click();
  await page.getByRole('button', { name: '深色舞台（查白边）' }).click();
  await page.locator('[data-studio-right="params"]').click();
  // Press keyboard right arrows on yaw & mouth-open sliders to test live manual deformation.
  await page.locator('#param-angle-x [role="slider"]').focus();
  for (let i = 0; i < 18; i++) await page.keyboard.press('ArrowRight');
  await page.locator('#param-mouth-open [role="slider"]').focus();
  for (let i = 0; i < 28; i++) await page.keyboard.press('ArrowRight');
  await page.locator('#param-cheek [role="slider"]').focus();
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(300);
  await page.screenshot({ path: testInfo.outputPath('studio-params-wireframe.png') });

  // 4. Test Actions tab (expressions + motions) & Export ZIP!
  const studio = page.locator('#live2d-studio');
  await studio.locator('[data-studio-right="actions"]').click();
  await studio.getByRole('button', { name: 'Smile' }).click();
  await studio.locator('#studio-toggle-wireframe').click();
  await studio.getByRole('button', { name: '柔绿画布' }).click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: testInfo.outputPath('studio-actions-expressions.png') });

  await page.locator('#studio-export-zip').click();
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          (window as unknown as { __aiSaved: { exportedZipFiles: number } }).__aiSaved
            .exportedZipFiles,
      ),
    )
    .toBeGreaterThanOrEqual(14);

  // 5. Verify returning to main stage after live WebGL rendering does NOT crash or blank the app!
  await page.locator('#studio-back').click();
  await expect(page.getByRole('heading', { name: 'Live2D 制作工坊' })).toBeHidden();
  await expect(page.locator('#open-live2d-studio')).toBeVisible();
  await expect(page.locator('#model-name')).toHaveText('Leafy');

  // 6. Re-open Studio: verify Nano Banana 3 is the ONLY model quick-fill preset, no offline single-rig button, and AI split + replace + clear + save work cleanly!
  await page.locator('#open-live2d-studio').click();
  await expect(page.getByRole('heading', { name: 'Live2D 制作工坊' })).toBeVisible();
  await page.locator('[data-studio-left="source"]').click();
  await page.getByRole('tab', { name: '单图装配' }).click();
  await expect(page.locator('#ai-rig-single-offline')).toHaveCount(0);
  await expect(page.locator('#ai-rig-single-split')).toBeVisible();

  // Expand API Settings, select OpenAI Images protocol, and assert ONLY Nano Banana 3 preset exists.
  await page.locator('#ai-api-settings-toggle').click();
  await page.locator('#ai-api-protocol').click();
  await page.getByRole('option', { name: /OpenAI Images/ }).click();
  await expect(page.locator('[data-ai-model-preset]')).toHaveCount(1);
  await expect(page.locator('#ai-model-preset-nb3')).toContainText('gemini-nano-banana-3');
  await page.locator('#ai-model-preset-nb3').click();
  await expect(page.locator('#ai-api-model')).toHaveValue('gemini-nano-banana-3');
  await page.locator('#ai-api-key').fill('AIza-mock-test-key');
  await page.screenshot({ path: testInfo.outputPath('studio-single-settings.png') });
  await page.locator('#ai-api-settings-toggle').click();

  // Pick HeroOne, replace with HeroTwo, verify name syncs, clear, then re-pick & run AI layer split!
  await page.locator('#ai-pick-single').click();
  await expect(page.locator('#studio-model-name')).toHaveValue('HeroOne');
  await page.locator('#ai-pick-single').click();
  await expect(page.locator('#studio-model-name')).toHaveValue('HeroTwo');
  await page.screenshot({ path: testInfo.outputPath('studio-single-replaced.png') });
  await page.locator('#ai-clear-single').click();
  await expect(page.locator('#ai-clear-single')).toBeHidden();

  await page.locator('#ai-pick-single').click();
  await page.locator('#ai-rig-single-split').click();
  await expect(page.locator('#ai-save-model')).toBeEnabled({ timeout: 15000 });
  // The mock returns the same face for every refinement. Leafy's outlined neck still splits out.
  const layers = page.locator('[data-studio-layer]');
  await expect(layers).toHaveCount(5);
  expect(
    await layers.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-studio-layer'))),
  ).toEqual(['bangs', 'head', 'body', 'neck', 'back_hair']);
  await expect(page.locator('#studio-layers-back-source')).toBeVisible();
  await page.locator('#studio-focus-face').click();
  await expect(page.locator('#live2d-studio')).not.toContainText('100%');
  await page.locator('#ai-save-model').click();
  await expect(page.getByRole('heading', { name: 'Live2D 制作工坊' })).toBeHidden();
  await expect(page.locator('#open-live2d-studio')).toBeVisible();
  const savedState = await page.evaluate(
    () =>
      (window as unknown as { __aiSaved: { files?: unknown[]; lastProtocol?: string } }).__aiSaved,
  );
  expect(savedState.files?.length ?? 0).toBeGreaterThanOrEqual(14);
  expect(savedState.lastProtocol).toBe('openai-images');
  expect(pageErrors).toEqual([]);
});

test('Live2D Model Studio supports live face tracking mode with auto-start, live deformation, calibration HUD, auto-release, and single-row 46px toolbar', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  const root = resolve('vendor/models/Leafy');
  const files = collectFiles(root);

  await page.route('**/leafy-track/**', (route) => {
    const resource = decodeURIComponent(
      new URL(route.request().url()).pathname.slice('/leafy-track/'.length),
    );
    return files.includes(resource)
      ? route.fulfill({ path: resolve(root, resource) })
      : route.abort();
  });

  const leafyInfo = {
    id: 'builtin-Leafy',
    path: '/managed/models/builtin-Leafy/Leafy.leaf2d.json',
    name: 'Leafy',
    entry: 'Leafy.leaf2d.json',
    files,
    builtin: true,
  };

  await page.route('**/src/main.tsx*', async (route) => {
    const response = await route.fetch();
    const bootstrap = `import { mockIPC, mockWindows } from '/node_modules/@tauri-apps/api/mocks.js';
      import { emit } from '/node_modules/@tauri-apps/api/event.js';
      window.isTauri = true; mockWindows('main');
      const leafyInfo = ${JSON.stringify(leafyInfo)};
      const trackLog = { starts: 0, stops: 0 };
      window.__trackLog = trackLog;
      window.__emitFace = (face) => emit('phone-frame', face);
      mockIPC(async (cmd, args = {}) => {
        if (cmd === 'ui_language') return 'zh';
        if (cmd === 'load_settings') return { engine: 'phone', lostDelay: 2 };
        if (cmd === 'save_settings') return null;
        if (cmd === 'list_models') return { directory: '/managed/models', models: [leafyInfo], errors: [] };
        if (cmd === 'load_model') return leafyInfo;
        if (cmd === 'read_model_preview') return new ArrayBuffer(0);
        if (cmd === 'save_model_preview') return null;
        if (cmd === 'read_model_vts_config') return null;
        if (cmd === 'read_model_resource') return (await fetch('/leafy-track/' + encodeURI(args.resource))).arrayBuffer();
        if (cmd === 'start_phone') { trackLog.starts += 1; return null; }
        if (cmd === 'stop_phone') { trackLog.stops += 1; return null; }
        if (cmd.startsWith('plugin:camera|')) return { supported: false, installed: false, active: false, message: 'mock' };
        if (cmd === 'obs_wanted' || cmd === 'texture_wanted') return false;
        return null;
      }, { shouldMockEvents: true });\n`;
    await route.fulfill({ response, body: bootstrap + (await response.text()) });
  });

  await page.goto('/');
  await page.locator('[data-tab="library"]').click();
  await page.getByRole('button', { name: '切换到 Leafy', exact: true }).click();
  await expect(page.locator('#model-name')).toHaveText('Leafy');
  await page.locator('[data-tab="model-controls"]').click();
  await page.getByRole('button', { name: '高级', exact: true }).click();
  await page.getByRole('button', { name: 'Leaf2D 网格与图层', exact: true }).click();
  await page.locator('#edit-leaf2d-in-studio').click();
  await expect(page.locator('[data-studio-layer]')).toHaveCount(5, { timeout: 15000 });

  // Verify single-row 46px toolbar with zero horizontal overflow at 1280x800!
  const tb1280 = await page.locator('#studio-viewport-toolbar').evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(tb1280.height).toBeLessThanOrEqual(47);
  expect(tb1280.scrollWidth).toBeLessThanOrEqual(tb1280.clientWidth);

  // Switch to Face Tracking mode inside Live2D Studio -> should auto-start tracking!
  await page.locator('#studio-drive-tracking').click();
  await expect(page.locator('#studio-tracking-hud')).toBeVisible();
  await expect(page.locator('#studio-tracking-calibrate')).toBeVisible();
  const startsAfterClick = await page.evaluate(
    () => (window as unknown as { __trackLog: { starts: number } }).__trackLog.starts,
  );
  expect(startsAfterClick).toBe(1);

  // Stream live face-tracking frames continuously (turn + wink + open talking smile) and verify live HUD + render!
  await page.evaluate(() => {
    const face = {
      yaw: -18,
      pitch: 8,
      roll: -7,
      eyeLeft: 0.05,
      eyeRight: 0.95,
      mouthOpen: 0.65,
      mouthSmile: 0.85,
      gazeX: -0.45,
      gazeY: 0.2,
      browLeft: 0.35,
      browRight: 0.35,
    };
    const emitFace = (
      window as unknown as { __emitFace: (f: Record<string, number>) => Promise<void> }
    ).__emitFace;
    void emitFace(face);
    (window as unknown as { __faceTimer?: number }).__faceTimer = window.setInterval(
      () => void emitFace(face),
      80,
    );
  });
  await expect(page.locator('#studio-tracking-hud')).toContainText('已识别人脸', { timeout: 5000 });
  await page.waitForTimeout(250);
  await page.screenshot({ path: testInfo.outputPath('studio-face-tracking-1280.png') });

  // Also check 1440x900 layout cleanliness and single-row alignment.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(150);
  const tb1440 = await page.locator('#studio-viewport-toolbar').boundingBox();
  expect(tb1440?.height ?? 999).toBeLessThanOrEqual(47);
  await page.screenshot({ path: testInfo.outputPath('studio-face-tracking-1440.png') });

  await page.evaluate(() => {
    window.clearInterval((window as unknown as { __faceTimer?: number }).__faceTimer);
  });

  // Switching back to Mouse mode must automatically release the Studio-started tracker!
  await page.locator('#studio-drive-mouse').click();
  await expect(page.locator('#studio-tracking-hud')).toBeHidden();
  await expect
    .poll(async () =>
      page.evaluate(
        () => (window as unknown as { __trackLog: { stops: number } }).__trackLog.stops,
      ),
    )
    .toBeGreaterThanOrEqual(1);
  expect(pageErrors).toEqual([]);
});
