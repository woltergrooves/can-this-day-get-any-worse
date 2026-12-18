import * as THREE from 'three/webgpu';
import { mulberry32 } from './ProceduralTextures';

export type FlickerMode = 'steady' | 'buzz' | 'dying' | 'strobe' | 'dead';

export interface LampDef {
  /** free-form data for game code (e.g. per-preset intensities) */
  meta?: Record<string, unknown>;
  position: THREE.Vector3;
  color?: THREE.ColorRepresentation;
  /** candela */
  intensity?: number;
  range?: number;
  mode?: FlickerMode;
}

export interface LampVisual {
  /** create a small emissive bulb mesh at the lamp position */
  bulb?: boolean;
  /** existing emissive materials (e.g. fluorescent tubes from a GLB) to flicker */
  emissive?: THREE.MeshStandardMaterial[];
}

interface Lamp {
  def: Required<LampDef>;
  emissive: { mat: THREE.MeshStandardMaterial; base: number }[];
  bulb: THREE.Mesh | null;
  bulbMat: THREE.MeshStandardNodeMaterial | null;
  level: number;
  seed: number;
  dropUntil: number;
  nextDrop: number;
}

/**
 * Practical (in-world) flickering lamps. To keep the shader light count
 * constant (no recompiles) a fixed pool of PointLights is re-assigned each
 * frame to the lamps nearest the player; the first `shadowCount` of the pool
 * cast shadows. Lamps beyond the pool keep their emissive bulb only.
 */
export class LampSystem {
  readonly group = new THREE.Group();
  private lamps: Lamp[] = [];
  private pool: THREE.PointLight[] = [];
  /** global multiplier on manifest candela values (artistic exposure balance) */
  intensityScale = 0.35;
  /** global power (0 = power cut); multiplies lights and emissive bulbs */
  master = 1;
  /** per-lamp multipliers by meta.id (scripted flicker) */
  readonly overrides = new Map<string, number>();
  private onLevel: ((level: number, pos: THREE.Vector3) => void) | null = null;

  constructor(private poolSize = 6, private shadowCount = 1, private shadowMapSize = 512) {}

  /** optional hook, e.g. to drive an electrical buzz sound */
  setLevelListener(fn: (level: number, pos: THREE.Vector3) => void) {
    this.onLevel = fn;
  }

  add(def: LampDef, visual: LampVisual = { bulb: true }): void {
    const rnd = mulberry32(this.lamps.length * 7919 + 13);
    const modes: FlickerMode[] = ['buzz', 'steady', 'dying', 'buzz', 'strobe'];
    const full: Required<LampDef> = {
      position: def.position.clone(),
      color: def.color ?? 0xffc98a,
      intensity: def.intensity ?? 9,
      range: def.range ?? 9,
      mode: def.mode ?? modes[Math.floor(rnd() * modes.length)],
      meta: def.meta ?? {},
    };
    let bulb: THREE.Mesh | null = null;
    let bulbMat: THREE.MeshStandardNodeMaterial | null = null;
    if (visual.bulb) {
      bulbMat = new THREE.MeshStandardNodeMaterial({
        color: 0x222222,
        emissive: new THREE.Color(full.color),
        emissiveIntensity: 6,
        roughness: 0.3,
      });
      bulb = new THREE.Mesh(new THREE.SphereGeometry(0.05, 16, 12), bulbMat);
      bulb.position.copy(full.position);
      bulb.castShadow = false;
      this.group.add(bulb);
    }
    const emissive = (visual.emissive ?? []).map((mat) => ({ mat, base: mat.emissiveIntensity || 1 }));
    this.lamps.push({ def: full, emissive, bulb, bulbMat, level: 1, seed: rnd() * 100, dropUntil: 0, nextDrop: 1 + rnd() * 4 });
  }

  /** must be called once after all lamps are added */
  finalize(): void {
    const n = Math.min(this.poolSize, this.lamps.length);
    for (let i = 0; i < n; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 9, 2);
      if (i < this.shadowCount) {
        l.castShadow = true;
        l.shadow.mapSize.set(this.shadowMapSize, this.shadowMapSize);
        l.shadow.bias = -0.002;
        l.shadow.normalBias = 0.03;
        l.shadow.camera.near = 0.1;
        l.shadow.camera.far = 12;
      }
      this.pool.push(l);
      this.group.add(l);
    }
  }

  /** mutable lamp definitions (change intensity / mode at runtime, e.g. day/night) */
  get defs(): Required<LampDef>[] {
    return this.lamps.map((l) => l.def);
  }

  get count() {
    return this.lamps.length;
  }

  update(dt: number, t: number, viewer: THREE.Vector3): void {
    for (const lamp of this.lamps) {
      lamp.level = (lamp.def.intensity > 0 ? this.flicker(lamp, t, dt) : 0) * this.master * (this.overrides.get(lamp.def.meta?.id as string) ?? 1);
      if (lamp.bulbMat) lamp.bulbMat.emissiveIntensity = 0.05 + lamp.level * 7;
      for (const e of lamp.emissive) e.mat.emissiveIntensity = e.base * (0.02 + lamp.level * 0.98);
    }
    // nearest lamps get real lights
    const sorted = this.lamps
      .filter((l) => l.def.mode !== 'dead' && l.def.intensity > 0)
      .map((l) => ({ l, d: l.def.position.distanceToSquared(viewer) }))
      .sort((a, b) => a.d - b.d);
    for (let i = 0; i < this.pool.length; i++) {
      const light = this.pool[i];
      const entry = sorted[i];
      if (!entry) {
        light.intensity = 0;
        continue;
      }
      const lamp = entry.l;
      // keep pool lights slightly below the bulb so the bulb mesh doesn't occlude its own shadow map
      light.position.copy(lamp.def.position).y -= 0.08;
      light.color.set(lamp.def.color);
      light.distance = lamp.def.range;
      light.intensity = lamp.def.intensity * lamp.level * this.intensityScale;
      if (i === 0 && this.onLevel) this.onLevel(lamp.level, lamp.def.position);
    }
  }

  private flicker(l: Lamp, t: number, dt: number): number {
    const s = l.seed;
    switch (l.def.mode) {
      case 'steady':
        return 0.92 + 0.08 * Math.sin(t * 100 + s); // mains ripple
      case 'buzz': {
        const n = Math.sin(t * 37 + s) * Math.sin(t * 23.3 + s * 2) * Math.sin(t * 7.1 + s);
        return n > 0.55 ? 0.25 : 0.85 + 0.1 * Math.sin(t * 120);
      }
      case 'dying': {
        l.nextDrop -= dt;
        if (l.nextDrop <= 0) {
          l.dropUntil = t + 0.05 + Math.random() * 0.6;
          l.nextDrop = 0.6 + Math.random() * 5;
        }
        if (t < l.dropUntil) return Math.random() < 0.5 ? 0.0 : 0.15 + Math.random() * 0.3;
        return 0.6 + 0.15 * Math.sin(t * 3 + s);
      }
      case 'strobe': {
        const phase = (t * 0.35 + s) % 1;
        if (phase < 0.08) return Math.random() < 0.5 ? 1 : 0;
        return phase < 0.5 ? 0.9 : 0.0;
      }
      case 'dead':
      default:
        return 0;
    }
  }

  /** Re-create the light pool (e.g. after a quality tier change). */
  configure(shadowCount: number, shadowMapSize: number) {
    for (const l of this.pool) {
      l.shadow?.dispose();
      l.removeFromParent();
    }
    this.pool = [];
    this.shadowCount = shadowCount;
    this.shadowMapSize = shadowMapSize;
    this.finalize();
  }

  dispose() {
    this.group.removeFromParent();
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.geometry.dispose();
        (m.material as THREE.Material).dispose();
      }
    });
  }
}
