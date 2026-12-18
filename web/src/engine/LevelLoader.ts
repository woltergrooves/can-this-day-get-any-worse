import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { LampDef, FlickerMode } from './Lamps';

/** Manifest written by the Blender pipeline (pipeline/blender → web/public/assets/*.json). All fields optional. */
export interface LevelManifest {
  glb?: string;
  glbOptimized?: string;
  spawn?: { position?: number[]; eyeHeight?: number; yaw?: number; lookAt?: number[] };
  lights?: {
    id?: string;
    node?: string;
    tubeNode?: string;
    /** emissive mesh representing the bulb/tube (house.json) */
    emissiveNode?: string;
    type?: string;
    /** per time-of-day state (house.json) */
    night?: { on?: boolean; intensity?: number };
    day?: { on?: boolean; intensity?: number };
    position: number[];
    color?: number[] | string;
    intensity?: number;
    range?: number;
    state?: string;
    flicker?: boolean;
  }[];
  interactives?: { node: string; type: string; state?: string; yawClosed?: number; yawOpen?: number; yaw?: number }[];
  colliders?: { name: string; min: number[]; max: number[] }[];
  /** anything else the pipeline writes (spawns, characters, environment …) */
  [key: string]: unknown;
}

export interface DoorDef {
  node: THREE.Object3D;
  name: string;
  locked: boolean;
  yawClosed: number;
  yawOpen: number;
  open: boolean;
}

export interface LevelLamp extends LampDef {
  emissive?: THREE.MeshStandardMaterial[];
  bulb?: boolean;
  id?: string;
  /** candela per time-of-day preset (0 = off) */
  night?: number;
  day?: number;
}

export interface LevelData {
  source: string;
  root: THREE.Object3D;
  /** meshes used for collision (not necessarily in the scene graph) */
  collisionMeshes: THREE.Mesh[];
  lamps: LevelLamp[];
  doors: DoorDef[];
  spawn: { feet: THREE.Vector3; yaw: number };
  /** raw manifest (empty object if none) */
  manifest: LevelManifest;
}

const BASE = import.meta.env.BASE_URL + 'assets/';

async function fetchGLB(url: string): Promise<ArrayBuffer | null> {
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    // dev/preview servers answer missing files with index.html → check magic "glTF"
    if (buf.byteLength < 12 || new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== 'glTF') return null;
    return buf;
  } catch {
    return null;
  }
}

async function fetchJSON<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) return null;
    const text = await res.text();
    if (!text.trim().startsWith('{')) return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

const v3 = (a: number[] | undefined, d = new THREE.Vector3()) => (a && a.length >= 3 ? new THREE.Vector3(a[0], a[1], a[2]) : d);

function stateToMode(state?: string, flicker?: boolean): FlickerMode {
  switch (state) {
    case 'off':
    case 'dead':
      return 'dead';
    case 'broken_flicker':
    case 'dying':
      return 'dying';
    case 'flicker':
    case 'buzz':
      return 'buzz';
    case 'strobe':
      return 'strobe';
    case 'steady':
      return 'steady';
    default:
      return flicker ? 'buzz' : 'steady';
  }
}

/** Yaw (our controller convention: forward = (-sin yaw, -cos yaw)) facing from `from` towards `to`. */
export function yawTowards(from: THREE.Vector3, to: THREE.Vector3): number {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}

/**
 * Loads `<name>.opt.glb` (meshopt) or `<name>.glb` plus `<name>.json`.
 * Returns null if no valid GLB is present so the caller can fall back.
 */
export async function loadLevel(name: string, onProgress?: (msg: string) => void): Promise<LevelData | null> {
  const manifest = (await fetchJSON<LevelManifest>(`${BASE}${name}.json`)) ?? {};
  const candidates = [manifest.glbOptimized ?? `${name}.opt.glb`, manifest.glb ?? `${name}.glb`];
  let buf: ArrayBuffer | null = null;
  let used = '';
  for (const c of candidates) {
    onProgress?.(`loading ${c}…`);
    buf = await fetchGLB(BASE + c);
    if (buf) {
      used = c;
      break;
    }
  }
  if (!buf) return null;

  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.parseAsync(buf, BASE);
  const root = gltf.scene;
  root.updateMatrixWorld(true);

  // --- materials / shadows; collect COL_ meshes and imported lights
  const colMeshes: THREE.Mesh[] = [];
  const allMeshes: THREE.Mesh[] = [];
  const importedLights: THREE.Light[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if ((o as THREE.Light).isLight) importedLights.push(o as THREE.Light);
    if (!mesh.isMesh) return;
    if (/^COL_/i.test(mesh.name) || /^COL_/i.test(mesh.parent?.name ?? '')) {
      colMeshes.push(mesh);
      mesh.visible = false;
      return;
    }
    allMeshes.push(mesh);
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const emissiveOnly = mats.every((m: any) => m.emissive && m.emissive.getHex() !== 0 && !m.map);
    mesh.castShadow = !emissiveOnly;
    mesh.receiveShadow = true;
    for (const m of mats as THREE.MeshStandardMaterial[]) {
      for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap'] as const) {
        const t = m[key] as THREE.Texture | null;
        if (t) t.anisotropy = 8;
      }
    }
  });

  // --- lamps
  const lamps: LevelLamp[] = [];
  if (manifest.lights?.length) {
    for (const l of manifest.lights) {
      if (l.type === 'rect_area') continue; // area lights (TV glow) are driven by game code
      const emissive: THREE.MeshStandardMaterial[] = [];
      const tubeName = l.tubeNode ?? l.emissiveNode;
      const tube = tubeName ? root.getObjectByName(tubeName) : null;
      tube?.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        // clone so each lamp flickers independently
        const src = m.material as THREE.MeshStandardMaterial;
        const mat = src.clone();
        m.material = mat;
        if (mat.emissive && mat.emissive.getHex() !== 0) emissive.push(mat);
      });
      const color = Array.isArray(l.color) ? new THREE.Color(l.color[0], l.color[1], l.color[2]) : (l.color ?? 0xffe2b0);
      const night = l.night ? (l.night.on ? l.night.intensity ?? 0 : 0) : undefined;
      const day = l.day ? (l.day.on ? l.day.intensity ?? 0 : 0) : undefined;
      const intensity = l.intensity ?? night ?? 6;
      const mode = l.night && !l.state ? 'steady' : stateToMode(l.state, l.flicker);
      lamps.push({
        id: l.id,
        position: v3(l.position),
        color,
        intensity,
        range: l.range ?? 8,
        mode,
        emissive,
        bulb: emissive.length === 0 && mode !== 'dead' && !l.night,
        night,
        day,
      });
    }
    for (const li of importedLights) li.removeFromParent();
  } else {
    // adopt punctual lights exported from Blender (KHR_lights_punctual)
    for (const li of importedLights) {
      const p = li.getWorldPosition(new THREE.Vector3());
      lamps.push({ position: p, color: li.color.clone(), intensity: Math.min(li.intensity, 50), range: (li as THREE.PointLight).distance || 8, bulb: true });
      li.removeFromParent();
    }
    // or empties named Lamp*
    if (!lamps.length) {
      root.traverse((o) => {
        if (/^lamp/i.test(o.name) && !(o as THREE.Mesh).isMesh) lamps.push({ position: o.getWorldPosition(new THREE.Vector3()), bulb: true });
      });
    }
  }

  // --- collision: COL_ meshes > manifest boxes > all visible meshes
  let collisionMeshes: THREE.Mesh[] = colMeshes;
  if (!collisionMeshes.length && manifest.colliders?.length) {
    collisionMeshes = manifest.colliders.map((c) => {
      const min = v3(c.min), max = v3(c.max);
      const size = max.clone().sub(min);
      const g = new THREE.BoxGeometry(Math.max(size.x, 0.01), Math.max(size.y, 0.01), Math.max(size.z, 0.01));
      const m = new THREE.Mesh(g);
      m.name = c.name;
      m.position.copy(min).add(max).multiplyScalar(0.5);
      m.updateMatrixWorld(true);
      return m;
    });
  }
  if (!collisionMeshes.length) collisionMeshes = allMeshes;

  // --- doors
  const doors: DoorDef[] = [];
  for (const it of manifest.interactives ?? []) {
    if (it.type !== 'door') continue;
    const node = root.getObjectByName(it.node);
    if (!node) continue;
    const yawClosed = it.yawClosed ?? node.rotation.y;
    doors.push({
      node,
      name: it.node,
      locked: it.state === 'locked',
      yawClosed,
      yawOpen: it.yawOpen ?? yawClosed + Math.PI / 2,
      open: it.state === 'open' || it.state === 'half_open',
    });
  }

  // --- spawn
  const box = new THREE.Box3().setFromObject(root);
  let feet = new THREE.Vector3((box.min.x + box.max.x) / 2, box.min.y, box.max.z - 1);
  let yaw = 0;
  const sp = manifest.spawn;
  const spawnNode = root.getObjectByName('Spawn') ?? root.getObjectByName('PlayerStart');
  if (sp?.position) {
    const p = v3(sp.position);
    const eye = sp.eyeHeight ?? (p.y > 0.6 ? 1.65 : 0);
    feet = new THREE.Vector3(p.x, p.y - eye, p.z);
    if (sp.lookAt) yaw = yawTowards(p, v3(sp.lookAt));
    else if (typeof sp.yaw === 'number') yaw = sp.yaw;
  } else if (spawnNode) {
    feet = spawnNode.getWorldPosition(new THREE.Vector3());
    if (feet.y > 0.6) feet.y -= 1.65;
  }

  return { source: used, root, collisionMeshes, lamps, doors, spawn: { feet, yaw }, manifest };
}
