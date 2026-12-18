import * as THREE from 'three/webgpu';
import { mulberry32 } from '../../engine/ProceduralTextures';
import { CollisionWorld } from '../../engine/Collision';
import type { Actor } from './Actors';

/**
 * Stalker director – decides where the man is, so that he is "creepy and
 * unpredictable" (docs/ESCALATION.md):
 *  - he only changes state while NOT visible (frustum + occlusion raycast +
 *    a short look-away timer); while visible only his head moves,
 *  - a pool of spawn points per beat, chosen with a seeded RNG per playthrough
 *    and a per-day intensity curve (appearances, proximity, wrongness),
 *  - never the same placement twice in a row, sometimes he skips the expected
 *    beat or shows up somewhere else instead.
 */

export type Outfit = 'casual' | 'suit';

export interface Spot {
  id: string;
  pos: THREE.Vector3;
  /** beats this spot can serve: garden, kitchen, inside, porch, morning, ambient, tv */
  tags: string[];
  /** 0 = far away … 1 = right against you / the glass */
  proximity: number;
  minDay: number;
  /** face this point instead of the player when placed */
  faceTo?: THREE.Vector3;
  /** special: no body, only a reflection in the black TV */
  reflection?: boolean;
}

interface Intensity {
  /** chance he does not appear at the expected beat */
  skip: number;
  /** if skipped: chance he appears somewhere else instead */
  elsewhere: number;
  /** preferred proximity 0..1 */
  proximity: number;
  /** ambient (unscripted) appearances per minute while walking around */
  ambientPerMin: number;
  /** head wrongness 0..1 */
  wrongness: number;
}

const CURVE: Intensity[] = [
  { skip: 0, elsewhere: 0, proximity: 0.15, ambientPerMin: 0, wrongness: 0 },
  { skip: 0.1, elsewhere: 0.5, proximity: 0.45, ambientPerMin: 0, wrongness: 0 },
  { skip: 0.2, elsewhere: 0.7, proximity: 0.65, ambientPerMin: 0.8, wrongness: 0.35 },
  { skip: 0.1, elsewhere: 0.8, proximity: 1.0, ambientPerMin: 1.4, wrongness: 0.6 },
  { skip: 0.25, elsewhere: 0.9, proximity: 1.0, ambientPerMin: 2.2, wrongness: 0.85 },
  { skip: 0.3, elsewhere: 1.0, proximity: 1.0, ambientPerMin: 3.5, wrongness: 1.0 },
];

/** Where to put alternatives when he skips the expected beat */
const ELSEWHERE: Record<string, string[]> = {
  garden: ['tv', 'kitchen'],
  kitchen: ['inside', 'garden'],
  inside: ['kitchen'],
  morning: ['porch', 'morning'],
  porch: ['morning'],
};

type Pending = { kind: 'place'; spot: Spot } | { kind: 'hide' } | null;

export interface DirectorHooks {
  camera: THREE.PerspectiveCamera;
  playerFeet(): THREE.Vector3;
  /** TV reflection on/off (only possible when the TV is off) */
  setReflection(on: boolean): boolean;
  /** ambient duck 0..1 */
  duck(amount: number): void;
  log?(msg: string): void;
}

export class Director {
  readonly seed: number;
  private rnd: () => number;
  day = 1;
  outfit: Outfit = 'casual';
  current: Spot | null = null;
  private last: Spot | null = null;
  private pending: Pending = null;
  visible = false;
  private hiddenFor = 0;
  private visibleFor = 0;
  private seenThisPlacement = false;
  private placedFor = 0;
  /** unscripted appearances allowed (story turns this on in free-walk steps) */
  ambient = false;
  private ambientClock = 0;
  private ambientActive = false;
  /** debug: force next beat decision */
  forceNext: { skip?: boolean; spot?: string } | null = null;
  readonly history: string[] = [];
  private frustum = new THREE.Frustum();
  private m = new THREE.Matrix4();
  readonly sight = new CollisionWorld();
  private reflection = false;

  constructor(
    private actors: Record<Outfit, Actor>,
    readonly spots: Spot[],
    sightMeshes: THREE.Mesh[],
    private hooks: DirectorHooks,
    seed?: number,
  ) {
    this.seed = seed ?? Math.floor(Math.random() * 1e9);
    this.rnd = mulberry32(this.seed);
    this.sight.build(sightMeshes);
  }

  get actor(): Actor {
    return this.actors[this.outfit];
  }

  private get I(): Intensity {
    return CURVE[Math.min(CURVE.length, Math.max(1, this.day)) - 1];
  }

  private log(s: string) {
    this.history.push(s);
    if (this.history.length > 40) this.history.shift();
    this.hooks.log?.(s);
  }

  setDay(day: number) {
    this.day = day;
    for (const a of Object.values(this.actors)) a.wrongness = this.I.wrongness;
  }

  setOutfit(o: Outfit) {
    if (o === this.outfit) return;
    // outfit changes are a placement change → only when unseen
    this.actors[this.outfit].show(false);
    this.outfit = o;
    this.current = null;
  }

  /** hard reset for a new loop */
  reset() {
    for (const a of Object.values(this.actors)) a.show(false);
    this.current = null;
    this.pending = null;
    this.ambientActive = false;
    this.setReflectionState(false);
  }

  private pick(tags: string[], exclude: Spot | null): Spot | null {
    const target = this.I.proximity;
    const feet = this.hooks.playerFeet();
    const cands = this.spots.filter((s) => s.tags.some((t) => tags.includes(t)) && s.minDay <= this.day && s !== exclude);
    if (!cands.length) return null;
    // weight by closeness to the day's preferred proximity; ambient spots must be 3..14 m away and out of view
    const weights = cands.map((s) => {
      let w = Math.exp(-((s.proximity - target) ** 2) / 0.06) + 0.03;
      if (tags.includes('ambient')) {
        const d = s.pos.distanceTo(feet);
        if (d < 3 || d > 14 || this.inView(s.pos.clone().add(new THREE.Vector3(0, 1.4, 0)), 8)) w = 0;
      }
      return w;
    });
    const total = weights.reduce((a, b) => a + b, 0);
    if (total <= 0) return null;
    let r = this.rnd() * total;
    for (let i = 0; i < cands.length; i++) {
      r -= weights[i];
      if (r <= 0) return cands[i];
    }
    return cands[cands.length - 1];
  }

  /**
   * A story beat wants him. Returns the decision (spot id, 'skip' or 'reflection').
   * `must`: always appear (e.g. the peephole).
   */
  beat(name: string, opts: { outfit?: Outfit; must?: boolean } = {}): string {
    if (opts.outfit) this.setOutfit(opts.outfit);
    const f = this.forceNext;
    this.forceNext = null;
    let tags = [name];
    const skip = f?.skip ?? (!opts.must && this.rnd() < this.I.skip);
    if (skip) {
      if (this.rnd() < this.I.elsewhere && ELSEWHERE[name]) {
        tags = ELSEWHERE[name];
      } else {
        this.log(`day ${this.day} · ${name}: skipped`);
        this.requestHide();
        return 'skip';
      }
    }
    let spot = f?.spot ? this.spots.find((s) => s.id === f.spot) ?? null : this.pick(tags, this.last);
    if (!spot) spot = this.pick([name], this.last) ?? this.pick([name], null);
    if (!spot) {
      this.log(`day ${this.day} · ${name}: no spot`);
      return 'skip';
    }
    this.log(`day ${this.day} · ${name}${skip ? ' (elsewhere)' : ''} → ${spot.id}`);
    this.request(spot);
    return spot.reflection ? 'reflection' : spot.id;
  }

  /** place him at a spot as soon as he is not visible */
  request(spot: Spot) {
    this.pending = { kind: 'place', spot };
    this.tryApply(true);
  }

  requestHide() {
    this.pending = { kind: 'hide' };
    this.tryApply(true);
  }

  /** immediate change (use only when the screen is black / the player blinks) */
  forceApply() {
    this.tryApply(true, true);
  }

  private setReflectionState(on: boolean) {
    if (this.reflection === on) return;
    this.reflection = this.hooks.setReflection(on) && on;
  }

  private tryApply(justRequested = false, force = false) {
    const p = this.pending;
    if (!p) return;
    const unseen = !this.visible && (this.hiddenFor > 0.25 || justRequested);
    if (!unseen && !force) return;
    if (p.kind === 'hide') {
      this.actor.show(false);
      this.setReflectionState(false);
      this.current = null;
    } else {
      const s = p.spot;
      // the target spot itself must not be in view either (he must never pop in)
      if (!force && !s.reflection && this.inView(s.pos.clone().add(new THREE.Vector3(0, 1.4, 0)), 0)) return;
      if (s.reflection) {
        this.actor.show(false);
        this.setReflectionState(true);
      } else {
        this.setReflectionState(false);
        const a = this.actor;
        a.place(s.pos, s.faceTo ?? this.hooks.playerFeet());
        a.lookTarget = this.hooks.camera.position;
        a.wrongness = this.I.wrongness;
        a.show(true);
      }
      this.current = s;
      this.last = s;
      this.seenThisPlacement = false;
      this.placedFor = 0;
    }
    this.pending = null;
  }

  /** frustum + occlusion test for a world point (margin in degrees widens the test) */
  inView(p: THREE.Vector3, marginDeg = 0): boolean {
    const cam = this.hooks.camera;
    cam.updateMatrixWorld();
    if (marginDeg > 0) {
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
      const to = p.clone().sub(cam.position).normalize();
      const halfH = THREE.MathUtils.degToRad(cam.fov / 2);
      const halfW = Math.atan(Math.tan(halfH) * cam.aspect);
      if (fwd.angleTo(to) > halfW + THREE.MathUtils.degToRad(marginDeg)) return false;
    } else {
      this.m.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      this.frustum.setFromProjectionMatrix(this.m);
      if (!this.frustum.containsPoint(p)) return false;
    }
    const dir = p.clone().sub(cam.position);
    const dist = dir.length();
    dir.normalize();
    return this.sight.raycast(cam.position, dir, dist) >= dist - 0.25;
  }

  private actorVisible(): boolean {
    if (this.reflection) return this.inView(this.reflectionProbe ?? new THREE.Vector3(), 0);
    const a = this.actor;
    if (!a.root.visible) return false;
    return a.probePoints().some((p) => this.inView(p));
  }

  /** world point of the TV screen (set by the game) – reflection counts as seen when the TV is in view */
  reflectionProbe: THREE.Vector3 | null = null;

  update(dt: number) {
    this.visible = this.actorVisible();
    if (this.visible) {
      this.visibleFor += dt;
      this.hiddenFor = 0;
      this.seenThisPlacement = true;
    } else {
      this.hiddenFor += dt;
      this.visibleFor = 0;
    }
    // face gaze (head wrongness kicks in after 2 s of looking at his face)
    const a = this.actor;
    if (a.root.visible) {
      const cam = this.hooks.camera;
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
      const to = a.eyes().sub(cam.position).normalize();
      const onFace = this.visible && fwd.angleTo(to) < THREE.MathUtils.degToRad(9);
      a.faceGaze = onFace ? a.faceGaze + dt : Math.max(0, a.faceGaze - dt * 2);
    }
    this.tryApply();

    // ambient appearances
    if (this.current) this.placedFor += dt;
    if (this.ambientActive && this.current) {
      // gone once he has been seen and the player looked away, or after a while unnoticed
      if ((this.seenThisPlacement && this.hiddenFor > 1.2) || this.placedFor > 30) {
        this.ambientActive = false;
        this.requestHide();
      }
    }
    if (this.ambient && !this.current && !this.pending && this.I.ambientPerMin > 0) {
      this.ambientClock += dt;
      if (this.ambientClock > 4 && this.rnd() < (this.I.ambientPerMin / 60) * dt) {
        this.ambientClock = 0;
        const s = this.pick(['ambient'], this.last);
        if (s) {
          this.log(`day ${this.day} · ambient → ${s.id}`);
          this.ambientActive = true;
          this.request(s);
        }
      }
    }

    // ambient room tone ducks when he is close or in view
    let duck = 0;
    if (a.root.visible) {
      const d = a.root.position.distanceTo(this.hooks.playerFeet());
      duck = Math.max(this.visible ? 1 : 0, THREE.MathUtils.clamp((6 - d) / 3, 0, 1));
    }
    this.hooks.duck(duck);
  }

  /** current placement becomes transient: gone once seen and looked away from (or after a while) */
  release() {
    if (this.current) {
      this.ambientActive = true;
      this.placedFor = 0;
    }
  }

  /** debug: names of all spots */
  spotIds() {
    return this.spots.map((s) => s.id);
  }
}
