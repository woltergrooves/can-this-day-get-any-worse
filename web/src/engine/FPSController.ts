import * as THREE from 'three/webgpu';
import type { Input } from './Input';
import type { CollisionWorld } from './Collision';

export interface ControllerOptions {
  eyeHeight: number;
  radius: number;
  walkSpeed: number;
  runSpeed: number;
  crouchSpeed: number;
  gravity: number;
}

/**
 * Look-only mode: the camera is pinned to `position` (eye) and the view can
 * only rotate within ±yawRange / ±pitchRange around (yaw, pitch).
 * Used for sitting (sofa, car seat) and the door peephole.
 */
export interface Anchor {
  position: THREE.Vector3;
  yaw: number;
  pitch?: number;
  yawRange: number;
  pitchRange: number;
  /** eye offset blended in when the player turns far round (e.g. kneeling up to look over a sofa back) */
  turnLift?: THREE.Vector3;
}

const DEFAULTS: ControllerOptions = {
  eyeHeight: 1.65,
  radius: 0.3,
  walkSpeed: 1.6,
  runSpeed: 3.4,
  crouchSpeed: 0.9,
  gravity: 18,
};

/**
 * First-person controller: yaw/pitch look, capsule collision against the
 * CollisionWorld, gravity, head bob + subtle roll, and a footstep hook that
 * fires at the bottom of each bob cycle.
 */
export class FPSController {
  readonly opts: ControllerOptions;
  /** feet position */
  readonly position = new THREE.Vector3();
  readonly velocity = new THREE.Vector3();
  yaw = 0;
  pitch = 0;
  grounded = false;
  onFootstep: ((speed01: number, running: boolean) => void) | null = null;
  /** when set, the player is seated / looking through something (no walking) */
  anchor: Anchor | null = null;
  /** disable walking without anchoring (cutscenes) */
  frozen = false;

  private bobPhase = 0;
  private bobAmount = 0;
  private lastStepSign = 1;
  private currentEye: number;
  private seg = new THREE.Line3();
  private tmp = new THREE.Vector3();
  private breath = 0;
  private liftK = 0;

  constructor(private camera: THREE.PerspectiveCamera, private input: Input, private world: CollisionWorld, opts: Partial<ControllerOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.currentEye = this.opts.eyeHeight;
  }

  teleport(pos: THREE.Vector3, yaw = 0) {
    this.position.copy(pos);
    this.velocity.set(0, 0, 0);
    this.yaw = yaw;
    this.pitch = 0;
    this.applyCamera(0);
  }

  setAnchor(a: Anchor | null) {
    this.anchor = a;
    if (a) {
      this.yaw = a.yaw;
      this.pitch = a.pitch ?? 0;
      this.velocity.set(0, 0, 0);
      this.bobAmount = 0;
    }
  }

  /** shortest signed angle a-b */
  private static angDiff(a: number, b: number) {
    let d = (a - b) % (Math.PI * 2);
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    return d;
  }

  update(dt: number) {
    dt = Math.min(dt, 1 / 20);
    const o = this.opts;
    const look = this.input.consumeLook();
    this.yaw += look.x;
    this.pitch = THREE.MathUtils.clamp(this.pitch + look.y, -1.45, 1.45);

    if (this.anchor) {
      const a = this.anchor;
      const dy = FPSController.angDiff(this.yaw, a.yaw);
      this.yaw = a.yaw + THREE.MathUtils.clamp(dy, -a.yawRange, a.yawRange);
      const p0 = a.pitch ?? 0;
      this.pitch = THREE.MathUtils.clamp(this.pitch, p0 - a.pitchRange, p0 + a.pitchRange);
      this.breath += dt;
      const cam = this.camera;
      cam.position.copy(a.position);
      if (a.turnLift) {
        const turned = Math.abs(FPSController.angDiff(this.yaw, a.yaw));
        const k = THREE.MathUtils.smoothstep(turned, 1.3, 2.5);
        this.liftK += (k - this.liftK) * Math.min(1, dt * 4);
        cam.position.addScaledVector(a.turnLift, this.liftK);
      }
      cam.position.y += Math.sin(this.breath * 1.6) * 0.004;
      cam.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
      cam.updateMatrixWorld();
      return;
    }
    if (this.frozen) {
      this.input.move.x = this.input.move.y = 0;
    }

    // desired horizontal velocity
    const crouch = this.input.crouch;
    const speed = crouch ? o.crouchSpeed : this.input.run ? o.runSpeed : o.walkSpeed;
    const fwd = this.input.move.y, str = this.input.move.x;
    const sin = Math.sin(this.yaw), cos = Math.cos(this.yaw);
    const wishX = (-sin * fwd + cos * str) * speed;
    const wishZ = (-cos * fwd - sin * str) * speed;
    // acceleration with some inertia (heavier feel)
    const accel = this.grounded ? 10 : 2;
    const k = 1 - Math.exp(-accel * dt);
    this.velocity.x += (wishX - this.velocity.x) * k;
    this.velocity.z += (wishZ - this.velocity.z) * k;
    this.velocity.y -= o.gravity * dt;

    // integrate in substeps to avoid tunnelling
    const steps = Math.max(1, Math.ceil((this.velocity.length() * dt) / (o.radius * 0.5)));
    const sdt = dt / steps;
    this.grounded = false;
    for (let i = 0; i < steps; i++) {
      const before = this.tmp.copy(this.position);
      this.position.addScaledVector(this.velocity, sdt);
      const r = o.radius;
      const height = crouch ? 1.1 : 1.8;
      this.seg.start.set(this.position.x, this.position.y + r, this.position.z);
      this.seg.end.set(this.position.x, this.position.y + height - r, this.position.z);
      this.world.resolveCapsule(this.seg, r);
      const nx = this.seg.start.x, ny = this.seg.start.y - r, nz = this.seg.start.z;
      const dy = ny - this.position.y;
      this.position.set(nx, ny, nz);
      if (dy > Math.abs(this.velocity.y * sdt) * 0.25 && this.velocity.y <= 0) {
        this.grounded = true;
      }
      void before;
    }
    if (this.grounded) this.velocity.y = Math.max(this.velocity.y, -1);
    // fail-safe: fell out of the world
    if (this.position.y < -30) {
      this.position.y = 2;
      this.velocity.set(0, 0, 0);
    }

    // eye height (crouch smoothing)
    const targetEye = crouch ? 1.05 : o.eyeHeight;
    this.currentEye += (targetEye - this.currentEye) * (1 - Math.exp(-dt * 8));

    // head bob
    const hSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    const moving = this.grounded && hSpeed > 0.2;
    const targetBob = moving ? Math.min(1, hSpeed / o.walkSpeed) : 0;
    this.bobAmount += (targetBob - this.bobAmount) * (1 - Math.exp(-dt * 6));
    if (moving) {
      // stride frequency grows sub-linearly with speed
      this.bobPhase += dt * (4.2 + hSpeed * 1.4);
    }
    const s = Math.sin(this.bobPhase);
    if (moving && Math.sign(s) !== this.lastStepSign) {
      this.lastStepSign = Math.sign(s) || 1;
      this.onFootstep?.(Math.min(1, hSpeed / o.runSpeed), this.input.run);
    }
    this.breath += dt;
    this.applyCamera(dt);
  }

  private applyCamera(_dt: number) {
    const s = Math.sin(this.bobPhase);
    const amt = this.bobAmount;
    const bobY = -Math.abs(s) * 0.045 * amt + Math.sin(this.breath * 1.6) * 0.004;
    const bobX = Math.cos(this.bobPhase) * 0.025 * amt;
    const roll = Math.cos(this.bobPhase) * 0.006 * amt;
    const cam = this.camera;
    cam.position.set(
      this.position.x + Math.cos(this.yaw) * bobX,
      this.position.y + this.currentEye + bobY,
      this.position.z - Math.sin(this.yaw) * bobX,
    );
    cam.rotation.set(this.pitch + Math.sin(this.breath * 1.6) * 0.002, this.yaw, roll, 'YXZ');
    cam.updateMatrixWorld();
  }
}
