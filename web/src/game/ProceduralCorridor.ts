import * as THREE from 'three/webgpu';
import { concreteWall, floorTiles, ceilingPanels, paintedMetal, mulberry32 } from '../engine/ProceduralTextures';
import type { LevelData, LevelLamp } from '../engine/LevelLoader';

/**
 * Built-in fallback level (used when no GLB from the Blender pipeline is
 * present): an abandoned hospital corridor with door alcoves, ceiling pipes,
 * fixtures and a few props. Everything uses procedural PBR textures.
 */

/** Rewrites UVs of an axis-aligned box geometry to world-space metres / tileSize. */
function worldUV(geo: THREE.BufferGeometry, offset: THREE.Vector3, tile: number, vFromFloor = false) {
  const pos = geo.getAttribute('position');
  const nor = geo.getAttribute('normal');
  const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i) + offset.x, y = pos.getY(i) + offset.y, z = pos.getZ(i) + offset.z;
    const nx = Math.abs(nor.getX(i)), ny = Math.abs(nor.getY(i));
    let u: number, v: number;
    if (ny > 0.5) { u = x; v = z; }
    else if (nx > 0.5) { u = z; v = y; }
    else { u = x; v = y; }
    uv.setXY(i, u / tile, vFromFloor ? v / tile : v / tile);
  }
  uv.needsUpdate = true;
}

export function buildProceduralCorridor(textureSize: number): LevelData {
  const root = new THREE.Group();
  root.name = 'ProceduralCorridor';
  const col: THREE.Mesh[] = [];
  const rnd = mulberry32(1234);

  const T = textureSize;
  const wallTex = concreteWall(T, 11);
  const floorTex = floorTiles(T, 5);
  const ceilTex = ceilingPanels(Math.min(T, 512), 8);
  const metalTex = paintedMetal(Math.min(T, 512), 21, [0.2, 0.26, 0.25]);
  const doorTex = paintedMetal(Math.min(T, 512), 33, [0.32, 0.3, 0.24]);

  const mat = (set: ReturnType<typeof concreteWall>, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) =>
    new THREE.MeshStandardMaterial({
      map: set.map,
      normalMap: set.normalMap,
      roughnessMap: set.roughnessMap,
      roughness: 1,
      metalness: 0,
      ...extra,
    });
  const wallMat = mat(wallTex);
  const floorMat = mat(floorTex, { normalScale: new THREE.Vector2(0.6, 0.6) });
  const ceilMat = mat(ceilTex);
  const metalMat = mat(metalTex, { metalness: 0.6 });
  const doorMat = mat(doorTex, { metalness: 0.4 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x050505, roughness: 1 });

  const W = 3.0, H = 2.9, L = 24, thick = 0.3;

  const box = (w: number, h: number, d: number, x: number, y: number, z: number, m: THREE.Material, tile: number, collide = true, shadow = true) => {
    const g = new THREE.BoxGeometry(w, h, d);
    const off = new THREE.Vector3(x, y, z);
    worldUV(g, off, tile);
    const mesh = new THREE.Mesh(g, m);
    mesh.position.copy(off);
    mesh.castShadow = shadow;
    mesh.receiveShadow = true;
    root.add(mesh);
    if (collide) col.push(mesh);
    return mesh;
  };

  // floor & ceiling
  box(W + 6, thick, L + 2, 0, -thick / 2, -L / 2, floorMat, 2);
  box(W, thick, L + 2, 0, H + thick / 2, -L / 2, ceilMat, 1.2);

  // walls with door openings: list of z centres per side
  const doorW = 1.1, doorH = 2.15;
  const doors: Record<number, number[]> = { [-1]: [-5, -14], [1]: [-9, -18] };
  for (const side of [-1, 1]) {
    const x = side * (W / 2 + thick / 2);
    const openings = doors[side].slice().sort((a, b) => b - a);
    let zStart = 1;
    for (const dz of openings) {
      const zEnd = dz + doorW / 2;
      const len = zStart - zEnd;
      box(thick, H, len, x, H / 2, zStart - len / 2, wallMat, H);
      // lintel above door
      box(thick, H - doorH, doorW, x, doorH + (H - doorH) / 2, dz, wallMat, H);
      // recessed door (closed, slightly ajar on one)
      const door = box(0.06, doorH, doorW - 0.04, x + side * 0.12, doorH / 2, dz, doorMat, 1.2);
      if (dz === -9) {
        // ajar: rotate around its hinge edge, darkness behind
        door.geometry.translate(0, 0, (doorW - 0.04) / 2);
        door.position.z -= (doorW - 0.04) / 2;
        door.rotation.y = side * 0.45;
        box(0.02, doorH, doorW, x + side * 0.9, doorH / 2, dz, darkMat, 1, false, false);
        // pocket room behind
        box(thick, H, 3, x + side * 3.2, H / 2, dz, wallMat, H);
        box(3, H, thick, x + side * 1.7, H / 2, dz - 1.5, wallMat, H);
        box(3, H, thick, x + side * 1.7, H / 2, dz + 1.5, wallMat, H);
        box(3, thick, 3, x + side * 1.7, H + thick / 2, dz, ceilMat, 1.2, false);
      }
      // door frame
      const fr = 0.07;
      box(0.12, doorH, fr, x - side * 0.02, doorH / 2, dz - doorW / 2 - fr / 2, metalMat, 1, false);
      box(0.12, doorH, fr, x - side * 0.02, doorH / 2, dz + doorW / 2 + fr / 2, metalMat, 1, false);
      box(0.12, fr, doorW + fr * 2, x - side * 0.02, doorH + fr / 2, dz, metalMat, 1, false);
      zStart = dz - doorW / 2;
    }
    const len = zStart - -L;
    box(thick, H, len, x, H / 2, zStart - len / 2, wallMat, H);
    // skirting / handrail
    box(0.04, 0.12, L + 1, side * (W / 2 - 0.02), 0.06, -L / 2 + 0.5, metalMat, 1, false);
    box(0.06, 0.05, L + 1, side * (W / 2 - 0.05), 0.95, -L / 2 + 0.5, metalMat, 1, false);
  }
  // end walls (far end has a dark doorway)
  box(W + thick * 2, H, thick, 0, H / 2, 1 + thick / 2, wallMat, H);
  box(1.0, H, thick, -1.0, H / 2, -L - thick / 2, wallMat, H);
  box(1.0, H, thick, 1.0, H / 2, -L - thick / 2, wallMat, H);
  box(1.0, H - doorH, thick, 0, doorH + (H - doorH) / 2, -L - thick / 2, wallMat, H);
  box(1.0, doorH, 0.02, 0, doorH / 2, -L - 1.2, darkMat, 1);

  // ceiling pipes
  const pipeGeo = new THREE.CylinderGeometry(0.06, 0.06, L + 1, 16);
  pipeGeo.rotateX(Math.PI / 2);
  for (const [px, py, r] of [[-1.15, H - 0.15, 1], [-0.9, H - 0.12, 0.7]] as const) {
    const p = new THREE.Mesh(pipeGeo, metalMat);
    p.scale.set(r, r, 1);
    p.position.set(px, py, -L / 2 + 0.5);
    p.castShadow = true;
    p.receiveShadow = true;
    root.add(p);
  }
  // pipe brackets
  for (let z = -1; z > -L; z -= 3) box(0.4, 0.03, 0.05, -1.05, H - 0.04, z, metalMat, 1, false);

  // lamp fixtures (cage + bulb) every 4 m
  const lamps: LevelLamp[] = [];
  const modes = ['steady', 'buzz', 'dead', 'dying', 'buzz', 'strobe'] as const;
  let li = 0;
  for (let z = -2.5; z > -L; z -= 4) {
    const fixture = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.18, 0.12, 20, 1, true), metalMat);
    fixture.position.set(0, H - 0.06, z);
    fixture.castShadow = true;
    root.add(fixture);
    const cord = new THREE.Mesh(new THREE.CylinderGeometry(0.01, 0.01, 0.1, 6), darkMat);
    cord.position.set(0, H - 0.01, z);
    root.add(cord);
    lamps.push({ position: new THREE.Vector3(0, H - 0.2, z), intensity: 7, range: 8, color: 0xffd6a0, mode: modes[li++ % modes.length], bulb: true });
  }

  // props: gurney-ish box, cabinet, fallen chair, debris
  const cabinet = box(0.5, 1.8, 0.45, -1.2, 0.9, -11.5, metalMat, 1);
  cabinet.rotation.y = 0.08;
  const gurney = box(0.7, 0.08, 1.9, 0.85, 0.75, -15.5, metalMat, 1);
  gurney.rotation.y = -0.25;
  for (const [dx, dz] of [[-0.3, -0.85], [0.3, -0.85], [-0.3, 0.85], [0.3, 0.85]]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.72, 8), metalMat);
    leg.position.set(dx, -0.37, dz);
    leg.castShadow = true;
    gurney.add(leg);
  }
  const sheet = new THREE.Mesh(
    new THREE.BoxGeometry(0.75, 0.12, 1.7),
    new THREE.MeshStandardMaterial({ color: 0x8c8470, roughness: 0.95 }),
  );
  sheet.position.y = 0.09;
  sheet.castShadow = true;
  sheet.receiveShadow = true;
  gurney.add(sheet);
  for (let i = 0; i < 40; i++) {
    const s = 0.03 + rnd() * 0.12;
    const d = new THREE.Mesh(new THREE.DodecahedronGeometry(s, 0), i % 3 ? wallMat : ceilMat);
    d.position.set((rnd() - 0.5) * (W - 0.4), s * 0.5, -3 - rnd() * (L - 5));
    d.rotation.set(rnd() * 3, rnd() * 3, rnd() * 3);
    d.castShadow = true;
    d.receiveShadow = true;
    root.add(d);
  }
  // fallen ceiling panel
  const panel = box(0.6, 0.02, 1.2, 0.4, 0.06, -7.2, ceilMat, 1.2, false);
  panel.rotation.set(0.1, 0.4, 0.05);

  root.updateMatrixWorld(true);
  return {
    source: 'procedural',
    root,
    collisionMeshes: col,
    lamps,
    doors: [],
    spawn: { feet: new THREE.Vector3(0, 0, -0.2), yaw: 0 },
    manifest: {},
  };
}
