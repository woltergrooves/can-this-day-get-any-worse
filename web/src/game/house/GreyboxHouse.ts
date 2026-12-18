import * as THREE from 'three/webgpu';
import { floorTiles, fbmField, mulberry32 } from '../../engine/ProceduralTextures';
import type { LevelData, LevelLamp, DoorDef } from '../../engine/LevelLoader';

/**
 * Code-generated greybox of the house + garden + driveway + car, using the
 * same node names the Blender pipeline exports in house.glb, so the story
 * code works unchanged when the real asset arrives:
 *
 *   TV_Screen, Sofa_Seat, Window_Glass, Glass, Tap, BackDoor, BackDoor_Handle,
 *   FrontDoor, Peephole, Peephole_View, Visitor_Spot, Stalker_Garden,
 *   Package_Spot, Package_Box, Package_Lid, Note, Timer_Display,
 *   Car, Car_DriverSeat, Car_DriverDoor, Car_PassengerSeat, Spawn_Day
 *
 * Coordinates: metres, +Y up. Living room x∈[-6,0] z∈[-6,0] (TV on the west
 * wall, sliding door to the garden on the north wall), kitchen x∈[0,6],
 * hallway x∈[-2,2] z∈[0,4] with the front door at z=4, porch and driveway south.
 */

function noiseTex(size: number, seed: number, base: [number, number, number], amp: number, scale = 8): THREE.DataTexture {
  const n = fbmField(size, scale, 4, seed, 0.55);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const k = 1 + (n[i] - 0.5) * amp;
    data[i * 4] = Math.min(255, base[0] * k * 255);
    data[i * 4 + 1] = Math.min(255, base[1] * k * 255);
    data[i * 4 + 2] = Math.min(255, base[2] * k * 255);
    data[i * 4 + 3] = 255;
  }
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}

/** wooden plank floor albedo */
function planks(size: number, seed: number): THREE.DataTexture {
  const grain = fbmField(size, 4, 5, seed, 0.6);
  const rnd = mulberry32(seed);
  const rows = 8;
  const tint: number[] = Array.from({ length: rows * 4 }, () => 0.8 + rnd() * 0.35);
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const row = Math.floor((y / size) * rows);
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const off = (row * 0.37) % 1;
      const seg = Math.floor(((x / size + off) % 1) * 2);
      const t = tint[row * 4 + seg];
      const edge = (y % (size / rows)) < 2 || Math.abs(((x / size + off) % 0.5)) < 0.004 ? 0.45 : 1;
      const g = 0.75 + Math.sin((x / size) * 90 + grain[i] * 12) * 0.08 + grain[i] * 0.3;
      data[i * 4] = Math.min(255, 0.36 * t * g * edge * 255);
      data[i * 4 + 1] = Math.min(255, 0.24 * t * g * edge * 255);
      data[i * 4 + 2] = Math.min(255, 0.15 * t * g * edge * 255);
      data[i * 4 + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

function worldUV(geo: THREE.BufferGeometry, offset: THREE.Vector3, tile: number) {
  const pos = geo.getAttribute('position');
  const nor = geo.getAttribute('normal');
  const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i) + offset.x, y = pos.getY(i) + offset.y, z = pos.getZ(i) + offset.z;
    const nx = Math.abs(nor.getX(i)), ny = Math.abs(nor.getY(i));
    let u: number, v: number;
    if (ny > 0.5) { u = x; v = z; } else if (nx > 0.5) { u = z; v = y; } else { u = x; v = y; }
    uv.setXY(i, u / tile, v / tile);
  }
  uv.needsUpdate = true;
}

export function buildGreyboxHouse(textureSize: number): LevelData {
  const root = new THREE.Group();
  root.name = 'GreyboxHouse';
  const col: THREE.Mesh[] = [];
  const T = Math.min(textureSize, 512);
  const rnd = mulberry32(77);

  const std = (p: THREE.MeshStandardMaterialParameters) => new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0, ...p });
  const M = {
    wall: std({ map: noiseTex(T, 3, [0.72, 0.69, 0.62], 0.12, 6), roughness: 0.9 }),
    wallKitchen: std({ map: noiseTex(T, 4, [0.62, 0.66, 0.6], 0.1, 6), roughness: 0.8 }),
    ceiling: std({ color: 0xb8b4aa, roughness: 0.95 }),
    floorWood: std({ map: planks(Math.max(T, 512), 9), roughness: 0.55 }),
    floorKitchen: (() => { const t = floorTiles(T, 12); return std({ map: t.map, normalMap: t.normalMap, roughnessMap: t.roughnessMap, roughness: 1 }); })(),
    grass: std({ map: noiseTex(T, 5, [0.11, 0.15, 0.07], 0.6, 16), roughness: 1 }),
    concrete: std({ map: noiseTex(T, 6, [0.36, 0.35, 0.33], 0.3, 12), roughness: 0.95 }),
    asphalt: std({ map: noiseTex(T, 7, [0.09, 0.09, 0.09], 0.5, 32), roughness: 0.9 }),
    fabric: std({ map: noiseTex(256, 8, [0.2, 0.22, 0.26], 0.25, 24), roughness: 1 }),
    wood: std({ color: 0x3b2a1c, roughness: 0.6 }),
    darkWood: std({ color: 0x1d1510, roughness: 0.5 }),
    door: std({ color: 0xd8d2c4, roughness: 0.5 }),
    frontDoor: std({ color: 0x2a3a2e, roughness: 0.45 }),
    metal: std({ color: 0x9a9a9a, roughness: 0.3, metalness: 1 }),
    black: std({ color: 0x050505, roughness: 0.35 }),
    counter: std({ color: 0x8a8378, roughness: 0.35 }),
    cardboard: std({ map: noiseTex(256, 11, [0.55, 0.42, 0.27], 0.25, 20), roughness: 0.9 }),
    paper: std({ color: 0xe8e2d0, roughness: 0.95 }),
    carPaint: std({ color: 0x3a4652, roughness: 0.25, metalness: 0.6 }),
    carInterior: std({ color: 0x1a1a1a, roughness: 0.8 }),
    foliage: std({ color: 0x0f170c, roughness: 1 }),
    bark: std({ color: 0x241a12, roughness: 1 }),
    fence: std({ map: noiseTex(256, 13, [0.25, 0.2, 0.15], 0.4, 10), roughness: 1 }),
    glass: new THREE.MeshPhysicalMaterial({ color: 0x8899a0, roughness: 0.04, metalness: 0, transparent: true, opacity: 0.12, depthWrite: false, envMapIntensity: 2 }),
    drinkGlass: new THREE.MeshPhysicalMaterial({ color: 0xcfe0e8, roughness: 0.05, transparent: true, opacity: 0.35, depthWrite: false, envMapIntensity: 3 }),
    tvScreen: std({ color: 0x000000, roughness: 0.15, emissive: 0xffffff, emissiveIntensity: 0 }),
    lampShade: std({ color: 0xe8d8b0, emissive: 0xffc070, emissiveIntensity: 0.6, roughness: 1, side: THREE.DoubleSide }),
  };

  const box = (name: string, w: number, h: number, d: number, x: number, y: number, z: number, m: THREE.Material, opts: { tile?: number; collide?: boolean; parent?: THREE.Object3D; shadow?: boolean } = {}) => {
    const g = new THREE.BoxGeometry(w, h, d);
    if (opts.tile) worldUV(g, new THREE.Vector3(x, y, z), opts.tile);
    const mesh = new THREE.Mesh(g, m);
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.castShadow = opts.shadow ?? true;
    mesh.receiveShadow = true;
    (opts.parent ?? root).add(mesh);
    if (opts.collide ?? true) col.push(mesh);
    return mesh;
  };
  const empty = (name: string, x: number, y: number, z: number, rotY = 0, parent: THREE.Object3D = root) => {
    const o = new THREE.Object3D();
    o.name = name;
    o.position.set(x, y, z);
    o.rotation.y = rotY;
    parent.add(o);
    return o;
  };

  const H = 2.6, t = 0.2;
  // ---- ground, slab, ceiling, roof
  const ground = box('Ground', 80, 0.1, 80, 0, -0.07, 0, M.grass, { tile: 4, shadow: false });
  ground.receiveShadow = true;
  box('Floor_Living', 6, 0.1, 6, -3, -0.05, -3, M.floorWood, { tile: 2 });
  box('Floor_Kitchen', 6, 0.1, 6, 3, -0.05, -3, M.floorKitchen, { tile: 2 });
  box('Floor_Hall', 4, 0.1, 4, 0, -0.05, 2, M.floorWood, { tile: 2 });
  box('Ceiling_Main', 12.4, 0.12, 6.4, 0, H + 0.06, -3, M.ceiling, { collide: false });
  box('Ceiling_Hall', 4.4, 0.12, 4.2, 0, H + 0.06, 2, M.ceiling, { collide: false });
  box('Roof', 13, 0.3, 11, 0, H + 0.4, -1, M.black, { collide: false });

  // ---- walls (helper for a wall along X or Z with rectangular openings)
  type Opening = { a: number; b: number; h: number; sill?: number };
  const wallX = (z: number, x0: number, x1: number, openings: Opening[], mat: THREE.Material) => {
    let cur = x0;
    for (const o of [...openings].sort((p, q) => p.a - q.a)) {
      if (o.a > cur) box('Wall', o.a - cur, H, t, (cur + o.a) / 2, H / 2, z, mat, { tile: 2.6 });
      box('Wall_Lintel', o.b - o.a, H - o.h, t, (o.a + o.b) / 2, o.h + (H - o.h) / 2, z, mat, { tile: 2.6 });
      if (o.sill) box('Wall_Sill', o.b - o.a, o.sill, t, (o.a + o.b) / 2, o.sill / 2, z, mat, { tile: 2.6 });
      cur = o.b;
    }
    if (x1 > cur) box('Wall', x1 - cur, H, t, (cur + x1) / 2, H / 2, z, mat, { tile: 2.6 });
  };
  const wallZ = (x: number, z0: number, z1: number, openings: Opening[], mat: THREE.Material) => {
    let cur = z0;
    for (const o of [...openings].sort((p, q) => p.a - q.a)) {
      if (o.a > cur) box('Wall', t, H, o.a - cur, x, H / 2, (cur + o.a) / 2, mat, { tile: 2.6 });
      box('Wall_Lintel', t, H - o.h, o.b - o.a, x, o.h + (H - o.h) / 2, (o.a + o.b) / 2, mat, { tile: 2.6 });
      if (o.sill) box('Wall_Sill', t, o.sill, o.b - o.a, x, o.sill / 2, (o.a + o.b) / 2, mat, { tile: 2.6 });
      cur = o.b;
    }
    if (z1 > cur) box('Wall', t, H, z1 - cur, x, H / 2, (cur + z1) / 2, mat, { tile: 2.6 });
  };
  // north (garden side): sliding door (living), back door (kitchen), kitchen window
  wallX(-6, -6.1, 6.1, [{ a: -5, b: -1, h: 2.2 }, { a: 1.2, b: 3.4, h: 2.1, sill: 1.1 }, { a: 4, b: 5, h: 2.1 }], M.wall);
  // south of rooms (outer) + interior wall to hallway with doorway into living room
  wallX(0, -6.1, -2, [{ a: -5, b: -3.4, h: 2.0, sill: 0.9 }], M.wall);
  wallX(0, 2, 6.1, [], M.wallKitchen);
  wallX(0, -2, 2, [{ a: -1.6, b: -0.6, h: 2.1 }], M.wall);
  // hallway side walls & front wall with front door
  wallZ(-2, 0, 4.1, [], M.wall);
  wallZ(2, 0, 4.1, [], M.wall);
  wallX(4, -2.1, 2.1, [{ a: -0.5, b: 0.5, h: 2.1 }], M.wall);
  // west (TV) / east walls, living-kitchen divider with opening
  wallZ(-6, -6, 0, [], M.wall);
  wallZ(6, -6, 0, [], M.wallKitchen);
  wallZ(0, -6, 0, [{ a: -2.6, b: -1.4, h: 2.1 }], M.wall);

  // ---- living room
  const sofa = new THREE.Group();
  sofa.name = 'Sofa';
  sofa.position.set(-2.2, 0, -3);
  root.add(sofa);
  box('Sofa_Base', 0.9, 0.42, 2.2, 0, 0.21, 0, M.fabric, { parent: sofa, collide: false });
  box('Sofa_Back', 0.22, 0.5, 2.2, 0.36, 0.67, 0, M.fabric, { parent: sofa, collide: false });
  box('Sofa_ArmL', 0.9, 0.26, 0.2, 0, 0.55, -1.0, M.fabric, { parent: sofa, collide: false });
  box('Sofa_ArmR', 0.9, 0.26, 0.2, 0, 0.55, 1.0, M.fabric, { parent: sofa, collide: false });
  for (const z of [-0.5, 0.5]) box('Sofa_Cushion', 0.7, 0.12, 0.95, -0.05, 0.48, z, M.fabric, { parent: sofa, collide: false });
  col.push(box('Sofa_Collider', 0.9, 0.9, 2.2, -2.2, 0.45, -3, M.fabric, { collide: false, shadow: false }));
  (col[col.length - 1] as THREE.Mesh).visible = false;
  empty('Sofa_Seat', -2.25, 1.12, -2.75, Math.PI / 2); // eye position when seated; faces -X (TV)
  // TV + stand
  box('TV_Stand', 0.45, 0.5, 1.8, -5.65, 0.25, -3, M.darkWood);
  box('TV_Body', 0.08, 0.78, 1.32, -5.7, 1.05, -3, M.black);
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(1.24, 0.7), M.tvScreen);
  screen.name = 'TV_Screen';
  screen.position.set(-5.655, 1.05, -3);
  screen.rotation.y = Math.PI / 2;
  root.add(screen);
  // coffee table, rug, floor lamp, shelf
  box('CoffeeTable', 0.6, 0.06, 1.1, -3.4, 0.42, -3, M.wood);
  for (const [dx, dz] of [[-0.25, -0.5], [0.25, -0.5], [-0.25, 0.5], [0.25, 0.5]]) box('CoffeeTable_Leg', 0.04, 0.4, 0.04, -3.4 + dx, 0.2, -3 + dz, M.wood, { collide: false });
  box('Rug', 2.4, 0.01, 2.8, -3.6, 0.005, -3, M.fabric, { collide: false, shadow: false });
  box('Lamp_Pole', 0.03, 1.5, 0.03, -5.4, 0.75, -5.4, M.metal, { collide: false });
  const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.22, 0.28, 24, 1, true), M.lampShade);
  shade.position.set(-5.4, 1.55, -5.4);
  shade.name = 'Lamp_Living_Shade';
  root.add(shade);
  box('Shelf', 0.35, 1.8, 1.0, -5.8, 0.9, -0.8, M.darkWood);
  // sliding door frame + glass
  box('SlidingDoor_Frame_Top', 4.0, 0.08, 0.12, -3, 2.2, -6, M.darkWood, { collide: false });
  box('SlidingDoor_Mullion', 0.08, 2.2, 0.12, -3, 1.1, -6, M.darkWood, { collide: false });
  const glass = box('Window_Glass', 4.0, 2.2, 0.02, -3, 1.1, -6, M.glass, { shadow: false });
  glass.castShadow = false;
  box('KitchenWindow_Glass', 2.2, 1.0, 0.02, 2.3, 1.6, -6, M.glass, { shadow: false }).castShadow = false;

  // ---- kitchen
  box('Counter', 2.6, 0.9, 0.62, 2.3, 0.45, -5.6, M.darkWood);
  box('Counter_Top', 2.7, 0.04, 0.66, 2.3, 0.92, -5.6, M.counter);
  box('Sink', 0.5, 0.02, 0.4, 2.0, 0.93, -5.6, M.metal, { collide: false });
  const tap = new THREE.Group();
  tap.name = 'Tap';
  tap.position.set(2.0, 0.94, -5.82);
  root.add(tap);
  const tapPipe = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.3, 12), M.metal);
  tapPipe.position.y = 0.15;
  tap.add(tapPipe);
  const tapSpout = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.013, 0.16, 12), M.metal);
  tapSpout.rotation.x = Math.PI / 2;
  tapSpout.position.set(0, 0.29, 0.08);
  tap.add(tapSpout);
  const glassGeo = new THREE.CylinderGeometry(0.035, 0.03, 0.12, 20, 1, true);
  const drink = new THREE.Mesh(glassGeo, M.drinkGlass);
  drink.name = 'Glass';
  drink.position.set(3.05, 1.0, -5.55);
  root.add(drink);
  box('Fridge', 0.7, 1.85, 0.7, 5.5, 0.925, -5.5, std({ color: 0xd9d9d4, roughness: 0.3 }));
  box('KitchenTable', 1.2, 0.05, 0.8, 3, 0.75, -2.5, M.wood);
  // back door (hinge at x=4, opens inward)
  const backDoor = empty('BackDoor', 4.0, 0, -6.0, 0);
  const bdPanel = box('BackDoor_Panel', 1.0, 2.08, 0.05, 0.5, 1.04, 0.03, M.door, { parent: backDoor });
  bdPanel.userData.door = 'BackDoor';
  box('BackDoor_Window', 0.5, 0.6, 0.06, 0.5, 1.55, 0.03, M.glass, { parent: backDoor, collide: false }).castShadow = false;
  const bdHandle = empty('BackDoor_Handle', 0.88, 1.0, 0.09, 0, backDoor);
  const lever = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.02, 0.02), M.metal);
  lever.position.x = -0.05;
  bdHandle.add(lever);

  // ---- hallway + front door (hinge at x=-0.5, z=4; opens inward)
  const frontDoor = empty('FrontDoor', -0.5, 0, 3.97, 0);
  const fdPanel = box('FrontDoor_Panel', 1.0, 2.08, 0.06, 0.5, 1.04, 0, M.frontDoor, { parent: frontDoor });
  fdPanel.userData.door = 'FrontDoor';
  const peep = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.08, 12), M.metal);
  peep.name = 'Peephole';
  peep.rotation.x = Math.PI / 2;
  peep.position.set(0.5, 1.6, 0);
  frontDoor.add(peep);
  const fdHandle = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.02, 0.03), M.metal);
  fdHandle.position.set(0.85, 1.0, -0.05);
  frontDoor.add(fdHandle);
  empty('Peephole_View', 0, 1.6, 4.06, Math.PI); // looks out (+Z)
  empty('Visitor_Spot', 0, 0.15, 4.85, Math.PI); // feet of the visitor on the porch; faces the door (-Z)
  box('CoatRack', 0.05, 1.8, 0.05, 1.7, 0.9, 3.5, M.darkWood);
  box('HallTable', 0.4, 0.8, 0.9, 1.75, 0.4, 1.8, M.darkWood);

  // ---- porch, driveway, garden
  box('Porch', 3, 0.15, 1.6, 0, 0.075, 4.8, M.concrete, { tile: 2 });
  box('Driveway', 3.2, 0.04, 12, 4.4, 0.0, 10, M.asphalt, { tile: 3, collide: false });
  box('Path', 1.2, 0.03, 6, 0, 0.0, 8.5, M.concrete, { tile: 2, collide: false });
  empty('Package_Spot', 0.55, 0.15, 4.75);
  empty('Stalker_Garden', -3.4, 0, -12.5, 0); // faces the house (+Z)
  empty('Spawn_Day', 0, 0, 1.2, Math.PI);
  // fence and trees
  for (let x = -14; x <= 14; x += 0.2) box('Fence', 0.16, 1.9 + rnd() * 0.08, 0.04, x, 0.95, -17, M.fence, { collide: false });
  box('Fence_Collider', 30, 2, 0.2, 0, 1, -17, M.fence, { collide: true, shadow: false }).visible = false;
  for (let i = 0; i < 14; i++) {
    const x = -13 + rnd() * 26, z = -9 - rnd() * 7.5;
    if (Math.abs(x + 3.4) < 1.4 && z > -14) continue; // keep the stalker spot clear
    const h = 3 + rnd() * 4;
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.16, h, 8), M.bark);
    trunk.position.set(x, h / 2, z);
    trunk.castShadow = true;
    root.add(trunk);
    for (let k = 0; k < 3; k++) {
      const blob = new THREE.Mesh(new THREE.IcosahedronGeometry(0.9 + rnd() * 0.8, 1), M.foliage);
      blob.position.set(x + (rnd() - 0.5) * 1.2, h - 0.3 + rnd() * 1.2, z + (rnd() - 0.5) * 1.2);
      blob.castShadow = true;
      root.add(blob);
    }
  }
  // hedges along the street
  for (let x = -14; x < 2; x += 1.1) box('Hedge', 1.1, 1.2, 0.9, x, 0.6, 15, M.foliage, { collide: false });

  // ---- package (box + hinged lid + note + timer display)
  const pkg = new THREE.Group();
  pkg.name = 'Package_Box';
  root.add(pkg);
  const bw = 0.34, bh = 0.2, bd = 0.26;
  const walls: [number, number, number, number, number, number][] = [
    [bw, 0.01, bd, 0, 0.005, 0], [bw, bh, 0.01, 0, bh / 2, -bd / 2], [bw, bh, 0.01, 0, bh / 2, bd / 2],
    [0.01, bh, bd, -bw / 2, bh / 2, 0], [0.01, bh, bd, bw / 2, bh / 2, 0],
  ];
  for (const w of walls) box('Package_Wall', w[0], w[1], w[2], w[3], w[4], w[5], M.cardboard, { parent: pkg, collide: false });
  const lid = new THREE.Group();
  lid.name = 'Package_Lid';
  lid.position.set(0, bh, -bd / 2); // hinge on the back edge
  pkg.add(lid);
  box('Package_LidPanel', bw + 0.01, 0.012, bd + 0.01, 0, 0.006, bd / 2, M.cardboard, { parent: lid, collide: false });
  box('Package_Tape', 0.05, 0.013, bd + 0.012, 0, 0.007, bd / 2, std({ color: 0x9a8a6a, roughness: 0.4 }), { parent: lid, collide: false });
  const note = new THREE.Mesh(new THREE.PlaneGeometry(0.12, 0.08), M.paper);
  note.name = 'Note';
  note.rotation.x = -Math.PI / 2;
  note.rotation.z = 0.25;
  note.position.set(0.05, 0.014, bd / 2);
  note.castShadow = true;
  lid.add(note);
  // inside: a cheap black device with a display (texture assigned by the timer)
  box('Package_Device', 0.2, 0.06, 0.12, 0, 0.04, 0, M.black, { parent: pkg, collide: false });
  const disp = new THREE.Mesh(new THREE.PlaneGeometry(0.16, 0.05), std({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 0 }));
  disp.name = 'Timer_Display';
  disp.rotation.x = -Math.PI / 2;
  disp.position.set(0, 0.0705, 0);
  pkg.add(disp);
  pkg.position.set(0.55, 0.15, 4.75);
  pkg.rotation.y = 0.3;
  pkg.visible = false;

  // ---- car (nose towards the house, driver on the left = -X side)
  const car = new THREE.Group();
  car.name = 'Car';
  car.position.set(4.4, 0, 9.5);
  root.add(car);
  const carCol = box('Car_Body', 1.8, 0.75, 4.4, 0, 0.55, 0, M.carPaint, { parent: car, collide: false });
  carCol.scale.y = 1;
  box('Car_Hood', 1.76, 0.1, 1.2, 0, 0.95, -1.5, M.carPaint, { parent: car, collide: false });
  box('Car_Trunk', 1.76, 0.1, 0.8, 0, 0.95, 1.8, M.carPaint, { parent: car, collide: false });
  box('Car_Roof', 1.6, 0.06, 1.9, 0, 1.47, 0.25, M.carPaint, { parent: car, collide: false });
  for (const [x, z] of [[-0.78, -0.7], [0.78, -0.7], [-0.78, 1.18], [0.78, 1.18]]) box('Car_Pillar', 0.06, 0.5, 0.08, x, 1.2, z, M.carPaint, { parent: car, collide: false });
  box('Car_Windshield', 1.56, 0.02, 0.62, 0, 1.2, -0.85, M.glass, { parent: car, collide: false }).rotation.x = -1.0;
  box('Car_Dash', 1.6, 0.22, 0.4, 0, 0.98, -0.55, M.carInterior, { parent: car, collide: false });
  const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.18, 0.02, 10, 28), M.carInterior);
  wheel.position.set(-0.4, 1.05, -0.3);
  wheel.rotation.x = -0.5;
  car.add(wheel);
  for (const x of [-0.4, 0.4]) {
    box('Car_SeatBase', 0.5, 0.12, 0.5, x, 0.55, 0.2, M.carInterior, { parent: car, collide: false });
    box('Car_SeatBack', 0.5, 0.65, 0.12, x, 0.92, 0.5, M.carInterior, { parent: car, collide: false }).rotation.x = -0.15;
  }
  for (const [x, z] of [[-0.85, -1.3], [0.85, -1.3], [-0.85, 1.4], [0.85, 1.4]]) {
    const w = new THREE.Mesh(new THREE.CylinderGeometry(0.33, 0.33, 0.22, 20), M.black);
    w.rotation.z = Math.PI / 2;
    w.position.set(x, 0.33, z);
    car.add(w);
  }
  empty('Car_DriverSeat', -0.4, 1.12, 0.32, 0, car);
  empty('Car_PassengerSeat', 0.4, 0.62, 0.2, 0, car);
  const carDoor = empty('Car_DriverDoor', -0.92, 0, -0.55, 0, car); // hinge at the front edge
  box('Car_DriverDoor_Panel', 0.05, 0.6, 1.1, 0, 0.8, 0.55, M.carPaint, { parent: carDoor, collide: false });
  car.updateMatrixWorld(true);
  // car collider (world space, axis aligned)
  const cc = box('Car_Collider', 1.9, 1.5, 4.5, 4.4, 0.75, 9.5, M.black, { shadow: false });
  cc.visible = false;

  // ---- lamps
  const lamps: LevelLamp[] = [
    { position: new THREE.Vector3(-5.4, 1.55, -5.4), color: 0xffb46a, intensity: 12, night: 12, day: 0, range: 7, mode: 'steady', bulb: false },
    { position: new THREE.Vector3(3, 2.45, -3), color: 0xfff0dc, intensity: 16, night: 16, day: 0, range: 8, mode: 'steady', bulb: true },
    { position: new THREE.Vector3(0, 2.45, 2), color: 0xffd9a8, intensity: 10, night: 10, day: 0, range: 6, mode: 'steady', bulb: true },
    { position: new THREE.Vector3(-3, 2.35, -6.35), color: 0xffcf90, intensity: 4, night: 4, day: 0, range: 9, mode: 'buzz', bulb: true },
    { position: new THREE.Vector3(0, 2.35, 4.35), color: 0xffd090, intensity: 8, night: 8, day: 5, range: 7, mode: 'steady', bulb: true },
  ];

  const doors: DoorDef[] = [
    { node: frontDoor, name: 'FrontDoor', locked: false, yawClosed: 0, yawOpen: 1.75, open: false },
    { node: backDoor, name: 'BackDoor', locked: true, yawClosed: 0, yawOpen: -1.6, open: false },
  ];

  root.updateMatrixWorld(true);
  return {
    source: 'greybox',
    root,
    collisionMeshes: col,
    lamps,
    doors,
    spawn: { feet: new THREE.Vector3(-2.25, 0, -2.75), yaw: Math.PI / 2 },
    manifest: {},
  };
}
