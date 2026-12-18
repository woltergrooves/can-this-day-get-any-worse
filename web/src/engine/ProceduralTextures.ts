import * as THREE from 'three/webgpu';

// Seamless procedural PBR texture generation on the CPU (no external files).
// Used for the fallback level, the flashlight cookie and as a generic toolkit.

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Periodic value-noise lattice so that results tile seamlessly. */
class TileNoise {
  private lattice: Float32Array;
  constructor(private period: number, seed: number) {
    const rnd = mulberry32(seed);
    this.lattice = new Float32Array(period * period);
    for (let i = 0; i < this.lattice.length; i++) this.lattice[i] = rnd();
  }
  sample(x: number, y: number): number {
    const p = this.period;
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const x0 = ((xi % p) + p) % p, y0 = ((yi % p) + p) % p;
    const x1 = (x0 + 1) % p, y1 = (y0 + 1) % p;
    const L = this.lattice;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = L[y0 * p + x0], b = L[y0 * p + x1], c = L[y1 * p + x0], d = L[y1 * p + x1];
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }
}

/** Seamless fBm field in [0,1] of size×size. `scale` = base lattice cells across the tile. */
export function fbmField(size: number, scale: number, octaves: number, seed: number, gain = 0.5): Float32Array {
  const out = new Float32Array(size * size);
  let amp = 1, norm = 0, freq = scale;
  for (let o = 0; o < octaves; o++) {
    const n = new TileNoise(freq, seed + o * 1013);
    const k = freq / size;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) out[y * size + x] += n.sample(x * k, y * k) * amp;
    }
    norm += amp;
    amp *= gain;
    freq *= 2;
  }
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

export interface PBRSet {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  roughnessMap: THREE.Texture;
}

function toTexture(size: number, rgba: Uint8ClampedArray, srgb: boolean, repeat = true): THREE.Texture {
  const tex = new THREE.DataTexture(rgba as unknown as Uint8Array, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

function normalFromHeight(size: number, h: Float32Array, strength: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xl = (x - 1 + size) % size, xr = (x + 1) % size;
      const yu = (y - 1 + size) % size, yd = (y + 1) % size;
      const dx = (h[y * size + xr] - h[y * size + xl]) * strength;
      const dy = (h[yd * size + x] - h[yu * size + x]) * strength;
      const len = Math.hypot(dx, dy, 1);
      const i = (y * size + x) * 4;
      out[i] = (-dx / len * 0.5 + 0.5) * 255;
      out[i + 1] = (dy / len * 0.5 + 0.5) * 255;
      out[i + 2] = (1 / len * 0.5 + 0.5) * 255;
      out[i + 3] = 255;
    }
  }
  return out;
}

interface Layers {
  albedo: Float32Array; // rgb 0..1
  height: Float32Array;
  rough: Float32Array;
}

function finish(size: number, l: Layers, normalStrength: number): PBRSet {
  const a = new Uint8ClampedArray(size * size * 4);
  const r = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    a[i * 4] = clamp01(l.albedo[i * 3]) * 255;
    a[i * 4 + 1] = clamp01(l.albedo[i * 3 + 1]) * 255;
    a[i * 4 + 2] = clamp01(l.albedo[i * 3 + 2]) * 255;
    a[i * 4 + 3] = 255;
    const g = clamp01(l.rough[i]) * 255;
    r[i * 4] = g; r[i * 4 + 1] = g; r[i * 4 + 2] = g; r[i * 4 + 3] = 255;
  }
  return {
    map: toTexture(size, a, true),
    roughnessMap: toTexture(size, r, false),
    normalMap: toTexture(size, normalFromHeight(size, l.height, normalStrength), false),
  };
}

/** Stained, damp institutional painted plaster wall. Tile = 1 wall height. */
export function concreteWall(size: number, seed = 1): PBRSet {
  const big = fbmField(size, 3, 5, seed, 0.55);
  const fine = fbmField(size, 48, 3, seed + 7, 0.5);
  const stain = fbmField(size, 5, 4, seed + 19, 0.6);
  const crack = fbmField(size, 12, 4, seed + 31, 0.5);
  const albedo = new Float32Array(size * size * 3);
  const height = new Float32Array(size * size);
  const rough = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = 1 - y / size; // world-UV v grows upwards; flipY=false → row 0 is v=0 (floor)
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const crackLine = 1 - smooth(0.0, 0.02, Math.abs(crack[i] - 0.5));
      const s = smooth(0.45, 0.75, stain[i]);
      const damp = smooth(0.55, 1.0, v + (big[i] - 0.5) * 0.5) * 0.7;
      let base = 0.55 + (big[i] - 0.5) * 0.18 + (fine[i] - 0.5) * 0.12;
      base *= 1 - s * 0.35 - damp * 0.45 - crackLine * 0.5;
      albedo[i * 3] = base * (0.86 + s * 0.12 + damp * 0.05);
      albedo[i * 3 + 1] = base * (0.92 + s * 0.02);
      albedo[i * 3 + 2] = base * (0.82 - s * 0.12 - damp * 0.1);
      height[i] = big[i] * 0.4 + fine[i] * 0.6 - crackLine * 0.8;
      rough[i] = 0.8 + fine[i] * 0.15 - damp * 0.35 - s * 0.1;
    }
  }
  return finish(size, { albedo, height, rough }, 3.0);
}

/** Dirty checkered linoleum tiles with grout. Tile covers 2m×2m (4×4 tiles). */
export function floorTiles(size: number, seed = 2): PBRSet {
  const tiles = 4;
  const n = fbmField(size, 6, 5, seed, 0.55);
  const fine = fbmField(size, 64, 2, seed + 3, 0.5);
  const dirt = fbmField(size, 4, 5, seed + 9, 0.6);
  const rnd = mulberry32(seed);
  const tint: number[] = [];
  for (let i = 0; i < tiles * tiles; i++) tint.push(0.85 + rnd() * 0.3);
  const albedo = new Float32Array(size * size * 3);
  const height = new Float32Array(size * size);
  const rough = new Float32Array(size * size);
  const cell = size / tiles;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      const fx = (x % cell) / cell, fy = (y % cell) / cell;
      const edge = Math.min(fx, fy, 1 - fx, 1 - fy);
      const grout = 1 - smooth(0.006, 0.018, edge);
      const checker = (cx + cy) % 2 === 0;
      const t = tint[cy * tiles + cx];
      const d = smooth(0.4, 0.85, dirt[i]);
      let r: number, g: number, b: number;
      if (checker) { r = 0.42; g = 0.4; b = 0.36; } else { r = 0.16; g = 0.17; b = 0.17; }
      const m = t * (0.85 + (n[i] - 0.5) * 0.35 + (fine[i] - 0.5) * 0.15) * (1 - d * 0.55);
      r *= m; g *= m; b *= m * 0.95;
      const gr = 0.06 + n[i] * 0.04;
      albedo[i * 3] = r * (1 - grout) + gr * grout;
      albedo[i * 3 + 1] = g * (1 - grout) + gr * grout;
      albedo[i * 3 + 2] = b * (1 - grout) + gr * 0.9 * grout;
      height[i] = 1 - grout * 0.9 + fine[i] * 0.05;
      rough[i] = 0.28 + d * 0.5 + grout * 0.6 + (n[i] - 0.5) * 0.25;
    }
  }
  return finish(size, { albedo, height, rough }, 4.0);
}

/** Acoustic ceiling panels with water damage. Tile covers 1.2m. */
export function ceilingPanels(size: number, seed = 3): PBRSet {
  const tiles = 2;
  const pores = fbmField(size, 96, 2, seed, 0.5);
  const stain = fbmField(size, 3, 5, seed + 5, 0.6);
  const albedo = new Float32Array(size * size * 3);
  const height = new Float32Array(size * size);
  const rough = new Float32Array(size * size);
  const cell = size / tiles;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const fx = (x % cell) / cell, fy = (y % cell) / cell;
      const edge = Math.min(fx, fy, 1 - fx, 1 - fy);
      const frame = edge < 0.02;
      const s = smooth(0.55, 0.8, stain[i]);
      const ring = smooth(0.0, 0.02, Math.abs(stain[i] - 0.6));
      const base = (0.62 + (pores[i] - 0.5) * 0.12) * (1 - s * 0.45) * (0.85 + ring * 0.15);
      albedo[i * 3] = frame ? 0.25 : base * 0.98;
      albedo[i * 3 + 1] = frame ? 0.25 : base * 0.92;
      albedo[i * 3 + 2] = frame ? 0.24 : base * (0.82 - s * 0.15);
      height[i] = (frame ? 0 : 0.6) - pores[i] * 0.3;
      rough[i] = frame ? 0.45 : 0.92;
    }
  }
  return finish(size, { albedo, height, rough }, 2.5);
}

/** Painted, chipped, rusting metal (doors, pipes, cabinets). */
export function paintedMetal(size: number, seed = 4, color: [number, number, number] = [0.22, 0.28, 0.27]): PBRSet {
  const chip = fbmField(size, 8, 5, seed, 0.55);
  const rust = fbmField(size, 16, 4, seed + 11, 0.55);
  const streak = fbmField(size, 4, 3, seed + 17, 0.5);
  const albedo = new Float32Array(size * size * 3);
  const height = new Float32Array(size * size);
  const rough = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const chipped = smooth(0.62, 0.66, chip[i]);
      const r = smooth(0.45, 0.8, rust[i]) * (0.4 + streak[y * size + ((x * 7) % size)] * 0.6);
      const paint = 1 - chipped;
      const k = 0.9 + streak[i] * 0.2;
      const pr = color[0] * k, pg = color[1] * k, pb = color[2] * k;
      let ar = pr * paint + 0.18 * chipped, ag = pg * paint + 0.17 * chipped, ab = pb * paint + 0.16 * chipped;
      ar = ar * (1 - r) + 0.3 * r; ag = ag * (1 - r) + 0.14 * r; ab = ab * (1 - r) + 0.06 * r;
      albedo[i * 3] = ar; albedo[i * 3 + 1] = ag; albedo[i * 3 + 2] = ab;
      height[i] = paint * 0.3 - r * 0.2;
      rough[i] = 0.55 * paint + 0.35 * chipped + r * 0.4;
    }
  }
  return finish(size, { albedo, height, rough }, 2.0);
}

/**
 * Flashlight cookie / gobo: hot centre, bright reflector ring, uneven outer
 * spill and lens smudges – mimics a cheap LED torch.
 */
export function flashlightCookie(size = 256, seed = 9): THREE.Texture {
  const smudge = fbmField(size, 6, 4, seed, 0.6);
  const ringNoise = fbmField(size, 24, 2, seed + 4, 0.5);
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const dx = (x + 0.5) / size - 0.5, dy = (y + 0.5) / size - 0.5;
      const r = Math.hypot(dx, dy) * 2;
      const ang = Math.atan2(dy, dx);
      const hot = Math.exp(-r * r * 22);
      const core = Math.exp(-r * r * 5) * 0.55;
      const ringR = 0.42 + Math.sin(ang * 3 + 1.3) * 0.012;
      const ring = Math.exp(-Math.pow((r - ringR) / 0.035, 2)) * 0.35 * (0.8 + ringNoise[i] * 0.4);
      const spill = (1 - smooth(0.55, 0.98, r)) * 0.22;
      let v = hot + core + ring + spill;
      v *= 0.82 + smudge[i] * 0.3;
      v *= 1 - smooth(0.9, 1.0, r);
      const c = clamp01(v);
      data[i * 4] = Math.min(255, c * 255);
      data[i * 4 + 1] = c * 255 * 0.98;
      data[i * 4 + 2] = c * 255 * (0.92 + r * 0.08);
      data[i * 4 + 3] = 255;
    }
  }
  return toTexture(size, data, true, false);
}
