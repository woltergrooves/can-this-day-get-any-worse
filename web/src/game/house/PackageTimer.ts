import * as THREE from 'three/webgpu';

/** In-game time of day. 1 real second = `scale` game seconds. */
export class GameClock {
  /** seconds since 00:00 */
  seconds = 22 * 3600 + 47 * 60;
  scale = 1;
  running = false;

  set(h: number, m: number, s = 0) {
    this.seconds = h * 3600 + m * 60 + s;
  }

  update(dt: number) {
    if (this.running) this.seconds += dt * this.scale;
  }

  static fmt(totalSeconds: number, withSeconds = true) {
    const s = Math.max(0, Math.floor(totalSeconds));
    const hh = String(Math.floor(s / 3600) % 24).padStart(2, '0');
    const mm = String(Math.floor(s / 60) % 60).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return withSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
  }
}

/**
 * The device inside the package: a red 7-segment-style countdown to 00:00
 * rendered into a CanvasTexture on the `Timer_Display` mesh.
 */
export class PackageTimer {
  private canvas = document.createElement('canvas');
  private g: CanvasRenderingContext2D;
  readonly texture: THREE.CanvasTexture;
  readonly material: THREE.MeshStandardMaterial;
  active = false;
  /** game-time second at which the countdown ends (24:00 of the current day) */
  deadline = 24 * 3600;
  onTick: ((remaining: number) => void) | null = null;
  onZero: (() => void) | null = null;
  private lastShown = -1;
  private fired = false;

  constructor(display: THREE.Mesh | null, private clock: GameClock, flipY = true) {
    this.canvas.width = 256;
    this.canvas.height = 80;
    this.g = this.canvas.getContext('2d')!;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.flipY = flipY;
    this.material = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveMap: this.texture, emissiveIntensity: 0, roughness: 0.2 });
    if (display) display.material = this.material;
    this.draw('--:--:--');
  }

  remaining() {
    return Math.max(0, this.deadline - this.clock.seconds);
  }

  start() {
    this.active = true;
    this.fired = false;
    this.deadline = 24 * 3600;
    this.material.emissiveIntensity = 3;
  }

  stop() {
    this.active = false;
    this.material.emissiveIntensity = 0;
  }

  private draw(text: string) {
    const g = this.g;
    g.fillStyle = '#050000';
    g.fillRect(0, 0, 256, 80);
    g.font = 'bold 54px "DSEG7 Classic", "Courier New", monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = '#2a0303'; // unlit segments
    g.fillText('88:88:88', 128, 42);
    g.fillStyle = '#ff2a1a';
    g.shadowColor = '#ff2a1a';
    g.shadowBlur = 10;
    g.fillText(text, 128, 42);
    g.shadowBlur = 0;
    this.texture.needsUpdate = true;
  }

  update() {
    if (!this.active) return;
    const rem = this.remaining();
    const whole = Math.floor(rem);
    if (whole !== this.lastShown) {
      this.lastShown = whole;
      this.draw(GameClock.fmt(rem));
      this.onTick?.(rem);
    }
    if (rem <= 0 && !this.fired) {
      this.fired = true;
      this.onZero?.();
    }
  }
}

/** Handwritten note as a texture for the in-world `Note` mesh (portrait ~0.7 aspect). */
export function noteTexture(lines: string[], signature: string, flipY = true): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 360;
  c.height = 512;
  const g = c.getContext('2d')!;
  g.fillStyle = '#e9e2cf';
  g.fillRect(0, 0, c.width, c.height);
  g.strokeStyle = 'rgba(70,90,140,0.25)';
  for (let y = 60; y < c.height; y += 28) {
    g.beginPath();
    g.moveTo(16, y);
    g.lineTo(c.width - 16, y);
    g.stroke();
  }
  g.fillStyle = '#1d1c2a';
  g.font = '20px "Bradley Hand", "Noteworthy", "Segoe Script", cursive';
  let y = 54;
  const wrap = (text: string) => {
    const words = text.split(' ');
    let line = '';
    for (const w of words) {
      const test = line ? `${line} ${w}` : w;
      if (g.measureText(test).width > c.width - 44) {
        g.fillText(line, 24, y);
        y += 28;
        line = w;
      } else line = test;
    }
    if (line) {
      g.fillText(line, 24, y);
      y += 28;
    }
    y += 6;
  };
  for (const l of lines) wrap(l);
  g.textAlign = 'right';
  g.fillText(signature, c.width - 24, Math.min(y + 10, c.height - 20));
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.flipY = flipY;
  t.anisotropy = 8;
  return t;
}
