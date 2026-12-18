import * as THREE from 'three/webgpu';

const W = 512, H = 288;

/** Placeholder "absurd videos": each channel is a distinct animated canvas program. */
const CHANNELS: { title: string; hue: number; draw: (g: CanvasRenderingContext2D, t: number) => void }[] = [
  {
    title: 'VIDEO 1',
    hue: 45,
    draw: (g, t) => {
      // bouncing blobs on a sickly yellow studio set
      g.fillStyle = '#c9a63a';
      g.fillRect(0, 0, W, H);
      for (let i = 0; i < 6; i++) {
        const x = (Math.sin(t * (0.7 + i * 0.13) + i) * 0.5 + 0.5) * W;
        const y = H - Math.abs(Math.sin(t * 2.2 + i * 1.7)) * H * 0.7 - 30;
        g.fillStyle = `hsl(${(i * 60 + t * 40) % 360},80%,55%)`;
        g.beginPath();
        g.ellipse(x, y, 26, 26 + Math.sin(t * 9 + i) * 6, 0, 0, Math.PI * 2);
        g.fill();
      }
    },
  },
  {
    title: 'VIDEO 2',
    hue: 200,
    draw: (g, t) => {
      // cooking show: rotating "pan" with things flipping
      g.fillStyle = '#20384a';
      g.fillRect(0, 0, W, H);
      g.save();
      g.translate(W / 2, H / 2 + 20);
      g.rotate(Math.sin(t * 1.3) * 0.3);
      g.fillStyle = '#111';
      g.beginPath();
      g.ellipse(0, 0, 120, 50, 0, 0, Math.PI * 2);
      g.fill();
      for (let i = 0; i < 5; i++) {
        g.fillStyle = `hsl(${30 + i * 8},70%,${50 + 10 * Math.sin(t * 4 + i)}%)`;
        g.fillRect(-80 + i * 35, -20 - Math.abs(Math.sin(t * 3 + i)) * 90, 22, 14);
      }
      g.restore();
    },
  },
  {
    title: 'VIDEO 3',
    hue: 300,
    draw: (g, t) => {
      // psychedelic tunnel
      for (let r = 12; r > 0; r--) {
        g.fillStyle = `hsl(${(r * 30 + t * 120) % 360},90%,${30 + (r % 2) * 25}%)`;
        const s = ((r + (t * 2) % 1) / 12) * 1.4;
        g.fillRect(W / 2 - (W / 2) * s, H / 2 - (H / 2) * s, W * s, H * s);
      }
    },
  },
  {
    title: 'VIDEO 4',
    hue: 120,
    draw: (g, t) => {
      // nature documentary: a lone animal (a box) staring back
      const grd = g.createLinearGradient(0, 0, 0, H);
      grd.addColorStop(0, '#8fb3c9');
      grd.addColorStop(0.6, '#5c7a3a');
      grd.addColorStop(1, '#2f3f1c');
      g.fillStyle = grd;
      g.fillRect(0, 0, W, H);
      const x = W * 0.5 + Math.sin(t * 0.2) * 40;
      g.fillStyle = '#3b2b1e';
      g.fillRect(x - 40, H * 0.55, 80, 50);
      g.fillStyle = '#fff';
      const blink = Math.sin(t * 0.7) > 0.97 ? 1 : 6;
      g.fillRect(x - 20, H * 0.6, 8, blink);
      g.fillRect(x + 12, H * 0.6, 8, blink);
    },
  },
  {
    title: 'VIDEO 5',
    hue: 0,
    draw: (g, t) => {
      // infomercial: flashing price tag
      g.fillStyle = Math.floor(t * 3) % 2 ? '#d0202a' : '#f2f2f2';
      g.fillRect(0, 0, W, H);
      g.save();
      g.translate(W / 2, H / 2);
      g.rotate(Math.sin(t * 2) * 0.2);
      g.fillStyle = Math.floor(t * 3) % 2 ? '#ffe14a' : '#d0202a';
      g.font = 'bold 64px Impact, sans-serif';
      g.textAlign = 'center';
      g.fillText('ONLY $9.99', 0, 20);
      g.restore();
    },
  },
];

/**
 * The living-room TV: renders placeholder channels into a CanvasTexture used
 * as the emissive map of the `TV_Screen` mesh, and spills its average colour
 * into the room with a non-shadowed SpotLight.
 */
export class TV {
  readonly canvas = document.createElement('canvas');
  private g: CanvasRenderingContext2D;
  readonly texture: THREE.CanvasTexture;
  readonly light: THREE.SpotLight;
  readonly material: THREE.MeshStandardMaterial;
  channel = -1; // -1 = static / menu
  on = true;
  /** 0..1 glitch amount (escalation per loop) */
  glitch = 0;
  /** optional override text (e.g. creepy messages on later loops) */
  overlayText = '';
  private acc = 0;
  private t = 0;
  private avg = new THREE.Color();
  get titles() {
    return CHANNELS.slice(0, this.channels).map((c) => c.title);
  }

  /**
   * @param opts.flipY false for glTF meshes (UV origin top-left), true for three.js PlaneGeometry
   * @param opts.facing world direction the screen faces (default: mesh local +Z)
   */
  constructor(screen: THREE.Object3D, opts: { flipY?: boolean; facing?: THREE.Vector3 } = {}) {
    this.canvas.width = W;
    this.canvas.height = H;
    this.g = this.canvas.getContext('2d', { willReadFrequently: false })!;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.generateMipmaps = false;
    this.texture.flipY = opts.flipY ?? true;
    this.material = new THREE.MeshStandardMaterial({
      color: 0x000000,
      roughness: 0.18,
      metalness: 0,
      emissive: 0xffffff,
      emissiveMap: this.texture,
      emissiveIntensity: 2.2,
    });
    screen.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).material = this.material;
    });
    // fix UVs orientation for a PlaneGeometry: default is fine
    this.light = new THREE.SpotLight(0xaab8ff, 0, 9, 1.15, 0.9, 2);
    this.light.castShadow = false;
    screen.updateWorldMatrix(true, false);
    const n = opts.facing ? opts.facing.clone().normalize() : new THREE.Vector3(0, 0, 1).transformDirection(screen.matrixWorld);
    // geometry may be authored in world space (glTF) → use the bounding-box centre
    const p = new THREE.Box3().setFromObject(screen).getCenter(new THREE.Vector3());
    this.light.position.copy(p).addScaledVector(n, 0.08);
    this.light.target.position.copy(p).addScaledVector(n, 3).add(new THREE.Vector3(0, -0.6, 0));
    this.draw();
  }

  addTo(scene: THREE.Object3D) {
    scene.add(this.light, this.light.target);
  }

  setChannel(i: number) {
    this.channel = i;
    this.t = 0;
  }

  private drawStatic() {
    const g = this.g;
    const img = g.createImageData(W / 4, H / 4);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.random() * 200;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    g.imageSmoothingEnabled = false;
    g.drawImage(this.canvas, 0, 0, W / 4, H / 4, 0, 0, W, H);
  }

  /** a figure standing behind the sofa, seen only as a reflection in the black screen */
  reflection = false;
  /** number of working channels (the remote "half works" from day 2) */
  channels = 5;

  private drawReflection() {
    const g = this.g;
    const grd = g.createRadialGradient(W * 0.45, H * 0.35, 10, W * 0.5, H * 0.5, W * 0.7);
    grd.addColorStop(0, '#1b1d22');
    grd.addColorStop(1, '#050506');
    g.fillStyle = grd;
    g.fillRect(0, 0, W, H);
    // the room behind you: window, sofa back
    g.fillStyle = 'rgba(70,80,100,0.18)';
    g.fillRect(W * 0.08, H * 0.18, W * 0.3, H * 0.42);
    g.fillStyle = 'rgba(0,0,0,0.6)';
    g.fillRect(0, H * 0.72, W, H * 0.28);
    // him: too tall, head tilted, just behind your shoulder
    const x = W * 0.66, y = H * 0.16;
    g.fillStyle = 'rgba(8,8,10,0.95)';
    g.beginPath();
    g.ellipse(x, y + 30, 20, 26, 0.12, 0, Math.PI * 2);
    g.fill();
    g.beginPath();
    g.moveTo(x - 60, H * 0.95);
    g.quadraticCurveTo(x - 52, y + 70, x - 6, y + 58);
    g.quadraticCurveTo(x + 50, y + 70, x + 58, H * 0.95);
    g.fill();
    g.fillStyle = 'rgba(200,210,230,0.55)';
    g.fillRect(x - 8, y + 26, 2, 2);
    g.fillRect(x + 6, y + 27, 2, 2);
    this.texture.needsUpdate = true;
  }

  private draw() {
    const g = this.g;
    if (!this.on) {
      if (this.reflection) return this.drawReflection();
      g.fillStyle = '#000';
      g.fillRect(0, 0, W, H);
      this.texture.needsUpdate = true;
      return;
    }
    const ch = CHANNELS[this.channel];
    if (!ch) {
      this.drawStatic();
      g.fillStyle = 'rgba(0,0,0,0.55)';
      g.fillRect(0, H - 54, W, 54);
      g.fillStyle = '#e8e8e8';
      g.font = 'bold 22px monospace';
      g.textAlign = 'center';
      g.fillText(`CHOOSE A VIDEO  1 – ${this.channels}`, W / 2, H - 20);
    } else {
      ch.draw(g, this.t);
      // placeholder label
      g.fillStyle = 'rgba(0,0,0,0.45)';
      g.fillRect(14, 14, 150, 40);
      g.fillStyle = '#fff';
      g.font = 'bold 26px monospace';
      g.textAlign = 'left';
      g.fillText(ch.title, 24, 44);
      g.font = '14px monospace';
      g.fillText('placeholder', W - 120, H - 14);
    }
    if (this.glitch > 0 && Math.random() < this.glitch * 0.6) {
      for (let i = 0; i < 6 * this.glitch; i++) {
        const y = Math.random() * H, h = 4 + Math.random() * 30;
        g.drawImage(this.canvas, 0, y, W, h, (Math.random() - 0.5) * 80 * this.glitch, y, W, h);
      }
    }
    if (this.overlayText) {
      g.fillStyle = 'rgba(0,0,0,0.85)';
      g.fillRect(0, 0, W, H);
      g.fillStyle = '#ddd';
      g.font = 'bold 30px monospace';
      g.textAlign = 'center';
      g.fillText(this.overlayText, W / 2, H / 2 + 10);
    }
    // scanlines
    g.fillStyle = 'rgba(0,0,0,0.18)';
    for (let y = 0; y < H; y += 3) g.fillRect(0, y, W, 1);
    this.texture.needsUpdate = true;
    // average colour (sample a coarse grid) → room spill
    const d = g.getImageData(0, 0, W, H).data;
    let r = 0, gg = 0, b = 0, n = 0;
    for (let y = 8; y < H; y += 48) for (let x = 8; x < W; x += 64) {
      const i = (y * W + x) * 4;
      r += d[i]; gg += d[i + 1]; b += d[i + 2]; n++;
    }
    this.avg.setRGB(r / n / 255, gg / n / 255, b / n / 255, THREE.SRGBColorSpace);
  }

  update(dt: number) {
    this.t += dt;
    this.acc += dt;
    if (this.acc >= 1 / 20) {
      this.acc = 0;
      this.draw();
    }
    const lum = this.on ? 0.25 + (this.avg.r + this.avg.g + this.avg.b) / 3 : 0;
    this.light.color.copy(this.avg).lerp(new THREE.Color(0.7, 0.8, 1), 0.35);
    this.light.intensity = this.on ? 30 * lum * (0.92 + Math.random() * 0.08) : 0;
    this.material.emissiveIntensity = this.on ? 2.2 : this.reflection ? 1.1 : 0;
  }
}
