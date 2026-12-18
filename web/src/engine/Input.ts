// Unified input: keyboard + pointer-lock mouse on desktop, virtual joystick
// (left half) + drag-to-look (right half) on touch screens.

type ActionHandler = () => void;

export class Input {
  /** -1..1 strafe (x) and forward (y) */
  readonly move = { x: 0, y: 0 };
  /** accumulated look delta in radians since last consume() */
  private look = { x: 0, y: 0 };
  run = false;
  crouch = false;
  enabled = false;
  mouseSensitivity = 0.0022;
  touchSensitivity = 0.0055;

  private keys = new Set<string>();
  private actions = new Map<string, ActionHandler[]>();
  private joyId: number | null = null;
  private joyOrigin = { x: 0, y: 0 };
  private lookId: number | null = null;
  private lookLast = { x: 0, y: 0 };
  private lookStart = { x: 0, y: 0, t: 0 };
  private joyEl: HTMLDivElement;
  private knobEl: HTMLDivElement;
  readonly joyRadius = 60;

  constructor(private element: HTMLElement) {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', () => this.keys.clear());
    document.addEventListener('mousemove', this.onMouseMove);
    document.addEventListener('mousedown', (e) => {
      if (this.enabled && this.pointerLocked && e.button === 0) this.emit('interact');
    });
    element.addEventListener('touchstart', this.onTouchStart, { passive: false });
    element.addEventListener('touchmove', this.onTouchMove, { passive: false });
    element.addEventListener('touchend', this.onTouchEnd, { passive: false });
    element.addEventListener('touchcancel', this.onTouchEnd, { passive: false });

    this.joyEl = document.createElement('div');
    this.joyEl.className = 'joy';
    this.knobEl = document.createElement('div');
    this.knobEl.className = 'joy-knob';
    this.joyEl.appendChild(this.knobEl);
    document.body.appendChild(this.joyEl);
  }

  on(action: string, fn: ActionHandler) {
    const list = this.actions.get(action) ?? [];
    list.push(fn);
    this.actions.set(action, list);
  }

  emit(action: string) {
    for (const fn of this.actions.get(action) ?? []) fn();
  }

  get pointerLocked() {
    return document.pointerLockElement === this.element;
  }

  requestPointerLock() {
    if (matchMedia('(pointer: coarse)').matches) return;
    const el = this.element as any;
    try {
      const p = el.requestPointerLock?.({ unadjustedMovement: true });
      if (p && typeof p.catch === 'function') p.catch(() => el.requestPointerLock?.());
    } catch {
      /* ignored */
    }
  }

  consumeLook(): { x: number; y: number } {
    const l = { x: this.look.x, y: this.look.y };
    this.look.x = 0;
    this.look.y = 0;
    return l;
  }

  update() {
    if (this.joyId === null) {
      const k = this.keys;
      const f = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0);
      const s = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
      const len = Math.hypot(f, s) || 1;
      this.move.x = s / len;
      this.move.y = f / len;
      this.run = k.has('ShiftLeft') || k.has('ShiftRight');
      this.crouch = k.has('KeyC') || k.has('ControlLeft');
    }
    if (!this.enabled) {
      this.move.x = this.move.y = 0;
    }
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.repeat) return;
    this.keys.add(e.code);
    if (e.code === 'KeyF') this.emit('flashlight');
    if (e.code === 'KeyO' || e.code === 'Escape') this.emit('settings');
    if (e.code === 'KeyE' || e.code === 'Space') this.emit('interact');
    this.emit(`key:${e.code}`);
  };

  private onKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.code);
  };

  private onMouseMove = (e: MouseEvent) => {
    if (!this.enabled || !this.pointerLocked) return;
    // clamp browser spikes (Safari/Chrome pointer-lock sometimes reports huge jumps)
    const dx = Math.max(-200, Math.min(200, e.movementX));
    const dy = Math.max(-200, Math.min(200, e.movementY));
    this.look.x -= dx * this.mouseSensitivity;
    this.look.y -= dy * this.mouseSensitivity;
  };

  private onTouchStart = (e: TouchEvent) => {
    if (!this.enabled) return;
    e.preventDefault();
    for (const t of Array.from(e.changedTouches)) {
      const left = t.clientX < window.innerWidth * 0.45;
      if (left && this.joyId === null) {
        this.joyId = t.identifier;
        this.joyOrigin = { x: t.clientX, y: t.clientY };
        this.joyEl.style.display = 'block';
        this.joyEl.style.left = `${t.clientX}px`;
        this.joyEl.style.top = `${t.clientY}px`;
        this.knobEl.style.transform = 'translate(-50%, -50%)';
      } else if (!left && this.lookId === null) {
        this.lookId = t.identifier;
        this.lookLast = { x: t.clientX, y: t.clientY };
        this.lookStart = { x: t.clientX, y: t.clientY, t: performance.now() };
      }
    }
  };

  private onTouchMove = (e: TouchEvent) => {
    if (!this.enabled) return;
    e.preventDefault();
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === this.joyId) {
        let dx = t.clientX - this.joyOrigin.x;
        let dy = t.clientY - this.joyOrigin.y;
        const len = Math.hypot(dx, dy);
        const r = this.joyRadius;
        if (len > r) {
          dx = (dx / len) * r;
          dy = (dy / len) * r;
        }
        this.knobEl.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
        // small dead zone, run when pushed to the edge
        const nx = dx / r, ny = -dy / r;
        const mag = Math.hypot(nx, ny);
        const dz = mag < 0.12 ? 0 : (mag - 0.12) / 0.88;
        this.move.x = mag > 0 ? (nx / mag) * dz : 0;
        this.move.y = mag > 0 ? (ny / mag) * dz : 0;
        this.run = mag > 0.97;
      } else if (t.identifier === this.lookId) {
        this.look.x -= (t.clientX - this.lookLast.x) * this.touchSensitivity;
        this.look.y -= (t.clientY - this.lookLast.y) * this.touchSensitivity;
        this.lookLast = { x: t.clientX, y: t.clientY };
      }
    }
  };

  private onTouchEnd = (e: TouchEvent) => {
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === this.joyId) {
        this.joyId = null;
        this.move.x = this.move.y = 0;
        this.run = false;
        this.joyEl.style.display = 'none';
      } else if (t.identifier === this.lookId) {
        this.lookId = null;
        // a short tap (no drag) on the look side = interact
        const moved = Math.hypot(t.clientX - this.lookStart.x, t.clientY - this.lookStart.y);
        if (this.enabled && moved < 10 && performance.now() - this.lookStart.t < 300) this.emit('interact');
      }
    }
  };
}
