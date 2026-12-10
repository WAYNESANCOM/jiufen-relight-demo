import * as THREE from 'three';
import './style.css';
import { VERTEX_SHADER, FRAGMENT_SHADER } from './shaders';
import {
  drawCompositeFrame,
  getFeatureToggleTarget,
  getLightToggleTarget,
  type CursorOverlayState,
} from './compositor';

interface ManifestLight {
  id: string;
  label: string;
  sub: string;
  kind: 'lantern' | 'tungsten' | 'fairy' | 'neon' | 'fluorescent';
  file: string;
  maxVal: number;
  center: [number, number];
  color: [number, number, number];
}

interface Manifest {
  width: number;
  height: number;
  depthMin: number;
  depthMax: number;
  lights: ManifestLight[];
}

interface LightRuntime {
  meta: ManifestLight;
  on: boolean;
  targetK: number;
  currentK: number;
  switchTime: number;
  flickerSeed: number;
}

const SHOW_DURATION = 24.0;

const loadTexture = (loader: THREE.TextureLoader, url: string, nearest = false): Promise<THREE.Texture> =>
  new Promise((resolve, reject) => {
    loader.load(
      url,
      (tex) => {
        tex.colorSpace = THREE.NoColorSpace;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.minFilter = nearest ? THREE.NearestFilter : THREE.LinearFilter;
        tex.magFilter = nearest ? THREE.NearestFilter : THREE.LinearFilter;
        tex.generateMipmaps = false;
        resolve(tex);
      },
      undefined,
      reject,
    );
  });

const hexToLinearVec3 = (hex: string): THREE.Vector3 => {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return new THREE.Vector3(Math.pow(r, 2.2), Math.pow(g, 2.2), Math.pow(b, 2.2));
};

const toCssHex = (rgb: [number, number, number]): string => {
  const c = rgb.map((v) => Math.round(Math.pow(Math.min(1, Math.max(0, v)), 1 / 2.2) * 255));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
};

const easeInOut = (t: number) => {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
};

/**
 * Fixed astronomical Moon arc across Jiufen's sky:
 * phase 0.00 -> hidden behind Keelung Mountain left slope (0.12, 0.52)
 * phase 0.18 -> rising half-eclipsed behind Keelung Mountain peak (0.24, 0.71)
 * phase 0.50 -> zenith over the valley between Keelung Mountain & A-Mei Teahouse (0.45, 0.88)
 * phase 0.85 -> setting behind A-Mei Teahouse upper roofline (0.68, 0.72)
 * phase 1.00 -> tucked behind right ridge (0.78, 0.58)
 */
const moonPosOnOrbit = (phase: number): { x: number; y: number } => {
  const p = Math.min(1, Math.max(0, phase));
  return {
    x: 0.12 + p * 0.66,
    y: 0.52 + 0.06 * p + Math.sin(p * Math.PI) * 0.33,
  };
};

declare global {
  interface Window {
    __jiufenReady?: boolean;
    __renderDemoFrame?: (tSec: number) => string;
    __demoDuration?: number;
  }
}

async function boot() {
  const manifestRes = await fetch('/assets/manifest.json');
  const manifest: Manifest = await manifestRes.json();

  const canvas = document.getElementById('glCanvas') as HTMLCanvasElement;
  const stageWrap = document.getElementById('stageWrap') as HTMLDivElement;
  const stageStatus = document.getElementById('stageStatus') as HTMLSpanElement;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    alpha: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  // Dedicated 1920x1080 compositor canvas: shown live during Auto Show & streamed directly to 1080p recorder
  const exportComposite = document.createElement('canvas');
  exportComposite.width = 1920;
  exportComposite.height = 1080;
  exportComposite.style.cssText =
    'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;display:none;z-index:2;background:#040507;';
  stageWrap.appendChild(exportComposite);
  const exportCtx = exportComposite.getContext('2d')!;

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const loader = new THREE.TextureLoader();
  const [baseTex, depthTex, normalTex, ...lightTexes] = await Promise.all([
    loadTexture(loader, '/assets/base.png', false),
    loadTexture(loader, '/assets/depth.png', true),
    loadTexture(loader, '/assets/normal.png', false),
    ...manifest.lights.map((item) => loadTexture(loader, item.file, false)),
  ]);

  const runtimes: LightRuntime[] = manifest.lights.map((meta, idx) => ({
    meta,
    on: true,
    targetK: 1.0,
    currentK: 1.0,
    switchTime: -10,
    flickerSeed: idx * 17.3 + 3.1,
  }));

  const state = {
    viewMode: 0, // 0 cinema, 1 depth, 2 normal
    clockText: '19:30',
    nightDim: 0.88,
    fogAmount: 0.34,
    wetAmount: 0.72,
    bloomAmount: 0.35,
    moonEnabled: true,
    moonAutoOrbit: true,
    moonPhase: 0.42,
    moonUvX: moonPosOnOrbit(0.42).x,
    moonUvY: moonPosOnOrbit(0.42).y,
    moonSize: 0.036,
    moonPower: 0.9,
    moonColorHex: '#d6e8ff',
    autoShow: false,
    autoShowStart: 0,
  };

  const cursorState: CursorOverlayState = {
    visible: false,
    x: 0.5,
    y: 0.5,
    clicking: false,
    rippleProgress: -1,
    rippleX: 0.5,
    rippleY: 0.5,
  };

  const uniforms: Record<string, THREE.IUniform> = {
    uBase: { value: baseTex },
    uDepth: { value: depthTex },
    uNormal: { value: normalTex },
    uLight0: { value: lightTexes[0] },
    uLight1: { value: lightTexes[1] },
    uLight2: { value: lightTexes[2] },
    uLight3: { value: lightTexes[3] },
    uLight4: { value: lightTexes[4] },
    uLight5: { value: lightTexes[5] },
    uLight6: { value: lightTexes[6] },
    uLightK: { value: runtimes.map((r) => r.currentK) },
    uLightMax: { value: manifest.lights.map((l) => l.maxVal) },
    uLightTint: { value: manifest.lights.map(() => new THREE.Vector3(1, 1, 1)) },
    uLightCenter: { value: manifest.lights.map((l) => new THREE.Vector2(l.center[0], 1.0 - l.center[1])) },
    uLightColor: { value: manifest.lights.map((l) => new THREE.Vector3(l.color[0], l.color[1], l.color[2])) },
    uResolution: { value: new THREE.Vector2(stageWrap.clientWidth, stageWrap.clientHeight) },
    uImageSize: { value: new THREE.Vector2(manifest.width, manifest.height) },
    uTime: { value: 0 },
    uViewMode: { value: 0 },
    uNightDim: { value: state.nightDim },
    uFogAmount: { value: state.fogAmount },
    uWetAmount: { value: state.wetAmount },
    uBloomAmount: { value: state.bloomAmount },
    uMoonEnabled: { value: 1.0 },
    uMoonUv: { value: new THREE.Vector2(state.moonUvX, state.moonUvY) },
    uMoonSize: { value: state.moonSize },
    uMoonColor: { value: hexToLinearVec3(state.moonColorHex) },
    uMoonPower: { value: state.moonPower },
  };

  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    uniforms,
    depthTest: false,
    depthWrite: false,
  });

  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  scene.add(quad);

  const resize = () => {
    const w = stageWrap.clientWidth;
    const h = stageWrap.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    const dpr = renderer.getPixelRatio();
    uniforms.uResolution.value.set(w * dpr, h * dpr);
  };
  resize();
  new ResizeObserver(resize).observe(stageWrap);

  const lightListEl = document.getElementById('lightList') as HTMLDivElement;
  const cardRefs: Array<{
    card: HTMLDivElement;
    toggleBtn: HTMLButtonElement;
    slider: HTMLInputElement;
    valEl: HTMLSpanElement;
  }> = [];

  const syncLightCard = (idx: number) => {
    const rt = runtimes[idx];
    const ref = cardRefs[idx];
    ref.card.classList.toggle('on', rt.on);
    ref.toggleBtn.textContent = rt.on ? '開啟' : '關閉';
    ref.slider.value = rt.targetK.toFixed(2);
    ref.valEl.textContent = `${Math.round((rt.on ? rt.targetK : 0) * 100)}%`;
  };

  const setLightOn = (idx: number, on: boolean, nowSec: number) => {
    const rt = runtimes[idx];
    if (rt.on === on) return;
    rt.on = on;
    rt.switchTime = nowSec;
    if (on && rt.targetK < 0.05) rt.targetK = 1.0;
    syncLightCard(idx);
  };

  runtimes.forEach((rt, idx) => {
    const card = document.createElement('div');
    card.className = 'light-card on';
    const cssColor = toCssHex(rt.meta.color);
    card.innerHTML = `
      <div class="light-top">
        <div class="light-info">
          <span class="light-dot" style="background:${cssColor};box-shadow:0 0 8px ${cssColor}"></span>
          <span class="light-name">${rt.meta.label}</span>
        </div>
        <button type="button" class="light-toggle">開啟</button>
      </div>
      <div class="light-slider-wrap">
        <input type="range" min="0" max="2.2" step="0.02" value="1.0" />
        <span class="val">100%</span>
      </div>
    `;
    const toggleBtn = card.querySelector('.light-toggle') as HTMLButtonElement;
    const slider = card.querySelector('input[type="range"]') as HTMLInputElement;
    const valEl = card.querySelector('.val') as HTMLSpanElement;

    toggleBtn.addEventListener('click', () => {
      stopAutoShow();
      setLightOn(idx, !rt.on, performance.now() / 1000);
    });
    slider.addEventListener('input', () => {
      stopAutoShow();
      const v = Number(slider.value);
      rt.targetK = v;
      rt.on = v > 0.01;
      syncLightCard(idx);
    });

    lightListEl.appendChild(card);
    cardRefs.push({ card, toggleBtn, slider, valEl });
  });

  const modeButtons = [
    document.getElementById('btnModeCinema') as HTMLButtonElement,
    document.getElementById('btnModeDepth') as HTMLButtonElement,
    document.getElementById('btnModeNormal') as HTMLButtonElement,
  ];
  const setViewMode = (mode: number) => {
    state.viewMode = mode;
    uniforms.uViewMode.value = mode;
    modeButtons.forEach((btn, i) => btn.classList.toggle('active', i === mode));
  };
  modeButtons.forEach((btn, i) => btn.addEventListener('click', () => { stopAutoShow(); setViewMode(i); }));

  document.getElementById('btnAllOn')!.addEventListener('click', () => {
    stopAutoShow();
    const now = performance.now() / 1000;
    runtimes.forEach((rt, idx) => {
      rt.targetK = 1.0;
      setLightOn(idx, true, now - idx * 0.04);
      syncLightCard(idx);
    });
  });
  document.getElementById('btnAllOff')!.addEventListener('click', () => {
    stopAutoShow();
    const now = performance.now() / 1000;
    runtimes.forEach((_, idx) => setLightOn(idx, false, now));
  });

  const chkMoon = document.getElementById('chkMoon') as HTMLInputElement;
  const chkMoonOrbit = document.getElementById('chkMoonOrbit') as HTMLInputElement;
  const rngMoonPhase = document.getElementById('rngMoonPhase') as HTMLInputElement;
  const valMoonPhase = document.getElementById('valMoonPhase') as HTMLSpanElement;
  const rngMoonPower = document.getElementById('rngMoonPower') as HTMLInputElement;
  const valMoonPower = document.getElementById('valMoonPower') as HTMLSpanElement;
  const rngMoonSize = document.getElementById('rngMoonSize') as HTMLInputElement;
  const valMoonSize = document.getElementById('valMoonSize') as HTMLSpanElement;
  const rngNight = document.getElementById('rngNight') as HTMLInputElement;
  const valNight = document.getElementById('valNight') as HTMLSpanElement;
  const rngFog = document.getElementById('rngFog') as HTMLInputElement;
  const valFog = document.getElementById('valFog') as HTMLSpanElement;
  const rngWet = document.getElementById('rngWet') as HTMLInputElement;
  const valWet = document.getElementById('valWet') as HTMLSpanElement;
  const rngBloom = document.getElementById('rngBloom') as HTMLInputElement;
  const valBloom = document.getElementById('valBloom') as HTMLSpanElement;

  const setMoonPhase = (phase: number) => {
    state.moonPhase = Math.min(1, Math.max(0, phase));
    const pos = moonPosOnOrbit(state.moonPhase);
    state.moonUvX = pos.x;
    state.moonUvY = pos.y;
  };

  const syncSlidersUI = () => {
    chkMoon.checked = state.moonEnabled;
    chkMoonOrbit.checked = state.moonAutoOrbit;
    rngMoonPhase.value = state.moonPhase.toFixed(3);
    valMoonPhase.textContent = `${Math.round(state.moonPhase * 100)}%`;
    rngMoonPower.value = state.moonPower.toFixed(2);
    valMoonPower.textContent = state.moonPower.toFixed(2);
    rngMoonSize.value = state.moonSize.toFixed(3);
    valMoonSize.textContent = `${Math.round((state.moonSize / 0.036) * 100)}%`;
    rngNight.value = state.nightDim.toFixed(2);
    valNight.textContent = `${Math.round(state.nightDim * 100)}%`;
    rngFog.value = state.fogAmount.toFixed(2);
    valFog.textContent = `${Math.round(state.fogAmount * 100)}%`;
    rngWet.value = state.wetAmount.toFixed(2);
    valWet.textContent = `${Math.round(state.wetAmount * 100)}%`;
    rngBloom.value = state.bloomAmount.toFixed(2);
    valBloom.textContent = `${Math.round(state.bloomAmount * 100)}%`;
  };

  chkMoon.addEventListener('change', () => { stopAutoShow(); state.moonEnabled = chkMoon.checked; });
  chkMoonOrbit.addEventListener('change', () => { stopAutoShow(); state.moonAutoOrbit = chkMoonOrbit.checked; });
  rngMoonPhase.addEventListener('input', () => {
    stopAutoShow();
    state.moonAutoOrbit = false;
    setMoonPhase(Number(rngMoonPhase.value));
    syncSlidersUI();
  });
  rngMoonPower.addEventListener('input', () => { stopAutoShow(); state.moonPower = Number(rngMoonPower.value); syncSlidersUI(); });
  rngMoonSize.addEventListener('input', () => { stopAutoShow(); state.moonSize = Number(rngMoonSize.value); syncSlidersUI(); });
  rngNight.addEventListener('input', () => { stopAutoShow(); state.nightDim = Number(rngNight.value); syncSlidersUI(); });
  rngFog.addEventListener('input', () => { stopAutoShow(); state.fogAmount = Number(rngFog.value); syncSlidersUI(); });
  rngWet.addEventListener('input', () => { stopAutoShow(); state.wetAmount = Number(rngWet.value); syncSlidersUI(); });
  rngBloom.addEventListener('input', () => { stopAutoShow(); state.bloomAmount = Number(rngBloom.value); syncSlidersUI(); });

  const swatchBtns = Array.from(document.querySelectorAll('#moonColors .swatch')) as HTMLButtonElement[];
  const setMoonColor = (hex: string) => {
    state.moonColorHex = hex;
    uniforms.uMoonColor.value.copy(hexToLinearVec3(hex));
    swatchBtns.forEach((b) => b.classList.toggle('active', b.dataset.color === hex));
  };
  swatchBtns.forEach((btn) => btn.addEventListener('click', () => { stopAutoShow(); setMoonColor(btn.dataset.color!); }));

  // Scrubbing horizontally on the canvas glides the Moon strictly along its celestial orbit!
  let draggingMoon = false;
  const updateMoonFromPointer = (clientX: number) => {
    const rect = canvas.getBoundingClientRect();
    const cw = rect.width;
    const ch = rect.height;
    if (!cw || !ch) return;
    let ux = (clientX - rect.left) / cw;
    const canvasAspect = cw / ch;
    const imgAspect = manifest.width / manifest.height;
    if (canvasAspect > imgAspect) {
      ux = (ux - 0.5) * (canvasAspect / imgAspect) + 0.5;
    }
    const phase = (ux - 0.12) / 0.66;
    state.moonAutoOrbit = false;
    setMoonPhase(phase);
    if (!state.moonEnabled) state.moonEnabled = true;
    syncSlidersUI();
  };

  canvas.addEventListener('pointerdown', (e) => {
    stopAutoShow();
    draggingMoon = true;
    canvas.setPointerCapture(e.pointerId);
    updateMoonFromPointer(e.clientX);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!draggingMoon) return;
    updateMoonFromPointer(e.clientX);
  });
  canvas.addEventListener('pointerup', () => { draggingMoon = false; });
  canvas.addEventListener('pointercancel', () => { draggingMoon = false; });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      stopAutoShow();
      state.moonSize = Math.min(0.072, Math.max(0.018, state.moonSize * Math.exp(-e.deltaY * 0.0008)));
      syncSlidersUI();
    },
    { passive: false },
  );

  // 24.0s Cinema Story: "九份入夜・華燈初上與月出基隆山"
  // Act 1 (0.0-2.6s): Quiet unlit Jiufen nightfall (18:30) — authentic unlit photo base (ZERO fake brightening!)
  // Act 2 (2.6-12.6s): Night deepens naturally as all 7 practical lights turn ON one by one:
  //   1F entrance -> Lower-left shop (fluorescent flicker!) -> 2F teahouse -> 3F teahouse -> Ivy fairy lights -> Left terrace -> Grand finale: Crimson Eaves Lanterns!
  // Act 3 (12.6-21.8s): Deep clear nightfall with gentle mountain mist; Full Moon rises smoothly along its orbit from BEHIND Keelung Mountain peak into the night sky!
  // Act 4 (21.8-24.0s): Serene full-lit moonlit Jiufen finale hold!
  const scriptEvents: Array<{ t: number; target: { x: number; y: number }; lightIdx?: number; on?: boolean; special?: string }> = [
    { t: 3.00, target: getLightToggleTarget(5), lightIdx: 5, on: true }, // 1F entrance turns on first
    { t: 4.30, target: getLightToggleTarget(6), lightIdx: 6, on: true }, // lower-left shop fluorescent flickers on
    { t: 5.65, target: getLightToggleTarget(2), lightIdx: 2, on: true }, // 2F teahouse warms up
    { t: 6.95, target: getLightToggleTarget(1), lightIdx: 1, on: true }, // 3F teahouse lights up
    { t: 8.25, target: getLightToggleTarget(3), lightIdx: 3, on: true }, // ivy fairy lights sparkle on
    { t: 9.55, target: getLightToggleTarget(4), lightIdx: 4, on: true }, // left open-air terrace lights up
    { t: 11.00, target: getLightToggleTarget(0), lightIdx: 0, on: true }, // crimson red lanterns ignite!
    { t: 13.00, target: getFeatureToggleTarget('moon'), special: 'moon_on' }, // Full Moon rises behind Keelung Mountain
  ];

  const applyChoreographyAt = (t: number) => {
    // Start at quiet unlit nightfall with ALL 7 practical lights OFF, then turn them ON one by one!
    const lightOnState = [false, false, false, false, false, false, false];
    const lightSwitchAt = [-10, -10, -10, -10, -10, -10, -10];
    for (const ev of scriptEvents) {
      if (t >= ev.t && ev.lightIdx !== undefined && ev.on !== undefined) {
        lightOnState[ev.lightIdx] = ev.on;
        lightSwitchAt[ev.lightIdx] = ev.t;
      }
    }

    const kArr = uniforms.uLightK.value as number[];
    const tintArr = uniforms.uLightTint.value as THREE.Vector3[];

    runtimes.forEach((rt, idx) => {
      const on = lightOnState[idx];
      const sw = lightSwitchAt[idx];
      rt.on = on;
      rt.targetK = 1.0;
      rt.switchTime = sw;
      const since = Math.max(0, t - sw);
      let k = on ? 1.0 : 0.0;

      if (sw >= 0 && on) {
        if (rt.meta.kind === 'fluorescent' && since < 0.85) {
          const flick =
            since < 0.09 ? 0.0 :
            since < 0.17 ? 0.94 :
            since < 0.27 ? 0.08 :
            since < 0.36 ? 1.02 :
            since < 0.45 ? 0.16 :
            since < 0.55 ? 1.08 : 1.0;
          k = flick;
        } else if (rt.meta.kind === 'neon' && since < 0.55) {
          const flick = since < 0.07 ? 0.1 : since < 0.16 ? 1.0 : since < 0.24 ? 0.22 : 1.0;
          k = flick;
        } else {
          k = easeInOut(since / 0.65);
        }
      }

      if (on && k > 0.1) {
        if (rt.meta.kind === 'fairy') k *= 0.94 + 0.06 * Math.sin(t * 2.8 + rt.flickerSeed);
        else if (rt.meta.kind === 'lantern') k *= 0.97 + 0.03 * Math.sin(t * 1.35 + rt.flickerSeed);
      }
      rt.currentK = k;
      kArr[idx] = k;

      const tint = tintArr[idx];
      if ((rt.meta.kind === 'tungsten' || rt.meta.kind === 'lantern') && k < 0.92) {
        const warm = 1.0 - Math.min(1, k / 0.92);
        tint.set(1.0 + warm * 0.28, 1.0 - warm * 0.24, 1.0 - warm * 0.56);
      } else {
        tint.set(1.0, 1.0, 1.0);
      }
      syncLightCard(idx);
    });

    setViewMode(0);

    // Continuous nightfall clock from 18:30 -> 20:00
    const totalMins = Math.round(18 * 60 + 30 + (Math.min(t, SHOW_DURATION) / SHOW_DURATION) * 90);
    const hh = String(Math.floor(totalMins / 60)).padStart(2, '0');
    const mm = String(totalMins % 60).padStart(2, '0');
    state.clockText = `${hh}:${mm}`;

    // Pure natural darkening from authentic twilight base (0.96 -> 0.66), NEVER force-brightening!
    state.nightDim = 0.96 - easeInOut(Math.max(0, (t - 1.2) / 13.0)) * 0.30;
    state.fogAmount = 0.14 + easeInOut(Math.max(0, (t - 8.5) / 8.0)) * 0.22;
    state.bloomAmount = 0.12 + easeInOut(Math.max(0, (t - 3.0) / 9.0)) * 0.26;

    // Full Moon enters along its astronomical orbit starting behind Keelung Mountain (13.0s -> 22.0s)
    if (t < 13.0) {
      state.moonEnabled = false;
      state.moonPower = 0.0;
      setMoonPhase(0.06);
    } else {
      state.moonEnabled = true;
      state.moonSize = 0.038;
      setMoonColor('#d6e8ff');
      const moonRiseP = easeInOut((t - 13.0) / 8.8);
      state.moonPower = 0.95 * easeInOut((t - 13.0) / 1.4);
      // Glides organically from behind Keelung Mountain peak (0.08) up to clear sky above valley (0.48)
      setMoonPhase(0.08 + moonRiseP * 0.40);
    }

    // Restrained cursor: appears during lighting-up clicks, then fades cleanly away for the moonrise finale!
    cursorState.visible = t >= 2.2 && t <= 13.9;
    cursorState.clicking = false;
    cursorState.rippleProgress = -1;

    if (cursorState.visible) {
      let prevPos = { x: 0.66, y: 0.86 };
      let prevT = 2.2;
      let nextPos = scriptEvents[0].target;
      let nextT = scriptEvents[0].t;
      for (let i = 0; i < scriptEvents.length; i++) {
        const ev = scriptEvents[i];
        if (t >= ev.t) {
          prevPos = ev.target;
          prevT = ev.t;
          if (i + 1 < scriptEvents.length) {
            nextPos = scriptEvents[i + 1].target;
            nextT = scriptEvents[i + 1].t;
          } else {
            nextPos = { x: 0.94, y: 0.95 };
            nextT = 14.0;
          }
        }
      }
      const moveStart = prevT + 0.16;
      const moveEnd = Math.max(moveStart + 0.18, nextT - 0.10);
      if (t < moveStart) {
        cursorState.x = prevPos.x;
        cursorState.y = prevPos.y;
      } else if (t > moveEnd) {
        cursorState.x = nextPos.x;
        cursorState.y = nextPos.y;
      } else {
        const q = easeInOut((t - moveStart) / (moveEnd - moveStart));
        cursorState.x = prevPos.x + (nextPos.x - prevPos.x) * q;
        cursorState.y = prevPos.y + (nextPos.y - prevPos.y) * q;
      }

      for (const ev of scriptEvents) {
        const dtEv = t - ev.t;
        if (dtEv >= -0.05 && dtEv <= 0.10) cursorState.clicking = true;
        if (dtEv >= 0 && dtEv <= 0.45) {
          cursorState.rippleProgress = dtEv / 0.45;
          cursorState.rippleX = ev.target.x;
          cursorState.rippleY = ev.target.y;
        }
      }
    }

    stageStatus.textContent =
      t < 2.8 ? `${state.clockText}  九份入夜・熄燈靜謐時刻` :
      t < 12.8 ? `${state.clockText}  天色漸暗・阿妹茶樓華燈初上` :
      t < 21.5 ? `${state.clockText}  滿月沿軌道自基隆山升起・山嵐微起` :
      `${state.clockText}  九份月夜・滿燈阿妹茶樓`;
    syncSlidersUI();
  };

  const updateLivePhysics = (nowSec: number, dt: number) => {
    const kArr = uniforms.uLightK.value as number[];
    const tintArr = uniforms.uLightTint.value as THREE.Vector3[];

    runtimes.forEach((rt, idx) => {
      const goal = rt.on ? rt.targetK : 0.0;
      const since = Math.max(0, nowSec - rt.switchTime);
      let effectiveK = rt.currentK;

      if (rt.on && rt.meta.kind === 'fluorescent' && since < 0.72) {
        const flick =
          since < 0.08 ? 0.0 :
          since < 0.14 ? 0.94 :
          since < 0.22 ? 0.10 :
          since < 0.30 ? 0.98 :
          since < 0.37 ? 0.20 :
          since < 0.45 ? 1.06 : 1.0;
        effectiveK = goal * flick;
        rt.currentK = effectiveK;
      } else if (rt.on && rt.meta.kind === 'neon' && since < 0.55) {
        const flick = since < 0.06 ? 0.1 : since < 0.13 ? 1.0 : since < 0.19 ? 0.22 : 1.0;
        effectiveK = goal * flick;
        rt.currentK = effectiveK;
      } else {
        const speed = rt.on ? 4.8 : 7.5;
        rt.currentK += (goal - rt.currentK) * Math.min(1, dt * speed);
        effectiveK = rt.currentK;
      }

      if (rt.on && effectiveK > 0.1) {
        if (rt.meta.kind === 'fairy') effectiveK *= 0.94 + 0.06 * Math.sin(nowSec * 3.1 + rt.flickerSeed);
        else if (rt.meta.kind === 'lantern') effectiveK *= 0.97 + 0.03 * Math.sin(nowSec * 1.45 + rt.flickerSeed);
      }

      const tint = tintArr[idx];
      if ((rt.meta.kind === 'tungsten' || rt.meta.kind === 'lantern') && effectiveK < 0.9) {
        const warm = 1.0 - Math.min(1, effectiveK / 0.9);
        tint.set(1.0 + warm * 0.24, 1.0 - warm * 0.24, 1.0 - warm * 0.54);
      } else {
        tint.set(1.0, 1.0, 1.0);
      }
      kArr[idx] = effectiveK;
    });
  };

  const pushUniforms = (tSec: number) => {
    uniforms.uTime.value = tSec;
    uniforms.uNightDim.value = state.nightDim;
    uniforms.uFogAmount.value = state.fogAmount;
    uniforms.uWetAmount.value = state.wetAmount;
    uniforms.uBloomAmount.value = state.bloomAmount;
    uniforms.uMoonEnabled.value = state.moonEnabled ? 1.0 : 0.0;
    uniforms.uMoonUv.value.set(state.moonUvX, state.moonUvY);
    uniforms.uMoonSize.value = state.moonSize;
    uniforms.uMoonPower.value = state.moonPower;
  };

  const renderExportComposite = (tSec: number) => {
    const prevW = canvas.width;
    const prevH = canvas.height;
    const prevPR = renderer.getPixelRatio();
    renderer.setPixelRatio(1);
    renderer.setSize(1920, 1080, false);
    uniforms.uResolution.value.set(1920, 1080);
    renderer.render(scene, camera);

    drawCompositeFrame(exportCtx, canvas, {
      viewMode: state.viewMode,
      timeSec: tSec,
      clockText: state.clockText,
      lights: runtimes.map((rt) => ({
        id: rt.meta.id,
        label: rt.meta.label,
        colorCss: toCssHex(rt.meta.color),
        on: rt.on,
        k: rt.currentK,
      })),
      moonEnabled: state.moonEnabled,
      moonColorHex: state.moonColorHex,
      fogAmount: state.fogAmount,
      showPanel: true,
      cursor: cursorState,
    });

    renderer.setPixelRatio(prevPR);
    renderer.setSize(prevW / prevPR, prevH / prevPR, false);
    uniforms.uResolution.value.set(prevW, prevH);
  };

  let offlineMode = false;
  window.__demoDuration = SHOW_DURATION;
  window.__renderDemoFrame = (tSec: number) => {
    offlineMode = true;
    applyChoreographyAt(tSec);
    pushUniforms(tSec);
    renderExportComposite(tSec);
    return exportComposite.toDataURL('image/jpeg', 0.94);
  };
  window.__jiufenReady = true;

  const btnAutoShow = document.getElementById('btnAutoShow') as HTMLButtonElement;
  const stopAutoShow = () => {
    if (!state.autoShow) return;
    state.autoShow = false;
    cursorState.visible = false;
    exportComposite.style.display = 'none';
    btnAutoShow.textContent = '自動演繹 Demo';
    stageStatus.textContent = '左右拖曳調整月亮軌道位置・滾輪調整月亮大小';
  };
  const startAutoShow = () => {
    offlineMode = false;
    state.autoShow = true;
    state.autoShowStart = performance.now() / 1000;
    exportComposite.style.display = 'block';
    btnAutoShow.textContent = '停止演繹';
  };
  btnAutoShow.addEventListener('click', () => (state.autoShow ? stopAutoShow() : startAutoShow()));

  const btnRecord = document.getElementById('btnRecord') as HTMLButtonElement;
  let recorder: MediaRecorder | null = null;
  let recTimer = 0;

  btnRecord.addEventListener('click', () => {
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
      return;
    }
    const mime =
      ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((t) =>
        MediaRecorder.isTypeSupported(t),
      ) || '';
    if (!mime) {
      alert('此瀏覽器不支援畫布錄影');
      return;
    }
    startAutoShow();
    const stream = exportComposite.captureStream(30);
    const chunks: Blob[] = [];
    recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 14_000_000 });
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunks.push(ev.data);
    };
    recorder.onstop = () => {
      window.clearTimeout(recTimer);
      stream.getTracks().forEach((tr) => tr.stop());
      btnRecord.classList.remove('recording');
      btnRecord.textContent = '錄製 1080p 影片';
      stopAutoShow();
      if (chunks.length > 0) {
        const blob = new Blob(chunks, { type: mime.split(';')[0] });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `Jiufen_Moonrise_1080p.${mime.includes('mp4') ? 'mp4' : 'webm'}`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      }
    };
    btnRecord.classList.add('recording');
    btnRecord.textContent = '錄製 1080p 中 24s';
    recorder.start();
    recTimer = window.setTimeout(() => {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    }, Math.round(SHOW_DURATION * 1000) + 250);
  });

  let prevMs = performance.now();
  const animate = (nowMs: number) => {
    const dt = Math.min(0.05, (nowMs - prevMs) / 1000);
    prevMs = nowMs;
    const nowSec = nowMs / 1000;

    if (!offlineMode) {
      if (state.autoShow) {
        const elapsed = (nowSec - state.autoShowStart) % SHOW_DURATION;
        applyChoreographyAt(elapsed);
        pushUniforms(elapsed);
        renderExportComposite(elapsed);
      } else {
        if (state.moonEnabled && state.moonAutoOrbit && !draggingMoon) {
          // Gentle, serene lunar drift across the sky (~28s full moonrise-to-moonset loop)
          setMoonPhase((state.moonPhase + dt * 0.035) % 1.0);
          rngMoonPhase.value = state.moonPhase.toFixed(3);
          valMoonPhase.textContent = `${Math.round(state.moonPhase * 100)}%`;
        }
        updateLivePhysics(nowSec, dt);
        pushUniforms(nowSec);
      }
      renderer.render(scene, camera);
    }

    requestAnimationFrame(animate);
  };

  requestAnimationFrame(animate);
}

boot().catch((err) => {
  console.error(err);
  const el = document.getElementById('stageStatus');
  if (el) el.textContent = `載入失敗：${err instanceof Error ? err.message : String(err)}`;
});
