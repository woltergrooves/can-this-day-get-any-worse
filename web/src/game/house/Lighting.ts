import * as THREE from 'three/webgpu';
import type { Game } from '../Game';

export type LightingPreset = 'night' | 'dawn';

interface PresetDef {
  sky: number;
  sunColor: number;
  sunIntensity: number;
  sunDir: THREE.Vector3Tuple;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  fogColor: [number, number, number];
  fogDensity: number;
  envIntensity: number;
  lampScale: number;
  exposure: number;
  /** per-lamp intensity overrides by manifest light id (artistic) */
  overrides?: Record<string, number>;
}

const PRESETS: Record<LightingPreset, PresetDef> = {
  // late evening: cold moonlight in the garden, warm practicals inside
  night: {
    // a faintly lit night sky + denser garden fog so the moonlit fence line doesn't read as a hard band
    sky: 0x070a12,
    sunColor: 0x7d9cff,
    sunIntensity: 0.3,
    sunDir: [-0.4, 0.8, -0.45],
    hemiSky: 0x1a2440,
    hemiGround: 0x050505,
    hemiIntensity: 0.05,
    fogColor: [0.012, 0.016, 0.026],
    fogDensity: 0.07,
    envIntensity: 0.05,
    lampScale: 0.3,
    exposure: 1.0,
    // TV + floor lamp only in the living room: the pendant off makes the window a black mirror
    overrides: { living_pendant: 0 },
  },
  // early morning twilight: blue hour, low warm sun on the horizon
  dawn: {
    sky: 0x4a5f78,
    sunColor: 0xffb27a,
    sunIntensity: 1.1,
    sunDir: [0.7, 0.22, 0.6],
    hemiSky: 0x8aa0c0,
    hemiGround: 0x2a2620,
    hemiIntensity: 0.9,
    fogColor: [0.3, 0.36, 0.44],
    fogDensity: 0.03,
    envIntensity: 0.35,
    lampScale: 0.5,
    exposure: 0.9,
  },
};

/**
 * Day/night presets. Light objects are created once and only their values
 * change, so switching presets never recompiles shaders.
 */
export class Lighting {
  readonly sun = new THREE.DirectionalLight(0xffffff, 0);
  readonly hemi = new THREE.HemisphereLight(0xffffff, 0x000000, 0);
  current: LightingPreset = 'night';
  /** per-day darkening (days.ts) */
  dayExposure = 1;
  dayLamp = 1;

  constructor(private game: Game, center = new THREE.Vector3(0, 0, -2)) {
    const s = this.sun;
    s.castShadow = true;
    s.shadow.mapSize.set(2048, 2048);
    s.shadow.camera.left = -18;
    s.shadow.camera.right = 18;
    s.shadow.camera.top = 18;
    s.shadow.camera.bottom = -18;
    s.shadow.camera.near = 1;
    s.shadow.camera.far = 70;
    s.shadow.bias = -0.0005;
    s.shadow.normalBias = 0.03;
    s.target.position.copy(center);
    game.scene.add(s, s.target, this.hemi);
    this.apply('night');
  }

  apply(name: LightingPreset) {
    const p = PRESETS[name];
    this.current = name;
    const g = this.game;
    (g.scene.background as THREE.Color).setHex(p.sky);
    this.sun.color.setHex(p.sunColor);
    this.sun.intensity = p.sunIntensity;
    this.sun.position.copy(this.sun.target.position).addScaledVector(new THREE.Vector3(...p.sunDir).normalize(), 35);
    this.hemi.color.setHex(p.hemiSky);
    this.hemi.groundColor.setHex(p.hemiGround);
    this.hemi.intensity = p.hemiIntensity;
    g.fog.u.color.value.setRGB(...p.fogColor);
    g.fog.u.density.value = p.fogDensity;
    g.scene.environmentIntensity = p.envIntensity;
    g.lamps.intensityScale = p.lampScale * this.dayLamp;
    // per-lamp night/day intensities from the level (house.json lights[].night/day)
    const key = name === 'night' ? 'night' : 'day';
    for (const d of g.lamps.defs) {
      const v = d.meta?.[key];
      if (typeof v === 'number') d.intensity = v;
      const id = d.meta?.id as string | undefined;
      if (id && p.overrides && id in p.overrides) d.intensity = p.overrides[id];
    }
    g.renderer.toneMappingExposure = g.settings.exposure * p.exposure * this.dayExposure;
  }
}
