import * as THREE from 'three/webgpu';
import { createRenderer } from '../engine/Renderer';
import { PostFX } from '../engine/PostFX';
import { Settings, TIERS, loadSettings, saveSettings, isTouchDevice } from '../engine/Quality';
import { buildEnvironment } from '../engine/Environment';
import { Flashlight } from '../engine/Flashlight';
import { LampSystem } from '../engine/Lamps';
import { HeightFog, DustMotes } from '../engine/Atmosphere';
import { Input } from '../engine/Input';
import { CollisionWorld } from '../engine/Collision';
import { FPSController } from '../engine/FPSController';
import { AudioEngine } from '../engine/Audio';
import { loadLevel, LevelData } from '../engine/LevelLoader';
import { buildProceduralCorridor } from './ProceduralCorridor';
import { Doors } from './Doors';
import { Hud, SettingsOverlay } from '../ui/UI';

export interface GameOptions {
  /** produce the level (GLB or generated); textureSize hints procedural texture resolution */
  loadLevel: (textureSize: number, status: (s: string) => void) => Promise<LevelData>;
  /** player starts with the torch on */
  flashlight: boolean;
  /** generic "E opens nearest door" behaviour (corridor demo) */
  genericDoors: boolean;
  environmentIntensity: number;
}

export const corridorLevel = async (textureSize: number, status: (s: string) => void) =>
  (await loadLevel('corridor', status).catch((e) => {
    console.warn('[level] GLB load failed, using procedural corridor', e);
    return null;
  })) ?? buildProceduralCorridor(textureSize);

/**
 * Runtime: wires the engine modules together around one level (renderer,
 * post, player, lights, audio, UI). Game-specific logic plugs in through
 * `updaters` and the public fields (see house/HouseGame.ts).
 */
export class Game {
  readonly opts: GameOptions;
  /** per-frame hooks run after the player update, before rendering */
  readonly updaters: ((dt: number, t: number) => void)[] = [];
  /** set false to disable the settings key/gear (e.g. during overlays) */
  allowSettings = true;

  renderer!: THREE.WebGPURenderer;
  backend: 'webgpu' | 'webgl2' = 'webgl2';
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 80);
  readonly settings: Settings = loadSettings();
  readonly audio = new AudioEngine();
  readonly collision = new CollisionWorld();
  readonly fog = new HeightFog();
  input!: Input;
  post!: PostFX;
  flashlight!: Flashlight;
  lamps!: LampSystem;
  dust!: DustMotes;
  controller!: FPSController;
  doors: Doors | null = null;
  level!: LevelData;
  hud!: Hud;
  overlay!: SettingsOverlay;
  playing = false;
  private clock = new THREE.Timer();
  elapsed = 0;
  private rayO = new THREE.Vector3();
  private rayD = new THREE.Vector3();
  /** `?nopost` renders without the post chain (debugging) */
  private noPost = new URLSearchParams(location.search).has('nopost');

  constructor(opts: Partial<GameOptions> = {}) {
    this.opts = { loadLevel: corridorLevel, flashlight: true, genericDoors: true, environmentIntensity: 0.07, ...opts };
  }

  async init(container: HTMLElement, status: (s: string) => void) {
    status('initialising renderer…');
    const { renderer, backend } = await createRenderer(container);
    this.renderer = renderer;
    this.backend = backend;
    this.applyResolution();

    const profile = TIERS[this.settings.tier];

    status('building environment…');
    this.scene.background = new THREE.Color(0x000000);
    this.scene.environment = buildEnvironment(renderer);
    this.scene.environmentIntensity = this.opts.environmentIntensity;
    this.fog.apply(this.scene);

    status('loading level…');
    this.level = await this.opts.loadLevel(profile.textureSize, status);
    this.scene.add(this.level.root);
    this.doors = this.level.doors.length ? new Doors(this.level.doors) : null;
    this.rebuildCollision();

    // lights
    this.lamps = new LampSystem(6, profile.lampShadows, Math.min(profile.shadowMapSize, 1024));
    for (const l of this.level.lamps) this.lamps.add({ ...l, meta: { id: l.id, night: l.night, day: l.day } }, { bulb: l.bulb ?? true, emissive: l.emissive });
    this.lamps.finalize();
    this.scene.add(this.lamps.group);

    this.flashlight = new Flashlight(this.camera, { shadowMapSize: profile.shadowMapSize });
    this.flashlight.on = this.opts.flashlight;
    this.scene.add(this.flashlight.group);
    this.scene.add(this.camera);

    this.dust = new DustMotes(profile.dustCount, this.flashlight);
    this.scene.add(this.dust.sprite);

    // input + player
    this.input = new Input(renderer.domElement);
    this.controller = new FPSController(this.camera, this.input, this.collision);
    this.controller.teleport(this.level.spawn.feet, this.level.spawn.yaw);
    this.flashlight.initOrientation();
    this.controller.onFootstep = (speed, running) => this.audio.footstep(speed, running);
    this.lamps.setLevelListener((level, pos) => {
      const d = pos.distanceTo(this.camera.position);
      this.audio.setBuzz(level / (1 + d * d * 0.15));
    });

    // post
    this.post = new PostFX(renderer, this.scene, this.camera);
    this.post.build(this.settings);

    // UI
    this.hud = new Hud();
    this.overlay = new SettingsOverlay(this.settings, (s, key) => this.onSettingsChanged(s, key));
    this.overlay.setInfo(`backend: ${this.backend} · level: ${this.level.source}`);
    this.overlay.onToggle = (open) => {
      this.input.enabled = !open && this.playing;
      if (!open && this.playing) this.input.requestPointerLock();
    };
    this.applyVisibilityToggles();
    this.bindActions();

    window.addEventListener('resize', () => this.onResize());
    let wasLocked = false;
    document.addEventListener('pointerlockchange', () => {
      // Escape releases pointer lock → show settings as pause menu
      const locked = this.input.pointerLocked;
      if (this.playing && wasLocked && !locked && !this.overlay.open) this.overlay.toggle(true);
      wasLocked = locked;
    });

    status('compiling shaders…');
    try {
      await renderer.compileAsync(this.scene, this.camera);
    } catch (e) {
      console.warn('[compile]', e);
    }

    // render loop starts immediately (scene sits behind the black start screen)
    renderer.setAnimationLoop(() => this.frame());
    status(`ready · ${this.backend.toUpperCase()}`);
  }

  async start() {
    await this.audio.start().catch((e) => console.warn('[audio]', e));
    this.playing = true;
    this.input.enabled = true;
    this.input.requestPointerLock();
    this.overlay.gear.classList.toggle('show', isTouchDevice());
    document.querySelectorAll('.touch-btn').forEach((b) => b.classList.toggle('show', isTouchDevice()));
    // a small welcome stutter of the torch
    setTimeout(() => {
      this.flashlight.stutter(0.6);
      this.audio.click();
    }, 2500);
  }

  /**
   * Debug/test helper: renders one frame (with the post chain) into an
   * offscreen target and returns it as a PNG data URL. Headless Chrome can't
   * screenshot WebGPU canvases, this works for both backends.
   */
  async debugReadback(): Promise<string> {
    const r = this.renderer;
    const size = r.getDrawingBufferSize(new THREE.Vector2());
    const w = Math.floor(size.x), h = Math.floor(size.y);
    const rt = new THREE.RenderTarget(w, h, { type: THREE.UnsignedByteType });
    r.setRenderTarget(rt);
    if (this.noPost) r.render(this.scene, this.camera);
    else this.post.render();
    r.setRenderTarget(null);
    const px = (await r.readRenderTargetPixelsAsync(rt, 0, 0, w, h)) as Uint8Array;
    rt.dispose();
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(w, h);
    // WebGL reads bottom-up, WebGPU top-down
    const flip = this.backend === 'webgl2';
    for (let y = 0; y < h; y++) {
      const src = (flip ? h - 1 - y : y) * w * 4;
      img.data.set(px.subarray(src, src + w * 4), y * w * 4);
    }
    ctx.putImageData(img, 0, 0);
    return c.toDataURL('image/png');
  }

  private bindActions() {
    this.input.on('flashlight', () => {
      if (!this.playing) return;
      this.flashlight.toggle();
      this.audio.click();
    });
    this.input.on('settings', () => {
      if (this.playing && this.allowSettings) this.overlay.toggle();
    });
    this.input.on('interact', () => {
      if (!this.playing || !this.doors || !this.opts.genericDoors) return;
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
      this.doors.interact(this.camera.position, fwd);
    });
    if (this.doors) {
      this.doors.onLocked = () => this.hud.toast('locked');
      this.doors.onMove = () => this.rebuildCollision();
    }
    this.renderer.domElement.addEventListener('click', () => {
      if (this.playing && !this.overlay.open && !this.input.pointerLocked) this.input.requestPointerLock();
    });
    // touch buttons
    const mk = (label: string, bottom: number, action: string) => {
      const b = document.createElement('button');
      b.className = 'touch-btn';
      b.textContent = label;
      b.style.bottom = `calc(${bottom}px + env(safe-area-inset-bottom))`;
      b.addEventListener('touchstart', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.input.emit(action);
      });
      document.body.appendChild(b);
    };
    if (this.opts.flashlight) mk('TORCH', 110, 'flashlight');
  }

  rebuildCollision() {
    const doorOf = (m: THREE.Mesh) => (m.userData.door as string | undefined) ?? m.name;
    const meshes = this.level.collisionMeshes.filter((m) => !this.doors || !this.doors.doors.some((d) => d.name === doorOf(m)) || this.doors.isBlocking(doorOf(m)));
    this.collision.build(meshes);
  }

  private onSettingsChanged(s: Settings, key: keyof Settings) {
    if (key === 'tier') {
      const p = TIERS[s.tier];
      Object.assign(s, p.defaults, { resolutionScale: p.defaultScale });
      this.flashlight.setShadowMapSize(p.shadowMapSize);
      this.lamps.configure(p.lampShadows, Math.min(p.shadowMapSize, 1024));
      this.dust.setCount(p.dustCount);
      this.overlay.sync();
    }
    if (key === 'exposure') {
      this.renderer.toneMappingExposure = s.exposure;
    } else if (key === 'resolutionScale' || key === 'tier') {
      this.applyResolution();
    }
    if (['tier', 'toneMapping', 'ao', 'bloom', 'chromatic', 'grain', 'vignette', 'fxaa'].includes(key)) this.post.build(s);
    this.applyVisibilityToggles();
    saveSettings(s);
  }

  private applyVisibilityToggles() {
    this.flashlight.beamEnabled = this.settings.volumetric;
    this.dust.sprite.visible = this.settings.dust;
  }

  private applyResolution() {
    const p = TIERS[this.settings.tier];
    const pr = Math.min(window.devicePixelRatio || 1, p.maxPixelRatio) * this.settings.resolutionScale;
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
  }

  private onResize() {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.applyResolution();
  }

  private frame() {
    this.clock.update();
    const dt = Math.min(this.clock.getDelta(), 0.1);
    this.elapsed += dt;

    this.input.update();
    this.controller.update(dt);
    this.doors?.update(dt);

    this.flashlight.getWorldRay(this.rayO, this.rayD);
    const hit = this.collision.raycast(this.rayO, this.rayD, this.flashlight.range);
    this.flashlight.update(dt, hit);
    this.lamps.update(dt, this.elapsed, this.camera.position);
    this.dust.update(this.camera);
    for (const u of this.updaters) u(dt, this.elapsed);
    this.audio.setListener(this.camera.position, this.rayD.set(0, 0, -1).applyQuaternion(this.camera.quaternion));

    if (this.noPost) this.renderer.render(this.scene, this.camera);
    else this.post.render();
    this.hud?.tick(dt, this.settings.showFps && this.playing);
  }
}
