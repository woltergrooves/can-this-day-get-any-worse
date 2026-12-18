import * as THREE from 'three/webgpu';
import { uniform, float, vec3, vec4, instanceIndex, hash, time, mod, varying, uv, smoothstep, abs, step, Fn } from 'three/tsl';
import { mulberry32 } from '../../engine/ProceduralTextures';

/**
 * Rain: GPU-only streaks wrapped in a box around the camera (no CPU work),
 * masked out inside the house footprint so it never rains indoors.
 */
export class Rain {
  readonly sprite: THREE.Sprite;
  private cam = uniform(new THREE.Vector3());
  readonly strength = uniform(0);
  readonly indoorMin = uniform(new THREE.Vector3(0.3, -1, -8.7));
  readonly indoorMax = uniform(new THREE.Vector3(11.7, 3.2, -0.3));

  constructor(count = 6000) {
    const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    mat.fog = false;
    const B = vec3(18, 9, 18);
    const fi = instanceIndex.toFloat();
    const seed = vec3(hash(fi), hash(fi.add(17.31)), hash(fi.add(91.7)));
    const speed = hash(fi.add(5.5)).mul(2).add(7.5);
    const raw = seed.mul(B).sub(vec3(0, time.mul(speed), 0)).add(vec3(time.mul(0.6), 0, time.mul(0.25)));
    const local = mod(raw.sub(this.cam), B).sub(B.mul(0.5));
    mat.positionNode = local;
    mat.scaleNode = vec3(0.006, 0.42, 1) as any;
    const world = varying(local.add(this.cam));
    const s = this.strength;
    mat.colorNode = Fn(() => {
      const inside = step(this.indoorMin.x, world.x)
        .mul(step(world.x, this.indoorMax.x))
        .mul(step(this.indoorMin.z, world.z))
        .mul(step(world.z, this.indoorMax.z))
        .mul(step(world.y, this.indoorMax.y));
      const streak = smoothstep(0.5, 0.0, abs(uv().x.sub(0.5))).mul(smoothstep(0.0, 0.3, uv().y)).mul(smoothstep(1.0, 0.7, uv().y));
      const a = streak.mul(float(1).sub(inside)).mul(s).mul(0.16);
      return vec4(vec3(0.75, 0.8, 0.9).mul(a), 1);
    })();
    this.sprite = new THREE.Sprite(mat);
    this.sprite.count = count;
    this.sprite.frustumCulled = false;
    this.sprite.visible = false;
    this.sprite.renderOrder = 12;
  }

  set(on: boolean) {
    this.sprite.visible = on;
    this.strength.value = on ? 1 : 0;
  }

  update(camera: THREE.Camera) {
    this.cam.value.copy(camera.position);
    this.sprite.position.copy(camera.position);
    this.sprite.updateMatrixWorld();
  }

  /** is a world point inside the dry house footprint? */
  isIndoors(p: THREE.Vector3) {
    const a = this.indoorMin.value, b = this.indoorMax.value;
    return p.x > a.x && p.x < b.x && p.z > a.z && p.z < b.z && p.y < b.y;
  }
}

/** Water stream from the tap spout into the sink (clear or brown). */
export class TapStream {
  readonly mesh: THREE.Mesh;
  private mat: THREE.MeshPhysicalMaterial;
  constructor(spout: THREE.Vector3, length = 0.3) {
    this.mat = new THREE.MeshPhysicalMaterial({ color: 0xcfe4ef, roughness: 0.05, transparent: true, opacity: 0.45, depthWrite: false, envMapIntensity: 3 });
    const geo = new THREE.CylinderGeometry(0.008, 0.011, length, 10, 1, true);
    geo.translate(0, -length / 2, 0);
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.position.copy(spout);
    this.mesh.visible = false;
    this.mesh.castShadow = false;
    this.mesh.renderOrder = 5;
  }
  set(on: boolean, brown = false) {
    this.mesh.visible = on;
    this.mat.color.setHex(brown ? 0x5a3a18 : 0xcfe4ef);
    this.mat.opacity = brown ? 0.9 : 0.45;
    this.mat.roughness = brown ? 0.35 : 0.05;
  }
  update(t: number) {
    if (this.mesh.visible) this.mesh.scale.set(1 + Math.sin(t * 40) * 0.08, 1, 1 + Math.cos(t * 33) * 0.08);
  }
}

/** Broken drinking glass: a handful of glinting shards on the floor. */
export function makeShards(center: THREE.Vector3, seed = 7): THREE.Group {
  const g = new THREE.Group();
  g.name = 'Glass_Shards';
  const rnd = mulberry32(seed);
  const mat = new THREE.MeshPhysicalMaterial({ color: 0xe8f4fa, roughness: 0.02, metalness: 0.3, transparent: true, opacity: 0.95, envMapIntensity: 6, emissive: 0x9fb2c0, emissiveIntensity: 0.6, side: THREE.DoubleSide, depthWrite: false });
  // spilled water: a dark glossy puddle under the shards
  const puddle = new THREE.Mesh(
    new THREE.CircleGeometry(0.34, 40),
    new THREE.MeshPhysicalMaterial({ color: 0x05070a, roughness: 0.02, metalness: 0, transparent: true, opacity: 0.8, envMapIntensity: 5, depthWrite: false }),
  );
  puddle.rotation.x = -Math.PI / 2;
  puddle.scale.set(1.25, 0.8, 1);
  puddle.position.set(center.x + 0.05, center.y + 0.002, center.z);
  g.add(puddle);
  for (let i = 0; i < 34; i++) {
    const s = 0.018 + rnd() * (i < 8 ? 0.07 : 0.03);
    const geo = new THREE.BufferGeometry();
    const pts = [0, 0, 0, s * (0.5 + rnd()), 0, s * (rnd() - 0.5), s * (rnd() - 0.5), 0, s * (0.5 + rnd())];
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    geo.computeVertexNormals();
    const m = new THREE.Mesh(geo, mat);
    const r = Math.pow(rnd(), 0.6) * 0.55;
    const a = rnd() * Math.PI * 2;
    m.position.set(center.x + Math.cos(a) * r, center.y + 0.003 + rnd() * 0.002, center.z + Math.sin(a) * r);
    m.rotation.set((rnd() - 0.5) * 0.3, rnd() * 6.28, (rnd() - 0.5) * 0.3);
    g.add(m);
  }
  // the glass base survives in one piece
  const base = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.012, 16, 1, false, 0, 4.2), mat);
  base.position.set(center.x + 0.08, center.y + 0.006, center.z - 0.05);
  g.add(base);
  return g;
}

/**
 * Wet look for exterior surfaces (rain): lower roughness and darker albedo on
 * materials whose name matches; restores the originals on `set(false)`.
 */
export class WetSurfaces {
  private saved = new Map<THREE.MeshStandardMaterial, { roughness: number; color: THREE.Color; map: number }>();
  private mats: THREE.MeshStandardMaterial[] = [];
  private soaked: THREE.MeshStandardMaterial[] = [];

  constructor(root: THREE.Object3D, pattern = /grass|paver|asphalt|street|concrete|roof|brick|car_paint|doormat|fence|bark|leaves|ground|porch/i, soakPattern = /cardboard/i) {
    const seen = new Set<THREE.Material>();
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      for (const mat of (Array.isArray(m.material) ? m.material : [m.material]) as THREE.MeshStandardMaterial[]) {
        if (seen.has(mat) || !mat.isMeshStandardMaterial) continue;
        seen.add(mat);
        const name = `${mat.name} ${m.name}`;
        if (soakPattern.test(name)) this.soaked.push(mat);
        else if (pattern.test(name)) this.mats.push(mat);
      }
    });
    for (const mat of [...this.mats, ...this.soaked]) this.saved.set(mat, { roughness: mat.roughness, color: mat.color.clone(), map: mat.envMapIntensity });
  }

  set(wet: boolean) {
    for (const mat of this.mats) {
      const s = this.saved.get(mat)!;
      mat.roughness = wet ? Math.max(0.08, s.roughness * 0.3) : s.roughness;
      mat.color.copy(s.color).multiplyScalar(wet ? 0.72 : 1);
      mat.envMapIntensity = wet ? s.map * 2.5 : s.map;
    }
    for (const mat of this.soaked) {
      const s = this.saved.get(mat)!;
      // soaked cardboard: darker, browner, slightly glossy
      mat.color.copy(s.color).multiply(wet ? new THREE.Color(0.55, 0.45, 0.36) : new THREE.Color(1, 1, 1));
      mat.roughness = wet ? 0.55 : s.roughness;
    }
  }
}
