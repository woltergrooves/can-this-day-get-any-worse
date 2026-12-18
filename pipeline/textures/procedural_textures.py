#!/usr/bin/env python3
"""Offline, tileable, grimy base textures for the horror test scene.

No AI service needed. All maps are 100% tileable (periodic noise + wrap borders).
For each material writes <out>/<name>_{albedo,normal,orm,height}.png via
make_pbr_from_albedo.build_pbr (explicit height/roughness/metal maps are passed
in, so the PBR channels are physically sensible, not just luminance guesses).

Usage: python3 procedural_textures.py [--out DIR] [--size 1024] [--seed 7] [--only name,name]
Materials: floor_tiles, wall_paint, wainscot_tiles, concrete, rusty_metal, old_wood, stained_fabric
"""
import argparse
import os
import sys
import time

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_pbr_from_albedo import build_pbr, _wrap_blur  # noqa: E402

# ----------------------------------------------------------------- noise utils

def tile_noise(size, cells, rng, interp=cv2.INTER_CUBIC):
    """Periodic value noise. cells = int or (cy, cx); must divide size for exact tiling."""
    cy, cx = (cells, cells) if np.isscalar(cells) else cells
    g = rng.random((cy, cx), dtype=np.float32)
    g3 = np.tile(g, (3, 3))
    big = cv2.resize(g3, (size * 3, size * 3), interpolation=interp)
    return big[size:2 * size, size:2 * size].copy()


def fbm(size, base, octaves, rng, persistence=0.5, aniso=(1, 1)):
    out = np.zeros((size, size), np.float32)
    amp, tot, c = 1.0, 0.0, base
    for _ in range(octaves):
        if c > size:
            break
        out += amp * tile_noise(size, (max(1, c // aniso[0]), max(1, c // aniso[1])), rng)
        tot += amp
        amp *= persistence
        c *= 2
    out /= tot
    return normalize(out)


def normalize(a):
    lo, hi = np.percentile(a, 0.5), np.percentile(a, 99.5)
    return np.clip((a - lo) / max(1e-6, hi - lo), 0, 1).astype(np.float32)


def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)


def lerp(a, b, t):
    if np.ndim(t) == 2 and (np.ndim(a) != 2 or np.ndim(b) != 2) and not (np.ndim(a) == 0 and np.ndim(b) == 0):
        t = t[..., None]
    return a + (b - a) * t


def col(rgb):
    """sRGB 0..255 RGB -> float BGR array broadcastable."""
    r, g, b = rgb
    return np.array([b, g, r], np.float32) / 255.0


def to_u8(bgr):
    return (np.clip(bgr, 0, 1) * 255 + 0.5).astype(np.uint8)


def wrap_lines(canvas, pts_list, color, thickness, size):
    """Draw polylines on a 3x3 padded canvas then fold back -> tileable strokes."""
    pad = np.zeros((size * 3, size * 3), np.float32)
    for pts in pts_list:
        p = (np.asarray(pts, np.float32) + size).astype(np.int32)
        cv2.polylines(pad, [p], False, color, thickness, cv2.LINE_AA)
    folded = np.zeros((size, size), np.float32)
    for i in range(3):
        for j in range(3):
            folded = np.maximum(folded, pad[i * size:(i + 1) * size, j * size:(j + 1) * size])
    return np.maximum(canvas, folded)


def random_crack(rng, start, length, step):
    pts = [np.array(start, np.float32)]
    ang = rng.uniform(0, 2 * np.pi)
    for _ in range(int(length / step)):
        ang += rng.normal(0, 0.45)
        pts.append(pts[-1] + step * np.array([np.cos(ang), np.sin(ang)], np.float32))
    return pts


def grime_layer(size, rng, base=4, octaves=6, lo=0.45, hi=0.85):
    return smoothstep(lo, hi, fbm(size, base, octaves, rng))


def streaks(size, rng, density=64):
    """Vertical water streaks (tileable): noise stretched in Y."""
    n = fbm(size, density, 3, rng, aniso=(16, 1))
    return smoothstep(0.55, 0.95, n)


# ----------------------------------------------------------------- tiles

def tile_grid(size, nx, ny, grout_px, rng, stagger=False):
    """Returns tile mask (1 inside tile), per-tile random id map, and distance-to-edge."""
    ys, xs = np.mgrid[0:size, 0:size].astype(np.float32)
    th, tw = size / ny, size / nx
    row = np.floor(ys / th)
    off = np.where((row % 2 == 1) & stagger, tw / 2, 0).astype(np.float32)
    xx = (xs + off) % size
    col_i = np.floor(xx / tw)
    lx, ly = xx - col_i * tw, ys - row * th
    edge = np.minimum(np.minimum(lx, tw - lx), np.minimum(ly, th - ly))
    tid = (row * nx + col_i).astype(np.int32)
    mask = smoothstep(grout_px * 0.5, grout_px * 0.5 + 1.5, edge)
    bevel = smoothstep(grout_px * 0.5, grout_px * 0.5 + 6, edge)
    return mask, tid, bevel, edge


def make_tiles(size, rng, nx, ny, base_rgb, alt_rgb, grout_rgb, checker, stagger, gloss, crack_tiles):
    mask, tid, bevel, _ = tile_grid(size, nx, ny, max(3, size // 220), rng, stagger)
    ntiles = nx * ny
    jitter = rng.normal(0, 0.012, (ntiles, 3)).astype(np.float32)
    bright = rng.normal(0, 0.04, ntiles).astype(np.float32)
    if checker:
        rows, cols = tid // nx, tid % nx
        is_alt = ((rows + cols) % 2).astype(np.float32)
    else:
        is_alt = np.zeros_like(tid, np.float32)
    tile_col = lerp(col(base_rgb), col(alt_rgb), is_alt)
    tile_col = tile_col + jitter[tid] + bright[tid][..., None]
    # subtle glaze mottling
    mott = fbm(size, 16, 5, rng)
    tile_col *= (0.93 + 0.1 * mott)[..., None]
    grime = grime_layer(size, rng, 4, 6, 0.4, 0.9)
    stains = smoothstep(0.62, 0.9, fbm(size, 8, 6, rng))
    stain_col = col((95, 72, 40))
    grout = col(grout_rgb) * (0.7 + 0.4 * fbm(size, 64, 3, rng))[..., None]
    alb = lerp(grout, tile_col, mask)
    # grime collects at tile edges (inverse bevel) and in patches
    edge_dirt = (1 - bevel) * 0.6 + grime * 0.5
    alb = lerp(alb, alb * col((120, 105, 80)) * 1.6, np.clip(edge_dirt, 0, 1) * 0.55)
    alb = lerp(alb, stain_col, stains * 0.55)
    # cracks on a few tiles
    cracks = np.zeros((size, size), np.float32)
    crack_pts = []
    th, tw = size / ny, size / nx
    for _ in range(crack_tiles):
        cx, cy = rng.integers(0, nx), rng.integers(0, ny)
        start = (cx * tw + rng.uniform(0.2, 0.8) * tw, cy * th + rng.uniform(0.2, 0.8) * th)
        crack_pts.append(random_crack(rng, start, rng.uniform(0.4, 1.0) * tw, 6))
    cracks = wrap_lines(cracks, crack_pts, 1.0, 2, size)
    alb = lerp(alb, col((40, 34, 28)), cracks * 0.85)
    height = 0.15 + 0.75 * bevel + 0.04 * mott - 0.5 * cracks - 0.05 * grime
    rough = np.where(mask > 0.5, gloss, 0.92).astype(np.float32)
    rough = np.clip(rough + 0.45 * grime + 0.3 * stains + 0.3 * cracks, 0, 1)
    return alb, normalize(height), rough


# ----------------------------------------------------------------- materials

def floor_tiles(size, rng):
    return make_tiles(size, rng, 8, 8, (196, 192, 178), (122, 128, 118), (70, 64, 55),
                      checker=True, stagger=False, gloss=0.28, crack_tiles=10) + (0.0, 6.0)


def wainscot_tiles(size, rng):
    return make_tiles(size, rng, 8, 16, (120, 150, 132), (120, 150, 132), (85, 82, 72),
                      checker=False, stagger=True, gloss=0.18, crack_tiles=6) + (0.0, 5.0)


def wall_paint(size, rng):
    plaster = col((178, 170, 152)) * (0.85 + 0.25 * fbm(size, 16, 6, rng))[..., None]
    paint = col((150, 168, 146)) * (0.9 + 0.12 * fbm(size, 8, 5, rng))[..., None]
    peel_n = fbm(size, 4, 7, rng, persistence=0.55)
    peel = smoothstep(0.66, 0.68, peel_n)          # exposed plaster
    rim = smoothstep(0.62, 0.66, peel_n) * (1 - peel)  # lifted paint edge
    alb = lerp(paint, plaster, peel)
    alb = lerp(alb, alb * 1.15, rim * 0.6)
    st = streaks(size, rng)
    alb = lerp(alb, alb * col((150, 120, 80)) * 1.4, st * 0.6)
    grime = grime_layer(size, rng, 4, 6, 0.35, 0.95)
    alb = lerp(alb, alb * 0.55, grime * 0.6)
    mold = smoothstep(0.7, 0.95, fbm(size, 16, 6, rng)) * grime
    alb = lerp(alb, col((40, 48, 30)), mold * 0.7)
    height = 0.6 - 0.25 * peel + 0.2 * rim + 0.08 * fbm(size, 64, 4, rng)
    rough = np.clip(0.55 + 0.35 * peel + 0.25 * grime + 0.1 * st, 0, 1)
    return alb, normalize(height), rough, 0.0, 3.0


def concrete(size, rng):
    base = fbm(size, 8, 7, rng)
    alb = col((128, 124, 118)) * (0.75 + 0.4 * base)[..., None]
    pits_n = tile_noise(size, 256, rng, cv2.INTER_NEAREST)
    pits = (pits_n > 0.985).astype(np.float32)
    pits = _wrap_blur(pits, 1.2) * 3
    stains = smoothstep(0.55, 0.9, fbm(size, 4, 6, rng))
    alb = lerp(alb, alb * col((110, 95, 70)) * 1.5, stains * 0.6)
    alb = lerp(alb, alb * 0.4, np.clip(pits, 0, 1))
    st = streaks(size, rng, 32)
    alb = lerp(alb, alb * 0.6, st * 0.5)
    height = 0.5 + 0.3 * base + 0.2 * fbm(size, 128, 3, rng) - 0.6 * np.clip(pits, 0, 1)
    rough = np.clip(0.82 + 0.1 * stains + 0.08 * base, 0, 1)
    return alb, normalize(height), rough, 0.0, 3.0


def rusty_metal(size, rng):
    paint = col((198, 196, 186)) * (0.92 + 0.1 * fbm(size, 16, 4, rng))[..., None]
    steel = col((140, 140, 142)) * (0.85 + 0.2 * fbm(size, 128, 3, rng))[..., None]
    rust_n = fbm(size, 4, 7, rng, persistence=0.6)
    rust = smoothstep(0.6, 0.8, rust_n)
    bare = smoothstep(0.54, 0.6, rust_n) * (1 - rust)
    rcol = lerp(col((120, 58, 24)), col((70, 34, 18)), fbm(size, 32, 5, rng))
    rcol = lerp(rcol, col((170, 95, 40)), smoothstep(0.6, 1, fbm(size, 64, 4, rng)) * 0.7)
    alb = lerp(paint, steel, bare)
    alb = lerp(alb, rcol, rust)
    st = streaks(size, rng)
    alb = lerp(alb, col((110, 60, 30)), st * 0.35 * (1 - rust))
    grime = grime_layer(size, rng, 8, 5, 0.5, 0.95)
    alb = lerp(alb, alb * 0.6, grime * 0.5)
    height = 0.6 - 0.15 * bare + 0.15 * rust * fbm(size, 128, 3, rng) - 0.1 * rust
    rough = np.clip(0.4 * (1 - rust) * (1 - bare) + 0.3 * bare + 0.92 * rust + 0.2 * grime, 0, 1)
    metal = np.clip(bare * 1.0 + (1 - rust) * (1 - bare) * 0.0, 0, 1)
    return alb, normalize(height), rough, metal, 4.0


def old_wood(size, rng):
    # grain runs along X (UV u). Rings: sine of distorted coordinate.
    ys, xs = np.mgrid[0:size, 0:size].astype(np.float32)
    warp = fbm(size, 4, 5, rng, aniso=(1, 4))
    fine = fbm(size, 64, 3, rng, aniso=(1, 16))
    rings = 0.5 + 0.5 * np.sin((ys / size * 2 * np.pi * 14) + warp * 12)
    grain = smoothstep(0.2, 1.0, rings) * 0.6 + fine * 0.4
    dark, light = col((52, 34, 22)), col((112, 78, 48))
    alb = lerp(dark, light, grain)
    # worn darker varnish + grime
    grime = grime_layer(size, rng, 4, 6, 0.4, 0.95)
    alb = lerp(alb, alb * 0.5, grime * 0.6)
    scratches = np.zeros((size, size), np.float32)
    pts = []
    for _ in range(40):
        x0, y0 = rng.uniform(0, size, 2)
        a = rng.normal(0, 0.25)
        L = rng.uniform(30, 160)
        pts.append([(x0, y0), (x0 + L * np.cos(a), y0 + L * np.sin(a))])
    scratches = wrap_lines(scratches, pts, 1.0, 1, size)
    alb = lerp(alb, alb * 1.6, scratches * 0.5)
    height = 0.5 + 0.25 * grain + 0.1 * fine - 0.2 * scratches
    rough = np.clip(0.55 + 0.25 * grime + 0.15 * (1 - grain) + 0.15 * scratches, 0, 1)
    return alb, normalize(height), rough, 0.0, 3.0

def stained_fabric(size, rng):
    """Vinyl/cloth mattress cover with quilted stitch grid and old stains."""
    ys, xs = np.mgrid[0:size, 0:size].astype(np.float32)
    weave = 0.5 + 0.25 * np.sin(xs * 2 * np.pi / 4) + 0.25 * np.sin(ys * 2 * np.pi / 4)
    cell = size / 4
    dx = np.minimum(xs % cell, cell - xs % cell)
    dy = np.minimum(ys % cell, cell - ys % cell)
    seam = np.maximum(smoothstep(4, 0, dx), smoothstep(4, 0, dy))
    puff = np.sin(np.pi * (xs % cell) / cell) * np.sin(np.pi * (ys % cell) / cell)
    base = col((150, 160, 162)) * (0.9 + 0.1 * weave + 0.08 * fbm(size, 8, 5, rng))[..., None]
    stains = smoothstep(0.6, 0.85, fbm(size, 4, 7, rng))
    rings = smoothstep(0.58, 0.6, fbm(size, 4, 7, rng)) * (1 - stains)
    blood = smoothstep(0.75, 0.9, fbm(size, 8, 6, rng))
    alb = lerp(base, base * col((150, 120, 70)) * 1.5, stains * 0.7)
    alb = lerp(alb, alb * 0.7, rings * 0.6)
    alb = lerp(alb, col((60, 18, 14)), blood * 0.8)
    alb = lerp(alb, alb * 0.6, seam * 0.7)
    grime = grime_layer(size, rng, 4, 6)
    alb = lerp(alb, alb * 0.6, grime * 0.5)
    height = 0.3 + 0.6 * puff - 0.4 * seam + 0.05 * weave
    rough = np.clip(0.7 + 0.15 * stains - 0.25 * blood + 0.1 * grime, 0, 1)
    return alb, normalize(height), rough, 0.0, 3.0


MATERIALS = {
    "floor_tiles": floor_tiles,
    "wainscot_tiles": wainscot_tiles,
    "wall_paint": wall_paint,
    "concrete": concrete,
    "rusty_metal": rusty_metal,
    "old_wood": old_wood,
    "stained_fabric": stained_fabric,
}


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=os.path.join(here, "out"))
    ap.add_argument("--size", type=int, default=1024)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--only", default="")
    a = ap.parse_args()
    names = [n for n in a.only.split(",") if n] or list(MATERIALS)
    for i, name in enumerate(names):
        t0 = time.time()
        rng = np.random.default_rng(a.seed * 1000 + i)
        alb, height, rough, metal, nstr = MATERIALS[name](a.size, rng)
        metal_mask = metal if isinstance(metal, np.ndarray) else None
        build_pbr(to_u8(alb), os.path.join(a.out, name), normal_strength=nstr,
                  height=height, roughness=rough.astype(np.float32),
                  metal=0.0 if metal_mask is not None else metal, metal_mask=metal_mask)
        print(f"{name:15s} {time.time() - t0:5.1f}s -> {a.out}/{name}_*.png")


if __name__ == "__main__":
    main()
