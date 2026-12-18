import * as THREE from 'three/webgpu';
import type { DoorDef } from '../engine/LevelLoader';

/**
 * Hinged doors (node origin on the hinge, rotation about Y between yawClosed
 * and yawOpen). `interact()` toggles the nearest unlocked door in front of
 * the player; scripted code uses `setOpen()`. `onMove` fires when a door's
 * blocking state changes (rebuild collision).
 */
export class Doors {
  private anim = new Map<DoorDef, number>(); // current 0..1 (closed..open)
  private target = new Map<DoorDef, number>();
  private speed = new Map<DoorDef, number>();
  private tmp = new THREE.Vector3();
  onLocked: (() => void) | null = null;
  onMove: (() => void) | null = null;

  constructor(readonly doors: DoorDef[]) {
    for (const d of doors) {
      const o = d.open ? Math.max(this.openness(d), 0.01) : 0;
      this.anim.set(d, o);
      this.target.set(d, o);
    }
  }

  private openness(d: DoorDef) {
    const span = d.yawOpen - d.yawClosed;
    if (Math.abs(span) < 1e-4) return 0;
    return THREE.MathUtils.clamp((d.node.rotation.y - d.yawClosed) / span, 0, 1);
  }

  get(name: string) {
    return this.doors.find((x) => x.name === name);
  }

  isBlocking(name: string): boolean {
    const d = this.get(name);
    return d ? !d.open : true;
  }

  /** open (1), close (0) or set a partial amount; speed in openness/second */
  setOpen(name: string, amount: number | boolean, speed = 0.9) {
    const d = this.get(name);
    if (!d) return;
    const a = typeof amount === 'boolean' ? (amount ? 1 : 0) : amount;
    this.target.set(d, a);
    this.speed.set(d, speed);
    const open = a > 0.05;
    if (open !== d.open) {
      d.open = open;
      this.onMove?.();
    }
  }

  interact(eye: THREE.Vector3, forward: THREE.Vector3): boolean {
    let best: DoorDef | null = null;
    let bestScore = Infinity;
    for (const d of this.doors) {
      const box = new THREE.Box3().setFromObject(d.node);
      box.getCenter(this.tmp);
      const to = this.tmp.clone().sub(eye);
      const dist = to.length();
      if (dist > 2.4) continue;
      const facing = to.normalize().dot(forward);
      if (facing < 0.3) continue;
      const score = dist - facing;
      if (score < bestScore) {
        bestScore = score;
        best = d;
      }
    }
    if (!best) return false;
    if (best.locked) {
      this.onLocked?.();
      return false;
    }
    this.setOpen(best.name, !best.open);
    return true;
  }

  update(dt: number) {
    for (const d of this.doors) {
      const cur = this.anim.get(d) ?? 0;
      const target = this.target.get(d) ?? 0;
      if (Math.abs(target - cur) < 1e-3) continue;
      const sp = this.speed.get(d) ?? 0.9;
      const next = cur + Math.sign(target - cur) * Math.min(Math.abs(target - cur), dt * sp);
      this.anim.set(d, next);
      const e = next * next * (3 - 2 * next);
      d.node.rotation.y = THREE.MathUtils.lerp(d.yawClosed, d.yawOpen, e);
    }
  }
}
