import * as THREE from 'three/webgpu';
import { Game } from '../Game';
import { loadLevel, LevelData } from '../../engine/LevelLoader';
import { buildGreyboxHouse } from './GreyboxHouse';
import { Actor } from './Actors';
import { TV } from './TV';
import { Lighting, LightingPreset } from './Lighting';
import { GameClock, PackageTimer, noteTexture } from './PackageTimer';
import { Sequence, SeqWorld, Action, SeqContext, Target } from '../sequence/Sequence';
import { STORY, NOTE_LINES, NOTE_SIGNATURE, NIGHT_STEPS } from './story';
import { StoryUI } from '../../ui/StoryUI';
import { DebugOverlay } from '../../ui/DebugOverlay';
import { dayVariant, DayVariant } from './days';
import { Director, Spot } from './Director';
import { Rain, TapStream, WetSurfaces, makeShards } from './Effects';

const houseLevel = async (textureSize: number, status: (s: string) => void): Promise<LevelData> =>
  (await loadLevel('house', status).catch((e) => {
    console.warn('[house] GLB load failed, using greybox', e);
    return null;
  })) ?? buildGreyboxHouse(textureSize);

/**
 * "Can This Day Get Any Worse" – story layer on top of the engine runtime.
 * Owns the sequence, actors, TV, lighting presets, clock/timer and UI, and
 * interprets the story's actions.
 */
export class HouseGame {
  readonly game = new Game({ loadLevel: houseLevel, flashlight: false, genericDoors: false, environmentIntensity: 0.05 });
  readonly ui = new StoryUI();
  readonly clock = new GameClock();
  seq!: Sequence;
  tv!: TV;
  lighting!: Lighting;
  timer!: PackageTimer;
  actors!: { casual: Actor; suit: Actor };
  private nodes = new Map<string, THREE.Object3D>();
  private held: THREE.Object3D | null = null;
  private initial = new Map<THREE.Object3D, { parent: THREE.Object3D; matrix: THREE.Matrix4; visible: boolean }>();
  private jiggles: { node: THREE.Object3D; base: number; until: number; amount: number }[] = [];
  private tweens: { node: THREE.Object3D; prop: 'x' | 'y' | 'z'; from: number; to: number; t: number; dur: number; done: () => void }[] = [];
  private stressDecay = 0;
  private savedFov = 70;
  private peepholeOn = false;
  private tmp = new THREE.Vector3();
  /** named anchor points (position + yaw) from house.json or greybox empties */
  private anchors = new Map<string, { pos: THREE.Vector3; yaw: number; eye: boolean }>();
  private isGLB = false;
  private yardLight: THREE.SpotLight | null = null;
  private handleAxis: 'y' | 'z' = 'z';
  director!: Director;
  rain = new Rain();
  tapStream: TapStream | null = null;
  wet: WetSurfaces | null = null;
  private shards: THREE.Group | null = null;
  private carFill = new THREE.PointLight(0x9fb0c8, 0, 2.6, 2);
  private doorbellLoop = 0;
  private flickers: { id: string; until: number; vanish: boolean; done: boolean }[] = [];
  private debugUI: DebugOverlay | null = null;
  /** game-time waits (pause with the game, deterministic in slow headless runs) */
  private waiters: { until: number; resolve: () => void }[] = [];
  waitGame(seconds: number): Promise<void> {
    return new Promise((resolve) => this.waiters.push({ until: this.game.elapsed + seconds, resolve }));
  }
  get V(): DayVariant {
    return dayVariant(this.seq.ctx.loop);
  }
  private timeScaleOverride = Number(new URLSearchParams(location.search).get('timescale')) || 0;

  async init(container: HTMLElement, status: (s: string) => void) {
    const g = this.game;
    await g.init(container, status);
    const root = g.level.root;
    root.traverse((o) => {
      if (o.name && !this.nodes.has(o.name)) this.nodes.set(o.name, o);
    });
    this.isGLB = g.level.source !== 'greybox';
    // lampshades/fittings must not cast shadows from the light inside them: that produced the hard
    // horizontal band across the living-room wall and the garden glass
    root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && /shade|bulb|^light_|porch_light|streetlight_lamp/i.test(o.name + ' ' + (o.parent?.name ?? ''))) o.castShadow = false;
    });
    this.buildAnchors();
    this.ensureNodes();

    status('loading characters…');
    const [casual, suit] = await Promise.all([new Actor('casual').load('casual'), new Actor('suit').load('suit')]);
    this.actors = { casual, suit };
    g.scene.add(casual.root, suit.root);

    const screen = this.nodes.get('TV_Screen') as THREE.Mesh | undefined;
    const m = g.level.manifest as any;
    const tvGlow = (m.lights ?? []).find((l: any) => l.type === 'rect_area' || l.emissiveNode === 'TV_Screen');
    this.tv = new TV(screen ?? new THREE.Mesh(new THREE.PlaneGeometry(1, 0.6)), {
      flipY: !this.isGLB,
      facing: tvGlow?.facing ? new THREE.Vector3(...(tvGlow.facing as [number, number, number])) : undefined,
    });
    this.tv.addTo(g.scene);
    // a weak sodium yard light from the neighbour's side: a pool of light where he stands
    const sg = this.anchors.get('Stalker_Garden');
    if (sg) {
      const y = new THREE.SpotLight(0xffb066, 0, 16, 0.42, 0.7, 2);
      y.position.copy(sg.pos).add(new THREE.Vector3(-2.5, 4.2, 3.5));
      y.target.position.copy(sg.pos);
      y.castShadow = true;
      y.shadow.mapSize.set(1024, 1024);
      y.shadow.bias = -0.0005;
      g.scene.add(y, y.target);
      this.yardLight = y;
    }
    const nb = m.nav?.bounds;
    const center = nb ? new THREE.Vector3((nb.min[0] + nb.max[0]) / 2, 0, (nb.min[2] + nb.max[2]) / 2) : this.anchors.get('Sofa_Seat')?.pos.clone().setY(0) ?? new THREE.Vector3();
    this.lighting = new Lighting(g, center);
    // glTF nodes with several primitives load as Groups → assign to every mesh below the node
    const setMat = (node: THREE.Object3D | undefined, mat: THREE.Material) =>
      node?.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.material = mat;
        ensurePlanarUV(mesh.geometry);
      });
    const display = this.nodes.get('Package_TimerScreen') ?? this.nodes.get('Timer_Display');
    this.timer = new PackageTimer(null, this.clock, !this.isGLB);
    if (this.isGLB) {
      // generated planar UVs on the GLB screen read upside-down from the driver's seat
      this.timer.texture.center.set(0.5, 0.5);
      this.timer.texture.rotation = Math.PI;
    }
    setMat(display, this.timer.material);
    setMat(this.nodes.get('Note'), new THREE.MeshStandardMaterial({ map: noteTexture(NOTE_LINES, NOTE_SIGNATURE, !this.isGLB), roughness: 0.95 }));
    const back = (m.interactives ?? []).find((i: any) => i.node === 'BackDoor');
    this.handleAxis = back?.handleRattle?.axis?.includes?.('Y') ? 'y' : 'z';
    this.timer.onZero = () => this.seq.emit('midnight');

    // ── effects
    g.scene.add(this.rain.sprite);
    const nb2 = m.nav?.bounds;
    const houseCol = (m.colliders ?? []).find((c: any) => c.name === 'house_floor');
    if (houseCol) {
      this.rain.indoorMin.value.set(houseCol.min[0], -1, houseCol.min[2]);
      this.rain.indoorMax.value.set(houseCol.max[0], 3.0, houseCol.max[2]);
    }
    void nb2;
    const spout = this.nodes.get('Tap_Spout') ?? this.nodes.get('Tap');
    if (spout) {
      const sp = this.point(spout.name) ?? new THREE.Vector3();
      const tapI = (m.interactives ?? []).find((i: any) => i.type === 'tap');
      if (tapI?.spoutPosition) sp.set(tapI.spoutPosition[0], tapI.spoutPosition[1] - 0.02, tapI.spoutPosition[2]);
      this.tapStream = new TapStream(sp, Math.max(0.12, sp.y - 0.88));
      g.scene.add(this.tapStream.mesh);
    }
    this.wet = new WetSurfaces(root);
    // dawn bounce fill inside the car (the cabin was nearly black)
    const cs = this.anchors.get('Car_DriverSeat');
    if (cs) this.carFill.position.copy(cs.pos).add(new THREE.Vector3(0.35, 0.3, 0.15)); // under the roof lining, above/behind the eyes
    this.carFill.castShadow = false;
    g.scene.add(this.carFill);

    // ── the man
    const sightMeshes = g.level.collisionMeshes.filter((c) => !/sliding|glass|window/i.test(c.name));
    let seed = Number(new URLSearchParams(location.search).get('seed'));
    if (!seed) {
      seed = Number(sessionStorage.getItem('ctdgaw.seed')) || Math.floor(Math.random() * 1e9);
      sessionStorage.setItem('ctdgaw.seed', String(seed));
    }
    const tvPos = this.point('TV_Screen');
    this.director = new Director(this.actors, this.buildSpots(), sightMeshes, {
      camera: g.camera,
      playerFeet: () => g.controller.position,
      setReflection: (on) => {
        if (on && this.tv.on) return false;
        this.tv.reflection = on;
        return true;
      },
      duck: (a) => g.audio.setAmbientDuck(a),
      log: (s) => this.seq?.debug && console.log('[director]', s),
    }, seed);
    this.director.reflectionProbe = tvPos;

    // remember initial transforms so a new loop can reset the world
    for (const name of ['Glass', 'Package_Box', 'Package_Lid', 'Package_Timer', 'Package_Tape', 'Note', 'BackDoor_Handle', 'Car_DriverDoor', 'FrontDoor']) {
      const n = this.nodes.get(name);
      if (n) this.initial.set(n, { parent: n.parent!, matrix: n.matrix.clone(), visible: n.visible });
    }

    const world: SeqWorld = {
      camera: g.camera,
      playerFeet: () => g.controller.position,
      node: (name) => this.nodes.get(name),
      point: (t) => this.point(t),
      occlusion: (o, d, far) => g.collision.raycast(o, d, far),
      runAction: (a, ctx) => this.runAction(a, ctx),
      setPrompt: (text, active) => {
        this.ui.setPrompt(text);
        this.ui.setReticle(active, !this.peepholeOn);
      },
      setObjective: (t) => this.ui.setObjective(t),
      blocked: () => this.ui.noteOpen || g.overlay.open,
    };
    this.seq = new Sequence(world, STORY);
    this.seq.debug = new URLSearchParams(location.search).has('debug');
    g.input.on('interact', () => this.seq.interact());
    for (let i = 1; i <= 5; i++) g.input.on(`key:Digit${i}`, () => this.pickVideo(i - 1));
    g.input.on('key:KeyT', () => {
      if (this.timer.active) this.clock.seconds = this.timer.deadline - 5;
    });
    g.updaters.push((dt) => this.update(dt));
    g.overlay.setInfo(`backend: ${g.backend} · level: ${g.level.source}`);
    (window as any).__house = this;
    status(`ready · ${g.backend.toUpperCase()}`);
  }

  /** start the story (after the click-to-enter gesture) */
  async start() {
    await this.game.start();
    const q = new URLSearchParams(location.search);
    const loop = Number(q.get('loop')) || 1;
    this.seq.ctx.loop = loop;
    const step = q.get('step');
    const day = Number(q.get('day')) || loop;
    this.game.audio.startRoomAmbience(this.point('Fridge') ?? undefined, this.anchors.get('Sofa_Seat')?.pos.clone().add(new THREE.Vector3(-1.5, 0.8, 2.5)));
    if (q.has('debug')) this.debugUI = new DebugOverlay(this);
    if (step && this.seq.has(step)) {
      await this.jump(day, step);
    } else {
      this.ui.fade(1, 0);
      void this.seq.goto('intro');
    }
  }

  /**
   * Anchors: authoritative positions/yaws from house.json (node rotations of
   * Blender empties are not reliable), greybox empties as fallback.
   * Yaw convention = FPSController (forward = (-sin, -cos)) for eye anchors;
   * for characters (feet) yaw = rotation.y with the model facing +Z.
   */
  private buildAnchors() {
    const m = this.game.level.manifest as any;
    const V = (a: number[]) => new THREE.Vector3(a[0], a[1], a[2]);
    const set = (name: string, pos: THREE.Vector3, yaw: number, eye: boolean) => this.anchors.set(name, { pos, yaw, eye });
    const sp = m.spawns ?? {};
    if (sp.sofa) set('Sofa_Seat', V(sp.sofa.position), sp.sofa.yaw ?? 0, true);
    if (sp.kitchen) set('Kitchen_Stand', V(sp.kitchen.position), sp.kitchen.yaw ?? 0, true);
    if (sp.front_door_morning) set('Spawn_Day', V(sp.front_door_morning.position), sp.front_door_morning.yaw ?? 0, true);
    if (sp.car_seat) {
      set('Car_DriverSeat', V(sp.car_seat.position), sp.car_seat.yaw ?? 0, true);
      // passenger seat cushion: ~0.75 m to the right of the driver's eyes, 0.5 m lower
      const yaw = sp.car_seat.yaw ?? 0;
      const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
      set('Car_PassengerSeat', V(sp.car_seat.position).addScaledVector(right, 0.75).add(new THREE.Vector3(0, -0.52, 0)), yaw, false);
    }
    const ch = m.characters ?? {};
    if (ch.garden) set('Stalker_Garden', V(ch.garden.position), ch.garden.yaw ?? 0, false);
    if (ch.porch) set('Visitor_Spot', V(ch.porch.position), ch.porch.yaw ?? Math.PI, false);
    const peep = (m.interactives ?? []).find((i: any) => i.type === 'peephole');
    if (peep?.viewPosition) set('Peephole_View', V(peep.viewPosition), peep.viewYaw ?? Math.PI, true);
    // greybox empties for anything not in the manifest
    const eyeNames = new Set(['Sofa_Seat', 'Car_DriverSeat', 'Peephole_View']);
    for (const name of ['Sofa_Seat', 'Spawn_Day', 'Car_DriverSeat', 'Car_PassengerSeat', 'Stalker_Garden', 'Visitor_Spot', 'Peephole_View', 'Stand_Living']) {
      if (this.anchors.has(name)) continue;
      const n = this.nodes.get(name);
      if (!n) continue;
      n.updateWorldMatrix(true, false);
      const yaw = new THREE.Euler().setFromQuaternion(n.getWorldQuaternion(new THREE.Quaternion()), 'YXZ').y;
      set(name, n.getWorldPosition(new THREE.Vector3()), yaw, eyeNames.has(name));
    }
    if (!this.anchors.has('Stand_Living')) {
      const s = this.anchors.get('Sofa_Seat');
      if (s) set('Stand_Living', this.findFreeSpot(s.pos.clone().setY(0)), s.yaw, false);
    }
  }

  /** nearest spot around `p` where the player capsule fits (searches rings) */
  private findFreeSpot(p: THREE.Vector3): THREE.Vector3 {
    const seg = new THREE.Line3();
    const r = 0.3;
    for (const dist of [0.9, 1.2, 1.5, 1.9, 2.4]) {
      for (let k = 0; k < 16; k++) {
        const a = (k / 16) * Math.PI * 2;
        const c = new THREE.Vector3(p.x + Math.sin(a) * dist, p.y + 0.02, p.z + Math.cos(a) * dist);
        seg.start.set(c.x, c.y + r, c.z);
        seg.end.set(c.x, c.y + 1.8 - r, c.z);
        this.game.collision.resolveCapsule(seg, r, 1);
        const moved = Math.hypot(seg.start.x - c.x, seg.start.z - c.z) + Math.abs(seg.start.y - r - c.y);
        if (moved < 0.03) return c;
      }
    }
    return p;
  }

  /**
   * Spawn pool for the Director. Positions come from house.json (characters,
   * colliders) where possible, with fallbacks derived from anchors.
   */
  private buildSpots(): Spot[] {
    const m = this.game.level.manifest as any;
    const V3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
    const spots: Spot[] = [];
    const add = (id: string, pos: THREE.Vector3 | undefined | null, tags: string[], proximity: number, minDay = 1, extra: Partial<Spot> = {}) => {
      if (pos) spots.push({ id, pos, tags, proximity, minDay, ...extra });
    };
    const garden = this.anchors.get('Stalker_Garden')?.pos;
    const sofa = this.anchors.get('Sofa_Seat')?.pos;
    const col = (name: string) => (m.colliders ?? []).find((c: any) => c.name === name);
    const glassCol = col('sliding_door');
    if (garden && sofa) {
      const glassZ = glassCol ? glassCol.min[2] - 0.32 : garden.z + (sofa.z - garden.z) * 0.7;
      const y = garden.y;
      const along = (z: number, dx = 0) => V3(sofa.x + dx, y, z);
      add('garden_far', garden.clone(), ['garden'], 0.15);
      add('garden_mid', along(garden.z + (glassZ - garden.z) * 0.45, 0.4), ['garden'], 0.45, 2);
      add('garden_side', along(garden.z + (glassZ - garden.z) * 0.35, 2.4), ['garden'], 0.35, 2);
      add('garden_near', along(glassZ - 1.6, -0.5), ['garden'], 0.7, 2);
      add('glass', along(glassZ, 0.15), ['garden'], 1.0, 4);
    }
    const ch = m.characters ?? {};
    const P = (a?: number[]) => (a ? V3(a[0], a[1], a[2]) : null);
    if (this.isGLB) {
      add('kitchen_window', V3(8.8, -0.15, -9.55), ['kitchen', 'ambient'], 0.6, 2);
      add('back_door', P(ch.back_door?.position), ['kitchen', 'ambient'], 0.7, 3);
      add('kitchen_inside', V3(10.65, 0, -7.75), ['inside'], 1.0, 5);
      add('hallway_end', V3(6.0, 0, -5.65), ['inside', 'ambient'], 0.9, 4);
      add('living_corner', V3(4.8, 0, -8.25), ['inside'], 1.0, 5); // beside the floor lamp: half his face lit
      add('behind_car', V3(9.8, -0.15, 6.75), ['morning', 'ambient'], 0.5, 2);
      add('street', V3(2.6, -0.17, 9.6), ['morning', 'ambient'], 0.25, 2);
      add('garden_west', V3(-0.4, -0.15, -6.0), ['ambient'], 0.6, 3);
    }
    add('porch', P(ch.porch?.position) ?? this.anchors.get('Visitor_Spot')?.pos.clone(), ['porch'], 1.0, 1);
    const tv = this.point('TV_Screen');
    if (tv) add('tv_reflection', tv, ['tv'], 1.0, 3, { reflection: true });
    return spots;
  }

  /** add helper empties the greybox defines but a GLB might not */
  private ensureNodes() {
    for (const name of ['Car_PassengerSeat']) {
      const a = this.anchors.get(name);
      if (a && !this.nodes.has(name)) {
        const o = new THREE.Object3D();
        o.name = name;
        o.position.copy(a.pos);
        o.rotation.y = a.yaw;
        this.game.level.root.add(o);
        this.nodes.set(name, o);
      }
    }
    const root = this.game.level.root;
    const addEmpty = (name: string, pos: THREE.Vector3, rotY = 0) => {
      if (this.nodes.has(name)) return;
      const o = new THREE.Object3D();
      o.name = name;
      o.position.copy(pos);
      o.rotation.y = rotY;
      root.add(o);
      o.updateMatrixWorld();
      this.nodes.set(name, o);
    };
    const glass = this.nodes.get('Glass');
    if (glass) addEmpty('Glass_Home', glass.getWorldPosition(new THREE.Vector3()));
    // kitchen table top (package on day 4)
    const m = this.game.level.manifest as any;
    const kt = (m.colliders ?? []).find((c: any) => c.name === 'kitchen_table');
    if (kt) addEmpty('Kitchen_Table_Top', new THREE.Vector3((kt.min[0] + kt.max[0]) / 2 + 0.15, kt.max[1], (kt.min[2] + kt.max[2]) / 2), 0.6);
    else {
      const t = this.nodes.get('KitchenTable');
      if (t) {
        const b = new THREE.Box3().setFromObject(t);
        addEmpty('Kitchen_Table_Top', new THREE.Vector3((b.min.x + b.max.x) / 2, b.max.y, (b.min.z + b.max.z) / 2), 0.6);
      }
    }
    // steering wheel interaction point (greybox has none)
    const seat = this.anchors.get('Car_DriverSeat');
    if (seat && !this.nodes.has('Car_SteeringWheel')) {
      const f = new THREE.Vector3(-Math.sin(seat.yaw), 0, -Math.cos(seat.yaw));
      addEmpty('Car_SteeringWheel', seat.pos.clone().addScaledVector(f, 0.45).add(new THREE.Vector3(0, -0.12, 0)));
    }
  }

  private point(t: Target): THREE.Vector3 | null {
    if (typeof t === 'function') return t();
    if (t === 'actor:man') {
      const a = this.director?.actor;
      return a && a.root.visible ? a.eyes(this.tmp) : null;
    }
    if (t.startsWith('actor:')) {
      const a = this.actors[t.slice(6) as 'casual' | 'suit'];
      return a && a.root.visible ? a.eyes(this.tmp) : null;
    }
    if (t === 'Stalker_Garden') {
      const a = this.anchors.get(t);
      if (a) return a.pos.clone().add(new THREE.Vector3(0, 1.75, 0));
    }
    const n = this.nodes.get(t);
    if (!n) return null;
    // meshes authored in world space have their origin at 0 → use bbox centre
    const box = new THREE.Box3().setFromObject(n);
    return box.isEmpty() ? n.getWorldPosition(new THREE.Vector3()) : box.getCenter(new THREE.Vector3());
  }

  private pickVideo(i: number) {
    if (!this.tv.on || !this.tvMenu) return;
    if (i >= this.tv.channels) {
      // the remote half works
      this.game.audio.click();
      this.ui.say('…the button does nothing.', 2);
      return;
    }
    this.tv.setChannel(i);
    this.ui.showChoices(this.tv.titles, (k) => this.pickVideo(k), i);
    this.seq.emit('tvPicked');
  }

  private tvMenu = false;
  private tvWasOn = true;
  private tvMenuWas = false;

  private seatAt(name: string, yawRange: number, pitchRange: number, pitch = 0) {
    const a = this.anchors.get(name);
    if (!a) return console.warn('[house] missing anchor', name);
    const pos = a.eye ? a.pos.clone() : a.pos.clone().add(new THREE.Vector3(0, 1.15, 0));
    // sofa: when you turn round you kneel up and look over the backrest (no backrest band over the window)
    const back = new THREE.Vector3(Math.sin(a.yaw), 0, Math.cos(a.yaw));
    const turnLift = name === 'Sofa_Seat' ? back.multiplyScalar(0.32).add(new THREE.Vector3(0, 0.3, 0)) : undefined;
    this.game.controller.setAnchor({ position: pos, yaw: a.yaw, pitch, yawRange, pitchRange, turnLift });
  }

  private walkAt(name: string) {
    const c = this.game.controller;
    c.setAnchor(null);
    const a = this.anchors.get(name) ?? (name === 'Kitchen_Stand' ? this.anchors.get('Stand_Living') : undefined);
    if (!a) return console.warn('[house] missing anchor', name);
    const p = a.pos.clone();
    if (a.eye) p.y -= 1.62;
    c.teleport(p, a.yaw);
  }

  private setPeephole(on: boolean) {
    const g = this.game;
    this.peepholeOn = on;
    if (on) {
      this.savedFov = g.camera.fov;
      g.camera.fov = 140;
      g.camera.updateProjectionMatrix();
      g.post.uniforms.fisheye.value = 1;
      this.seatAt('Peephole_View', 0.3, 0.25);
      this.ui.setReticle(false, false);
    } else {
      g.camera.fov = this.savedFov;
      g.camera.updateProjectionMatrix();
      g.post.uniforms.fisheye.value = 0;
      // step back from the door, facing it
      const v = this.anchors.get('Peephole_View');
      const p = v ? v.pos : new THREE.Vector3(0, 1.6, 4);
      const yaw = v ? v.yaw : Math.PI;
      // step back inside, facing the door: opposite of the view direction
      const fwd = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
      const c = g.controller;
      c.setAnchor(null);
      c.teleport(new THREE.Vector3(p.x, 0, p.z).addScaledVector(fwd, -0.85), yaw);
      this.ui.setReticle(false, true);
    }
  }

  private hold(name: string | null) {
    const cam = this.game.camera;
    if (this.held) {
      this.held.removeFromParent();
      this.game.scene.attach(this.held);
      this.held = null;
    }
    if (!name) return;
    const n = this.nodes.get(name);
    if (!n) return;
    cam.add(n);
    const big = name === 'Package_Box';
    n.position.set(big ? 0.05 : 0.2, big ? -0.42 : -0.22, big ? -0.5 : -0.42);
    n.rotation.set(big ? 0.35 : 0, big ? 0.15 : 0, 0);
    n.visible = true;
    n.traverse((o) => (o.castShadow = false));
    this.held = n;
  }

  private place(name: string, at: string) {
    const n = this.nodes.get(name);
    const target = this.nodes.get(at);
    if (!n || !target) return;
    if (this.held === n) this.held = null;
    target.updateWorldMatrix(true, false);
    n.removeFromParent();
    this.game.scene.add(n);
    target.getWorldPosition(n.position);
    n.quaternion.copy(target.getWorldQuaternion(new THREE.Quaternion()));
    if (name === 'Package_Box') n.rotation.y += 0.3;
    n.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.castShadow = true;
    });
  }

  private tween(node: THREE.Object3D, prop: 'x' | 'y' | 'z', to: number, dur: number): Promise<void> {
    return new Promise((done) => {
      this.tweens = this.tweens.filter((t) => !(t.node === node && t.prop === prop));
      this.tweens.push({ node, prop, from: node.rotation[prop], to, t: 0, dur: Math.max(dur, 1e-3), done });
    });
  }

  /** put the world back to the loop's starting state */
  private resetWorld() {
    this.hold(null);
    for (const [n, s] of this.initial) {
      n.removeFromParent();
      s.parent.add(n);
      n.matrix.copy(s.matrix);
      n.matrix.decompose(n.position, n.quaternion, n.scale);
      n.visible = s.visible;
    }
    const pkg = this.nodes.get('Package_Box');
    if (pkg) pkg.visible = false;
    const note = this.nodes.get('Note');
    if (note) note.visible = true;
    this.actors.casual.show(false);
    this.actors.suit.show(false);
    this.timer.stop();
    this.ui.setTimer(null);
    this.game.doors?.setOpen('FrontDoor', false, 10);
    this.game.doors?.setOpen('BackDoor', false, 10);
    if (this.peepholeOn) this.setPeephole(false);
    this.director?.reset();
    this.morningReset();
    this.rain.set(false);
    this.wet?.set(false);
    this.game.audio.setRain(0);
    this.game.audio.stopEngine();
    this.tapStream?.set(false);
    this.doorbellLoop = 0;
    this.carFill.intensity = 0;
    this.game.lamps.master = 1;
    this.game.lamps.overrides.clear();
    this.tv.reflection = false;
    this.seq.ctx.vars = {};
    const keys = this.nodes.get('Car_Keys');
    if (keys) keys.visible = true;
  }

  /** glass back on the counter, shards swept up */
  private morningReset() {
    this.shards?.removeFromParent();
    this.shards = null;
    const glass = this.nodes.get('Glass');
    const s = glass && this.initial.get(glass);
    if (glass && s) {
      glass.removeFromParent();
      s.parent.add(glass);
      glass.matrix.copy(s.matrix);
      glass.matrix.decompose(glass.position, glass.quaternion, glass.scale);
      glass.visible = true;
    }
  }

  /** apply today's variant (days.ts) to systems */
  private applyDay() {
    const v = this.V;
    this.tv.channels = v.videos;
    this.director.setDay(v.day);
    this.lighting.dayExposure = v.exposure;
    this.lighting.dayLamp = v.lampScale;
    this.debugUI?.refresh();
  }

  async runAction(a: Action, ctx: SeqContext): Promise<void> {
    const g = this.game;
    const at = (name?: unknown) => (typeof name === 'string' ? this.point(name) ?? undefined : undefined);
    switch (a.do) {
      case 'reset':
        this.resetWorld();
        return;
      case 'day':
        this.applyDay();
        return;
      case 'morningReset':
        this.morningReset();
        return;
      case 'director': {
        const d = this.director;
        if (a.ambient !== undefined) d.ambient = !!a.ambient;
        if (a.release) d.release();
        if (a.vanish) {
          d.requestHide();
          if (a.now) d.forceApply();
        }
        if (a.beat) {
          d.beat(String(a.beat), { outfit: a.outfit as 'casual' | 'suit' | undefined, must: !!a.must });
          if (a.now) d.forceApply();
        }
        this.debugUI?.refresh();
        return;
      }
      case 'gesture': {
        const man = this.director.actor;
        if (a.kind === 'wave') man.wave(Number(a.seconds ?? 3));
        else if (a.kind === 'nod') man.nod(Number(a.seconds ?? 1.6));
        else if (a.kind === 'smile') man.setSmile(Number(a.amount ?? 1), !!a.teeth);
        return;
      }
      case 'powerCut':
        g.lamps.master = 0;
        this.tvWasOn = this.tv.on;
        this.tv.on = false;
        this.tvMenuWas = this.tvMenu;
        this.tvMenu = false;
        this.ui.hideChoices();
        g.audio.powerDown();
        return;
      case 'powerRestore': {
        // stutter back on
        for (const [t, v] of [[0, 0.6], [90, 0], [200, 1], [320, 0.2], [450, 1]] as const) setTimeout(() => (g.lamps.master = v), t);
        setTimeout(() => {
          this.tv.on = this.tvWasOn;
          this.tvMenu = this.tvMenuWas;
          if (this.tvMenu) this.ui.showChoices(this.tv.titles, (k) => this.pickVideo(k), this.tv.channel);
        }, 500);
        g.audio.powerUp();
        return;
      }
      case 'tvSelfOn':
        this.tv.on = true;
        this.tv.setChannel(-1);
        g.audio.tvOn(this.point('TV_Screen') ?? undefined);
        return;
      case 'lampFlicker':
        this.flickers.push({ id: String(a.id), until: g.elapsed + Number(a.seconds ?? 1), vanish: !!a.vanish, done: false });
        await this.waitGame(Number(a.seconds ?? 1) + 0.1);
        return;
      case 'tapStream':
        this.tapStream?.set(!!a.on, !!a.brown);
        return;
      case 'shatter': {
        const glass = this.nodes.get('Glass');
        const feet = g.controller.position.clone();
        const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(g.camera.quaternion).setY(0).normalize();
        const c = feet.addScaledVector(fwd, 0.6);
        c.y = Math.max(0, c.y);
        this.hold(null);
        if (glass) glass.visible = false;
        this.shards = makeShards(c, this.seq.ctx.loop * 13 + 1);
        g.scene.add(this.shards);
        g.audio.shatter(c);
        return;
      }
      case 'rain':
        this.rain.set(!!a.on);
        this.wet?.set(!!a.on);
        if (!a.on) g.audio.setRain(0);
        return;
      case 'placePackage': {
        const pkg = this.nodes.get('Package_Box');
        if (!pkg) return;
        pkg.visible = true;
        this.place('Package_Box', a.at === 'kitchen' ? 'Kitchen_Table_Top' : 'Package_Spot');
        return;
      }
      case 'hideKeys': {
        const keys = this.nodes.get('Car_Keys');
        if (keys) keys.visible = false;
        return;
      }
      case 'doorbellLoop':
        this.doorbellLoop = a.on ? 1 : 0;
        return;
      case 'carFill':
        this.carFill.intensity = a.on ? 1.1 : 0;
        return;
      case 'crank': {
        const tries = Number(ctx.vars.tries ?? 0) + 1;
        ctx.vars.tries = tries;
        const catches = tries >= this.V.carStartTries;
        ctx.vars.engine = catches;
        g.audio.crank(catches, this.point('Car_SteeringWheel') ?? undefined);
        return;
      }
      case 'say':
        this.ui.say(String(a.text), Number(a.seconds ?? 4));
        return;
      case 'objective':
        this.ui.setObjective((a.text as string) ?? null);
        return;
      case 'wait':
        await this.waitGame(Number(a.seconds));
        return;
      case 'lighting':
        this.lighting.apply(a.preset as LightingPreset);
        if (this.yardLight) this.yardLight.intensity = a.preset === 'night' ? 160 : 0;
        return;
      case 'clock':
        this.clock.set(Number(a.h), Number(a.m));
        this.clock.running = a.running !== false;
        this.clock.scale = this.timeScaleOverride || Number(a.scale ?? 1);
        return;
      case 'seat':
        this.seatAt(String(a.node), Number(a.yawRange ?? 1.5), Number(a.pitchRange ?? 0.6), Number(a.pitch ?? 0));
        return;
      case 'walk':
        this.walkAt(String(a.at));
        return;
      case 'peephole':
        this.setPeephole(!!a.on);
        return;
      case 'fade':
        await Promise.all([this.ui.fade(a.to as 0 | 1, Number(a.seconds ?? 1.5))]);
        return;
      case 'title':
        await this.ui.titleCard(a.lines as string[], Number(a.seconds ?? 3));
        return;
      case 'tv':
        if (a.on !== undefined) this.tv.on = !!a.on;
        if (a.channel !== undefined) this.tv.setChannel(Number(a.channel));
        if (a.glitch !== undefined) this.tv.glitch = Number(a.glitch);
        if (a.text !== undefined) this.tv.overlayText = String(a.text);
        if (a.menu !== undefined) {
          this.tvMenu = !!a.menu;
          if (this.tvMenu) this.ui.showChoices(this.tv.titles, (k) => this.pickVideo(k), this.tv.channel);
          else this.ui.hideChoices();
        }
        return;
      case 'actor': {
        const actor = this.actors[a.who as 'casual' | 'suit'];
        if (!actor) return;
        if (a.at) {
          const an = this.anchors.get(String(a.at));
          const n = this.nodes.get(String(a.at));
          if (an) {
            actor.root.position.copy(an.pos);
            actor.root.rotation.set(0, an.yaw, 0);
          } else if (n) actor.placeAt(n);
          const approach = Number(a.approach ?? 0);
          if (approach) actor.root.translateZ(approach);
        }
        actor.lookTarget = a.look ? g.camera.position : null;
        actor.show(!!a.show);
        return;
      }
      case 'walkActor': {
        const actor = this.actors[a.who as 'casual' | 'suit'];
        const to = Array.isArray(a.to) ? new THREE.Vector3(...(a.to as [number, number, number])) : this.point(String(a.to));
        if (!actor || !to) return;
        actor.lookTarget = null;
        const p = actor.walkTo(to, Number(a.speed ?? 0.9));
        if (a.wait) await p;
        return;
      }
      case 'sound': {
        const au = g.audio;
        const pos = at(a.at);
        switch (a.name) {
          case 'doorbell': au.doorbell(pos); break;
          case 'rattle': au.rattle(pos, Number(a.seconds ?? 3), Number(a.violence ?? 1)); break;
          case 'knock': au.knock(pos, Number(a.count ?? 3)); break;
          case 'water': au.water(pos, Number(a.seconds ?? 3)); break;
          case 'sting': au.sting(Number(a.strength ?? 1)); break;
          case 'beep': au.beep(); break;
          case 'thud': au.thud(Number(a.level ?? 0.5), Number(a.freq ?? 120), pos); break;
          case 'rustle': au.rustle(Number(a.seconds ?? 0.6)); break;
          case 'click': au.click(); break;
        }
        return;
      }
      case 'jiggle': {
        const n = this.nodes.get(String(a.target));
        if (n) this.jiggles.push({ node: n, base: n.rotation[this.handleAxis], until: g.elapsed + Number(a.seconds ?? 3), amount: Number(a.amount ?? 0.5) });
        return;
      }
      case 'animate': {
        const n = this.nodes.get(String(a.target));
        if (!n) return;
        const d = Number(a.duration ?? 1);
        const ps: Promise<void>[] = [];
        if (a.rotX !== undefined) ps.push(this.tween(n, 'x', Number(a.rotX), d));
        if (a.rotY !== undefined) ps.push(this.tween(n, 'y', Number(a.rotY), d));
        if (a.rotZ !== undefined) ps.push(this.tween(n, 'z', Number(a.rotZ), d));
        if (a.wait !== false) await Promise.all(ps);
        return;
      }
      case 'openLid': {
        // swing the lid up around its hinge (local X): the sign depends on which side of the hinge the lid lies
        const lid = this.nodes.get('Package_Lid');
        if (!lid) return;
        const box = new THREE.Box3();
        lid.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh && o.parent === lid) {
            m.geometry.computeBoundingBox();
            box.union(m.geometry.boundingBox!.clone().applyMatrix4(m.matrix));
          } else if (m.isMesh && o === lid) {
            m.geometry.computeBoundingBox();
            box.union(m.geometry.boundingBox!);
          }
        });
        const cz = box.isEmpty() ? 1 : (box.min.z + box.max.z) / 2;
        // The current house.glb Package_Box mesh is a closed solid, so the device inside would be
        // hidden: lift it until its screen sits just above the rim. (No-op for a hollow box.)
        const pkgBox = this.nodes.get('Package_Box');
        const device = this.nodes.get('Package_Timer');
        if (this.isGLB && pkgBox && device) {
          // box shell geometry = the node's own mesh or its unnamed primitive children (not lid/tape/timer)
          let rim = 0;
          const shells = (pkgBox as THREE.Mesh).isMesh ? [pkgBox as THREE.Mesh] : pkgBox.children.filter((c) => (c as THREE.Mesh).isMesh && !/Lid|Tape|Timer|Note/.test(c.name)) as THREE.Mesh[];
          // world-space bounds (geometry may be quantized / scaled by meshopt), back to box-local
          pkgBox.updateWorldMatrix(true, true);
          for (const s of shells) {
            const wb = new THREE.Box3().setFromObject(s);
            const top = pkgBox.worldToLocal(new THREE.Vector3((wb.min.x + wb.max.x) / 2, wb.max.y, (wb.min.z + wb.max.z) / 2));
            rim = Math.max(rim, top.y);
          }
          // closed solid box: present the device on top of it (the lid flips open behind it)
          device.position.y = Math.max(device.position.y, rim + 0.003);
          const tape = this.nodes.get('Package_Tape');
          if (tape) tape.visible = false;
        }
        await this.tween(lid, 'x', (cz < 0 ? 1 : -1) * 1.95, Number(a.duration ?? 1));
        return;
      }
      case 'door':
        g.doors?.setOpen(String(a.name), a.open as number | boolean, Number(a.speed ?? 0.9));
        if (a.name === 'FrontDoor') ctx.vars.frontOpen = !!a.open;
        return;
      case 'hold':
        this.hold((a.item as string) ?? null);
        return;
      case 'place':
        this.place(String(a.item), String(a.at));
        return;
      case 'show': {
        const n = this.nodes.get(String(a.target));
        if (n) n.visible = a.visible !== false;
        return;
      }
      case 'note':
        g.input.enabled = false;
        await this.ui.showNote(NOTE_LINES, NOTE_SIGNATURE);
        g.input.enabled = true;
        return;
      case 'timer':
        if (a.start) {
          this.timer.start();
          this.timer.deadline -= Number(a.lessHours ?? 0) * 3600;
        } else {
          this.timer.stop();
          this.ui.setTimer(null);
        }
        return;
      case 'stress':
        g.post.uniforms.stress.value = Number(a.value ?? 0.5);
        this.stressDecay = Number(a.value ?? 0.5) / Math.max(0.1, Number(a.seconds ?? 4));
        return;
      case 'emit':
        this.seq.emit(String(a.name));
        return;
      case 'loop':
        ctx.loop++;
        return;
      case 'call':
        await (a.fn as (h: HouseGame, ctx: SeqContext) => unknown)(this, ctx);
        return;
      default:
        console.warn('[story] unknown action', a);
    }
  }

  /**
   * Debug / test: jump to any day + beat with the world set up for it.
   * Used by ?day=&step= and the ?debug overlay.
   */
  async jump(day: number, step: string) {
    if (!this.seq.has(step)) return;
    const r = (a: Action) => this.runAction(a, this.seq.ctx);
    this.seq.ctx.loop = day;
    this.resetWorld();
    this.applyDay();
    this.ui.fade(0, 0.2);
    if (NIGHT_STEPS.includes(step)) {
      await r({ do: 'lighting', preset: 'night' });
      await r({ do: 'clock', h: 22, m: 55, running: true, scale: 1 });
      if (['intro', 'tv', 'feelWatched', 'nothing', 'stalkerSeen', 'stalkerGone'].includes(step)) {
        await r({ do: 'seat', node: 'Sofa_Seat', yawRange: 3.14, pitchRange: 0.7 });
        await r({ do: 'tv', on: true, menu: ['intro', 'tv'].includes(step), channel: Math.min(2, this.tv.channels - 1) });
      } else if (['doorbell', 'peephole', 'visitorLeaves', 'backDoor', 'silence'].includes(step)) {
        this.walkAt('Spawn_Day');
        await r({ do: 'tv', on: true, channel: 1 });
      } else if (['gotGlass', 'water'].includes(step)) {
        this.walkAt('Kitchen_Stand');
        await r({ do: 'tv', on: true, channel: 1 });
        if (step === 'water') await r({ do: 'hold', item: 'Glass' });
      } else {
        await r({ do: 'walk', at: 'Stand_Living' });
        await r({ do: 'tv', on: true, channel: 1 });
      }
      if (step === 'stalkerSeen') {
        this.director.beat('garden', { outfit: 'casual', must: true });
        this.director.forceApply();
      }
    } else {
      const v = this.V;
      await r({ do: 'lighting', preset: 'dawn' });
      await r({ do: 'clock', h: 7, m: 12, running: true, scale: 60 });
      await r({ do: 'tv', on: false });
      await r({ do: 'rain', on: v.rainMorning });
      await r({ do: 'placePackage', at: v.packageAt });
      await r({ do: 'walk', at: 'Spawn_Day' });
      if (!['morning', 'frontLocked', 'backOut'].includes(step) && !v.frontDoorLocked) await r({ do: 'door', name: 'FrontDoor', open: true, speed: 20 });
      if (['inCar', 'crank', 'crankFail', 'engineOn', 'openBox', 'timerRunning'].includes(step)) {
        await r({ do: 'show', target: 'Note', visible: false });
        await r({ do: 'place', item: 'Package_Box', at: 'Car_PassengerSeat' });
        await r({ do: 'carFill', on: true });
        if (step !== 'inCar') await r({ do: 'seat', node: 'Car_DriverSeat', yawRange: 1.5, pitchRange: 0.8 });
      }
      if (step === 'carry') await r({ do: 'hold', item: 'Package_Box' });
    }
    const force = new URLSearchParams(location.search).get('force');
    if (force) this.director.forceNext = force === 'skip' ? { skip: true } : { spot: force };
    void this.seq.goto(step);
  }

  private update(dt: number) {
    const g = this.game;
    this.clock.update(dt);
    this.tv.update(dt);
    this.actors.casual.update(dt);
    this.actors.suit.update(dt);
    this.director.update(dt);
    for (const w of this.waiters) if (g.elapsed >= w.until) w.resolve();
    this.waiters = this.waiters.filter((w) => g.elapsed < w.until);
    this.seq.update(dt);
    // rain
    if (this.rain.sprite.visible) {
      this.rain.update(g.camera);
      g.audio.setRain(this.rain.isIndoors(g.camera.position) ? 0.3 : 1);
    }
    this.tapStream?.update(g.elapsed);
    // the yard light rims him from behind (face in shadow, silhouette readable) wherever he stands outside
    const man = this.director.actor;
    if (this.yardLight && man.root.visible && this.lighting.current === 'night' && !this.rain.isIndoors(man.root.position)) {
      const p = man.root.position;
      const fromHouse = new THREE.Vector3(Math.sin(man.root.rotation.y), 0, Math.cos(man.root.rotation.y));
      this.yardLight.position.copy(p).addScaledVector(fromHouse, -3.2).add(new THREE.Vector3(-1.2, 3.8, 0));
      this.yardLight.target.position.copy(p).add(new THREE.Vector3(0, 1.2, 0));
      this.yardLight.target.updateMatrixWorld();
    }
    // non-stop doorbell
    if (this.doorbellLoop > 0) {
      this.doorbellLoop -= dt;
      if (this.doorbellLoop <= 0) {
        g.audio.doorbell(this.point('FrontDoor') ?? undefined);
        this.doorbellLoop = 1.15 + Math.random() * 0.5;
      }
    }
    // scripted lamp flickers (he disappears in the dark moment)
    for (const f of this.flickers) {
      const left = f.until - g.elapsed;
      g.lamps.overrides.set(f.id, left > 0 ? (Math.random() < 0.7 ? 0 : 0.4) : 1);
      if (f.vanish && !f.done && left < 0.45) {
        f.done = true;
        this.director.requestHide();
        this.director.forceApply();
      }
    }
    this.flickers = this.flickers.filter((f) => f.until > g.elapsed - 0.1);
    this.debugUI?.tick();
    this.timer.update();
    if (this.timer.active) {
      const rem = this.timer.remaining();
      this.ui.setTimer(PackageTimerFmt(rem), rem < 3600);
    }
    // tweens
    for (const t of this.tweens) {
      t.t += dt;
      const k = Math.min(1, t.t / t.dur);
      const e = k * k * (3 - 2 * k);
      t.node.rotation[t.prop] = t.from + (t.to - t.from) * e;
      if (k >= 1) t.done();
    }
    this.tweens = this.tweens.filter((t) => t.t < t.dur);
    // handle rattle
    for (const j of this.jiggles) {
      const ax = this.handleAxis;
      if (g.elapsed < j.until) j.node.rotation[ax] = j.base - Math.abs(Math.sin(g.elapsed * 23) * Math.sin(g.elapsed * 7.3)) * j.amount;
      else j.node.rotation[ax] = j.base;
    }
    this.jiggles = this.jiggles.filter((j) => g.elapsed < j.until + 0.1);
    // stress decay
    const s = g.post.uniforms.stress;
    if (s.value > 0) s.value = Math.max(0, s.value - this.stressDecay * dt);
  }
}

function PackageTimerFmt(rem: number) {
  return GameClock.fmt(rem);
}

/** canvas surfaces need UVs: if a mesh has none, project its two largest bbox axes to 0..1 */
function ensurePlanarUV(geo: THREE.BufferGeometry) {
  if (geo.getAttribute('uv')) return;
  const pos = geo.getAttribute('position');
  geo.computeBoundingBox();
  const b = geo.boundingBox!;
  const size = b.getSize(new THREE.Vector3());
  const axes = (['x', 'y', 'z'] as const).slice().sort((p, q) => size[q] - size[p]);
  // wider axis → u, other → v
  const [ua, va] = axes;
  const uv = new Float32Array(pos.count * 2);
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    uv[i * 2] = (v[ua] - b.min[ua]) / (size[ua] || 1);
    uv[i * 2 + 1] = 1 - (v[va] - b.min[va]) / (size[va] || 1);
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}
