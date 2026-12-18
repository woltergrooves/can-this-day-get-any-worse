import * as THREE from 'three/webgpu';

/**
 * Data-driven story state machine.
 *
 * A story is a list of steps. Entering a step runs its `enter` actions in
 * order (they may be async: fades, waits, walks). Once they finish, the
 * step's triggers are armed; the first trigger that fires leaves the step
 * (running `exit`) and enters `next`. `ctx.loop` (day N) is available to
 * every function-form field for per-loop escalation variants.
 */

export interface SeqContext {
  /** loop / day counter, starts at 1 */
  loop: number;
  /** free-form story variables */
  vars: Record<string, unknown>;
}

export type Next = string | ((ctx: SeqContext) => string);
export type Target = string | (() => THREE.Vector3);

export type Trigger =
  /** reticle on target (raycast vs its meshes, or near an empty) + E / tap */
  | { on: 'interact'; target: string; prompt: string; range?: number; next: Next; when?: (ctx: SeqContext) => boolean }
  /** target within `maxAngle` degrees of view centre for `seconds` */
  | { on: 'lookAt'; target: Target; seconds?: number; maxAngle?: number; next: Next; /** require line of sight (static geometry) */ los?: boolean }
  /** target outside `maxAngle` (default 50°) of the view for `seconds` */
  | { on: 'lookAway'; target: Target; seconds?: number; maxAngle?: number; next: Next }
  | { on: 'timer'; seconds: number; next: Next }
  /** external event via Sequence.emit(name) (e.g. TV video chosen, timer zero) */
  | { on: 'event'; name: string; next: Next }
  /** player feet within `distance` of target */
  | { on: 'near'; target: Target; distance: number; next: Next };

/** Actions are plain data; the host game interprets them (see HouseGame.runAction). */
export type Action = { do: string; [k: string]: unknown };

export interface Step {
  id: string;
  /** shown bottom-left while in this step */
  objective?: string | null | ((ctx: SeqContext) => string | null);
  enter?: Action[] | ((ctx: SeqContext) => Action[]);
  exit?: Action[] | ((ctx: SeqContext) => Action[]);
  triggers?: Trigger[] | ((ctx: SeqContext) => Trigger[]);
  /** per-frame hook while the step is active */
  update?: (ctx: SeqContext, dt: number, stepTime: number) => void;
}

/** What the sequence needs from the game world. */
export interface SeqWorld {
  camera: THREE.Camera;
  playerFeet(): THREE.Vector3;
  /** resolve a node name to an object (for raycasts) */
  node(name: string): THREE.Object3D | undefined;
  /** world point used for look/near tests */
  point(target: Target): THREE.Vector3 | null;
  /** first static-geometry hit distance along a ray (occlusion), Infinity if none */
  occlusion(origin: THREE.Vector3, dir: THREE.Vector3, far: number): number;
  runAction(a: Action, ctx: SeqContext): Promise<void>;
  setPrompt(text: string | null, active: boolean): void;
  setObjective(text: string | null): void;
  /** interaction is temporarily blocked (overlay open etc.) */
  blocked(): boolean;
}

const _ray = new THREE.Raycaster();
const _fwd = new THREE.Vector3();
const _to = new THREE.Vector3();
const _origin = new THREE.Vector3();

export class Sequence {
  readonly ctx: SeqContext = { loop: 1, vars: {} };
  current: Step | null = null;
  private steps = new Map<string, Step>();
  private armed = false;
  private triggers: Trigger[] = [];
  private timers: number[] = [];
  private stepTime = 0;
  private events = new Set<string>();
  private token = 0;
  private hovered: Extract<Trigger, { on: 'interact' }> | null = null;
  onStep: ((id: string) => void) | null = null;
  debug = false;

  constructor(private world: SeqWorld, steps: Step[]) {
    for (const s of steps) this.steps.set(s.id, s);
  }

  has(id: string) {
    return this.steps.has(id);
  }

  emit(name: string) {
    this.events.add(name);
  }

  async goto(id: string) {
    const step = this.steps.get(id);
    if (!step) throw new Error(`[sequence] unknown step ${id}`);
    const token = ++this.token;
    const prev = this.current;
    this.armed = false;
    this.hovered = null;
    this.world.setPrompt(null, false);
    if (prev?.exit) await this.run(this.resolve(prev.exit), token);
    if (token !== this.token) return;
    this.current = step;
    this.stepTime = 0;
    this.events.clear();
    if (this.debug) console.log(`[sequence] → ${id} (loop ${this.ctx.loop})`);
    this.onStep?.(id);
    const obj = typeof step.objective === 'function' ? step.objective(this.ctx) : step.objective;
    if (obj !== undefined) this.world.setObjective(obj);
    if (step.enter) await this.run(this.resolve(step.enter), token);
    if (token !== this.token) return; // a newer goto happened during enter
    this.triggers = step.triggers ? (typeof step.triggers === 'function' ? step.triggers(this.ctx) : step.triggers) : [];
    this.timers = this.triggers.map(() => 0);
    this.armed = true;
  }

  private resolve(a: Action[] | ((ctx: SeqContext) => Action[])) {
    return typeof a === 'function' ? a(this.ctx) : a;
  }

  private async run(actions: Action[], token: number) {
    for (const a of actions) {
      if (token !== this.token) return;
      await this.world.runAction(a, this.ctx);
    }
  }

  private fire(t: Trigger) {
    const next = typeof t.next === 'function' ? t.next(this.ctx) : t.next;
    void this.goto(next);
  }

  /** called by the game when the player presses E / taps */
  interact() {
    if (!this.armed || !this.hovered || this.world.blocked()) return;
    this.fire(this.hovered);
  }

  private angleTo(p: THREE.Vector3) {
    const cam = this.world.camera;
    cam.getWorldPosition(_origin);
    _fwd.set(0, 0, -1).applyQuaternion(cam.getWorldQuaternion(new THREE.Quaternion()));
    _to.copy(p).sub(_origin).normalize();
    return THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(_fwd.dot(_to), -1, 1)));
  }

  private lineOfSight(p: THREE.Vector3) {
    const cam = this.world.camera;
    cam.getWorldPosition(_origin);
    const d = p.distanceTo(_origin);
    const dir = p.clone().sub(_origin).normalize();
    return this.world.occlusion(_origin, dir, d) >= d - 0.3;
  }

  /** debug: jump bookkeeping */
  stepIds() {
    return [...this.steps.keys()];
  }

  private findHover(): Extract<Trigger, { on: 'interact' }> | null {
    const cam = this.world.camera;
    cam.getWorldPosition(_origin);
    _fwd.set(0, 0, -1).applyQuaternion(cam.getWorldQuaternion(new THREE.Quaternion()));
    let best: Extract<Trigger, { on: 'interact' }> | null = null;
    let bestDist = Infinity;
    for (const t of this.triggers) {
      if (t.on !== 'interact') continue;
      if (t.when && !t.when(this.ctx)) continue;
      const node = this.world.node(t.target);
      if (!node || !node.visible) continue;
      const range = t.range ?? 2.2;
      let dist = Infinity;
      // raycast against the node's meshes
      const meshes: THREE.Object3D[] = [];
      node.traverseVisible((o) => {
        if ((o as THREE.Mesh).isMesh) meshes.push(o);
      });
      if (meshes.length) {
        _ray.set(_origin, _fwd);
        _ray.far = range;
        const hit = _ray.intersectObjects(meshes, false)[0];
        if (hit) dist = hit.distance;
        // generous fallback for tiny props: within 7° of the reticle
        if (!hit) {
          const p = node.getWorldPosition(new THREE.Vector3());
          const d = p.distanceTo(_origin);
          if (d < range && this.angleTo(p) < 7) dist = d;
        }
      } else {
        const p = node.getWorldPosition(new THREE.Vector3());
        const d = p.distanceTo(_origin);
        if (d < range && this.angleTo(p) < 12) dist = d;
      }
      if (dist === Infinity) continue;
      // occluded by static geometry? (tolerance: the target itself may be a collider)
      const occ = this.world.occlusion(_origin, _fwd, dist);
      if (occ < dist - 0.15) continue;
      if (dist < bestDist) {
        bestDist = dist;
        best = t;
      }
    }
    return best;
  }

  update(dt: number) {
    const step = this.current;
    if (!step) return;
    this.stepTime += dt;
    step.update?.(this.ctx, dt, this.stepTime);
    if (!this.armed) return;

    this.hovered = this.world.blocked() ? null : this.findHover();
    this.world.setPrompt(this.hovered ? this.hovered.prompt : null, !!this.hovered);

    for (let i = 0; i < this.triggers.length; i++) {
      const t = this.triggers[i];
      switch (t.on) {
        case 'timer':
          this.timers[i] += dt;
          if (this.timers[i] >= t.seconds) return this.fire(t);
          break;
        case 'event':
          if (this.events.has(t.name)) return this.fire(t);
          break;
        case 'lookAt': {
          const p = this.world.point(t.target);
          if (!p) break;
          if (this.angleTo(p) < (t.maxAngle ?? 14) && (!t.los || this.lineOfSight(p))) this.timers[i] += dt;
          else this.timers[i] = Math.max(0, this.timers[i] - dt * 2);
          if (this.timers[i] >= (t.seconds ?? 0.8)) return this.fire(t);
          break;
        }
        case 'lookAway': {
          const p = this.world.point(t.target);
          if (!p) break;
          if (this.angleTo(p) > (t.maxAngle ?? 50)) this.timers[i] += dt;
          else this.timers[i] = 0;
          if (this.timers[i] >= (t.seconds ?? 1.5)) return this.fire(t);
          break;
        }
        case 'near': {
          const p = this.world.point(t.target);
          if (p && p.distanceTo(this.world.playerFeet()) < t.distance) return this.fire(t);
          break;
        }
      }
    }
  }
}
