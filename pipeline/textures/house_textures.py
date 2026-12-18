#!/usr/bin/env python3
"""Tileable PBR sets for the suburban house level (clean-but-lived-in, not grimy).

python3 house_textures.py [--out DIR] [--size 1024] [--only a,b]
Writes <name>_{albedo,normal,orm,height}.png via make_pbr_from_albedo.build_pbr.
"""
import argparse
import os
import sys
import time

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_pbr_from_albedo import build_pbr, _wrap_blur  # noqa: E402
from procedural_textures import (col, fbm, grime_layer, lerp, normalize, smoothstep,  # noqa: E402
                                 tile_grid, tile_noise, to_u8, wrap_lines)


def _grid(size):
    ys, xs = np.mgrid[0:size, 0:size].astype(np.float32)
    return ys, xs


def mottle(size, rng, base=8, amt=0.08):
    return (1 - amt / 2 + amt * fbm(size, base, 6, rng))[..., None]


# ------------------------------------------------------------------ interior
def int_paint(size, rng):
    alb = col((222, 214, 198)) * mottle(size, rng, 4, 0.06)
    roller = fbm(size, 256, 2, rng) * 0.5 + fbm(size, 64, 3, rng) * 0.5
    smudge = smoothstep(0.7, 0.95, fbm(size, 4, 6, rng))
    alb = lerp(alb, alb * 0.9, smudge * 0.5)
    return alb, normalize(roller), np.clip(0.8 + 0.1 * roller, 0, 1), 0.0, 0.35


def ceiling_paint(size, rng):
    alb = col((232, 230, 224)) * mottle(size, rng, 4, 0.04)
    h = fbm(size, 128, 3, rng)
    return alb, h, np.full((size, size), 0.9, np.float32), 0.0, 0.25


def wood_floor(size, rng):
    ys, xs = _grid(size)
    n_pl = 8
    pw = size / n_pl
    row = np.floor(ys / pw)
    off = (rng.random(n_pl) * size).astype(np.float32)
    xx = (xs + off[row.astype(int)]) % size
    plank_len = size / 2
    seg = np.floor(xx / plank_len)
    pid = (row * 4 + seg).astype(int)
    tint = rng.normal(0, 0.06, 64).astype(np.float32)
    lx = xx % plank_len
    ly = ys - row * pw
    edge = np.minimum(np.minimum(lx, plank_len - lx), np.minimum(ly, pw - ly))
    gap = smoothstep(0.5, 2.5, edge)
    warp = fbm(size, 8, 5, rng, aniso=(1, 8))
    grain = 0.5 + 0.5 * np.sin(ys / size * 2 * np.pi * 60 + warp * 20 + pid[..., ] * 1.7)
    fine = fbm(size, 128, 3, rng, aniso=(1, 16))
    light, dark = col((176, 128, 82)), col((112, 74, 44))
    alb = lerp(dark, light, 0.55 * grain + 0.45 * fine)
    alb = alb * (1 + tint[pid % 64])[..., None]
    alb = lerp(col((40, 28, 18)), alb, gap)
    wear = smoothstep(0.6, 0.9, fbm(size, 4, 6, rng))
    alb = lerp(alb, alb * 1.12, wear * 0.4)
    h = 0.2 + 0.7 * gap + 0.08 * grain
    rough = np.clip(0.42 + 0.2 * fine + 0.2 * wear + 0.3 * (1 - gap), 0, 1)
    return alb, normalize(h), rough, 0.0, 3.0


def kitchen_tiles(size, rng):
    mask, tid, bevel, _ = tile_grid(size, 4, 4, max(3, size // 256), rng)
    tint = rng.normal(0, 0.02, 16).astype(np.float32)
    stone = col((196, 192, 184)) * mottle(size, rng, 32, 0.12)
    alb = stone + tint[tid][..., None]
    alb = lerp(col((120, 116, 108)), alb, mask)
    dirt = grime_layer(size, rng, 4, 6, 0.6, 0.95)
    alb = lerp(alb, alb * 0.85, dirt * 0.4)
    h = 0.15 + 0.8 * bevel + 0.03 * fbm(size, 64, 3, rng)
    rough = np.where(mask > 0.5, 0.3, 0.85).astype(np.float32) + 0.2 * dirt
    return alb, normalize(h), np.clip(rough, 0, 1), 0.0, 4.0


def backsplash(size, rng):  # small white subway tiles
    mask, tid, bevel, _ = tile_grid(size, 4, 12, max(3, size // 300), rng, stagger=True)
    alb = col((235, 236, 232)) * mottle(size, rng, 16, 0.04)
    alb = lerp(col((170, 168, 160)), alb, mask)
    h = 0.1 + 0.85 * bevel
    rough = np.where(mask > 0.5, 0.12, 0.85).astype(np.float32)
    return alb, normalize(h), rough, 0.0, 5.0


def cabinet(size, rng):
    alb = col((214, 210, 198)) * mottle(size, rng, 8, 0.05)
    h = fbm(size, 64, 3, rng, aniso=(1, 8))
    return alb, h, np.clip(0.38 + 0.1 * h, 0, 1), 0.0, 0.3


def front_door_paint(size, rng):
    alb = col((34, 52, 44)) * mottle(size, rng, 8, 0.1)
    scuff = smoothstep(0.75, 0.95, fbm(size, 16, 6, rng))
    alb = lerp(alb, col((80, 84, 78)), scuff * 0.4)
    h = fbm(size, 64, 3, rng, aniso=(8, 1))
    return alb, h, np.clip(0.32 + 0.3 * scuff, 0, 1), 0.0, 1.0


def counter(size, rng):  # dark speckled granite-look laminate
    base = col((52, 50, 48)) * mottle(size, rng, 16, 0.3)
    sp = tile_noise(size, 512, rng, cv2.INTER_NEAREST)
    alb = lerp(base, col((150, 140, 128)), (sp > 0.93).astype(np.float32) * 0.8)
    alb = lerp(alb, col((15, 15, 15)), (sp < 0.06).astype(np.float32) * 0.7)
    h = fbm(size, 128, 2, rng) * 0.3
    return alb, h, np.clip(0.22 + 0.1 * fbm(size, 8, 4, rng), 0, 1), 0.0, 0.6


def steel(size, rng):  # brushed stainless
    brush = fbm(size, 512, 2, rng, aniso=(64, 1))
    alb = col((190, 192, 194)) * (0.92 + 0.12 * brush)[..., None]
    smear = smoothstep(0.65, 0.95, fbm(size, 4, 6, rng))
    rough = np.clip(0.28 + 0.12 * brush + 0.15 * smear, 0, 1)
    return alb, brush * 0.2, rough, np.ones((size, size), np.float32), 1.0


def plastic_black(size, rng):
    alb = col((18, 18, 20)) * mottle(size, rng, 64, 0.1)
    h = fbm(size, 256, 2, rng)
    return alb, h * 0.3, np.clip(0.35 + 0.1 * h, 0, 1), 0.0, 1.0


def sofa_fabric(size, rng):
    ys, xs = _grid(size)
    weave = 0.5 + 0.25 * np.sin(xs * np.pi / 2) * np.sin(ys * np.pi / 2) + 0.25 * fbm(size, 256, 2, rng)
    alb = col((68, 78, 82)) * (0.8 + 0.3 * weave)[..., None] * mottle(size, rng, 8, 0.12)
    wear = smoothstep(0.65, 0.9, fbm(size, 4, 6, rng))
    alb = lerp(alb, alb * 1.15, wear * 0.4)
    return alb, normalize(weave), np.clip(0.9 - 0.1 * wear, 0, 1), 0.0, 2.0


def rug(size, rng):
    ys, xs = _grid(size)
    pile = fbm(size, 512, 2, rng)
    pattern = 0.5 + 0.5 * np.sin(ys / size * 2 * np.pi * 16 + 2 * np.sin(xs / size * 2 * np.pi * 4))
    alb = lerp(col((96, 44, 36)), col((120, 92, 70)), smoothstep(0.4, 0.8, pattern) * 0.7)
    alb = alb * (0.8 + 0.3 * pile)[..., None]
    return alb, normalize(pile), np.full((size, size), 0.95, np.float32), 0.0, 2.0


# ------------------------------------------------------------------ exterior
def brick(size, rng):
    mask, tid, bevel, _ = tile_grid(size, 4, 12, max(4, size // 110), rng, stagger=True)
    n = 48
    tint = (rng.normal(0, 1, (n, 1)) * np.array([[0.06, 0.035, 0.025]])).astype(np.float32)
    dark = (rng.random(n) < 0.15).astype(np.float32) * -0.15
    b = col((128, 62, 44)) + tint[tid % n] + dark[tid % n][..., None]
    b = b * mottle(size, rng, 64, 0.3)
    mortar = col((150, 144, 132)) * mottle(size, rng, 128, 0.2)
    alb = lerp(mortar, b, mask)
    st = smoothstep(0.6, 0.95, fbm(size, 4, 6, rng))
    alb = lerp(alb, alb * 0.7, st * 0.4)
    h = 0.1 + 0.6 * bevel + 0.25 * fbm(size, 128, 3, rng) * mask
    rough = np.clip(0.85 + 0.1 * (1 - mask), 0, 1)
    return alb, normalize(h), rough, 0.0, 5.0


def roof_tiles(size, rng):
    ys, xs = _grid(size)
    rows, cols = 8, 6
    rh, cw = size / rows, size / cols
    r = np.floor(ys / rh)
    xx = (xs + (r % 2) * cw / 2) % size
    ly = (ys - r * rh) / rh
    c = np.floor(xx / cw)
    lx = (xx - c * cw) / cw
    curve = np.sin(lx * np.pi) ** 0.5
    h = ly * 0.7 + 0.3 * curve
    tid = (r * cols + c).astype(int)
    tint = rng.normal(0, 0.05, 64).astype(np.float32)
    alb = col((62, 60, 60)) * (1 + tint[tid % 64])[..., None] * mottle(size, rng, 32, 0.25)
    alb = alb * (0.75 + 0.35 * ly)[..., None]
    moss = smoothstep(0.65, 0.9, fbm(size, 8, 6, rng)) * (1 - ly)
    alb = lerp(alb, col((60, 70, 40)), moss * 0.6)
    return alb, normalize(h), np.clip(0.8 + 0.1 * moss, 0, 1), 0.0, 5.0


def grass(size, rng):
    base = lerp(col((38, 58, 24)), col((70, 88, 38)), fbm(size, 8, 6, rng))
    blades = np.zeros((size, size), np.float32)
    pts = []
    for _ in range(9000):
        x, y = rng.uniform(0, size, 2)
        a = rng.normal(-np.pi / 2, 0.5)
        ln = rng.uniform(6, 18)
        pts.append([(x, y), (x + ln * np.cos(a), y + ln * np.sin(a))])
    blades = wrap_lines(blades, pts, 1.0, 1, size)
    alb = lerp(base * 0.7, base * 1.3 + col((10, 14, 0)), blades)
    dirt = smoothstep(0.7, 0.9, fbm(size, 8, 6, rng))
    alb = lerp(alb, col((60, 48, 34)), dirt * 0.6)
    h = 0.4 * fbm(size, 32, 4, rng) + 0.6 * blades
    return alb, normalize(h), np.clip(0.85 + 0.1 * dirt, 0, 1), 0.0, 4.0


def pavers(size, rng):
    mask, tid, bevel, _ = tile_grid(size, 5, 10, max(3, size // 200), rng, stagger=True)
    tint = rng.normal(0, 0.05, 64).astype(np.float32)
    alb = col((140, 136, 128)) * (1 + tint[tid % 64])[..., None] * mottle(size, rng, 64, 0.3)
    alb = lerp(col((70, 66, 58)), alb, mask)
    st = smoothstep(0.6, 0.9, fbm(size, 4, 6, rng))
    alb = lerp(alb, alb * 0.75, st * 0.5)
    h = 0.1 + 0.8 * bevel + 0.1 * fbm(size, 128, 3, rng)
    return alb, normalize(h), np.clip(0.8 + 0.1 * (1 - mask), 0, 1), 0.0, 4.0


def asphalt(size, rng):
    base = col((44, 44, 46)) * mottle(size, rng, 16, 0.25)
    sp = tile_noise(size, 512, rng, cv2.INTER_NEAREST)
    alb = lerp(base, col((110, 108, 104)), (sp > 0.9).astype(np.float32) * 0.6)
    patch = smoothstep(0.65, 0.7, fbm(size, 4, 6, rng))
    alb = lerp(alb, alb * 0.75, patch * 0.6)
    h = 0.5 * sp + 0.3 * fbm(size, 64, 3, rng)
    return alb, normalize(h), np.clip(0.88 - 0.1 * patch, 0, 1), 0.0, 3.0


def fence_wood(size, rng):
    ys, xs = _grid(size)
    warp = fbm(size, 4, 5, rng, aniso=(4, 1))
    grain = 0.5 + 0.5 * np.sin(xs / size * 2 * np.pi * 24 + warp * 10)
    fine = fbm(size, 128, 3, rng, aniso=(16, 1))
    alb = lerp(col((70, 52, 36)), col((128, 104, 78)), 0.5 * grain + 0.5 * fine)
    weather = smoothstep(0.5, 0.9, fbm(size, 4, 6, rng))
    alb = lerp(alb, col((110, 108, 100)), weather * 0.5)
    h = 0.5 + 0.3 * grain + 0.2 * fine
    return alb, normalize(h), np.clip(0.8 + 0.1 * weather, 0, 1), 0.0, 3.0


def bark(size, rng):
    ys, xs = _grid(size)
    ridges = fbm(size, 16, 6, rng, aniso=(8, 1))
    alb = lerp(col((40, 32, 26)), col((96, 86, 74)), ridges) * mottle(size, rng, 32, 0.3)
    moss = smoothstep(0.7, 0.9, fbm(size, 4, 6, rng))
    alb = lerp(alb, col((58, 70, 36)), moss * 0.5)
    return alb, ridges, np.full((size, size), 0.92, np.float32), 0.0, 6.0


def leaves(size, rng):
    canopy = np.zeros((size, size), np.float32)
    big = np.zeros((size * 3, size * 3), np.float32)
    for _ in range(2600):
        x, y = rng.uniform(size, 2 * size, 2)
        r = rng.uniform(6, 16)
        cv2.ellipse(big, (int(x), int(y)), (int(r), int(r * 0.5)), rng.uniform(0, 180), 0, 360,
                    float(rng.uniform(0.3, 1)), -1, cv2.LINE_AA)
    for i in range(3):
        for j in range(3):
            canopy = np.maximum(canopy, big[i * size:(i + 1) * size, j * size:(j + 1) * size])
    alb = lerp(col((14, 22, 10)), col((52, 74, 30)), canopy) * mottle(size, rng, 8, 0.4)
    return alb, normalize(canopy), np.full((size, size), 0.75, np.float32), 0.0, 6.0


def concrete_clean(size, rng):
    base = fbm(size, 8, 7, rng)
    alb = col((150, 146, 140)) * (0.85 + 0.25 * base)[..., None]
    st = smoothstep(0.6, 0.9, fbm(size, 4, 6, rng))
    alb = lerp(alb, alb * 0.8, st * 0.5)
    return alb, base, np.clip(0.85 + 0.05 * base, 0, 1), 0.0, 3.0


# ------------------------------------------------------------------ car / props
def car_paint(size, rng):
    flakes = tile_noise(size, 512, rng, cv2.INTER_NEAREST)
    alb = col((26, 34, 48)) * (0.95 + 0.1 * flakes)[..., None]
    dirt = smoothstep(0.7, 0.95, fbm(size, 4, 6, rng))
    alb = lerp(alb, col((90, 84, 74)), dirt * 0.08)
    rough = np.clip(0.22 + 0.08 * flakes + 0.3 * dirt, 0, 1)
    metal = np.clip(0.55 + 0.2 * flakes - 0.4 * dirt, 0, 1).astype(np.float32)
    return alb, flakes * 0.05, rough, metal, 0.5


def rubber(size, rng):
    alb = col((24, 24, 24)) * mottle(size, rng, 64, 0.15)
    h = fbm(size, 128, 3, rng)
    return alb, h, np.full((size, size), 0.9, np.float32), 0.0, 2.0


def car_interior(size, rng):
    ys, xs = _grid(size)
    weave = 0.5 + 0.5 * np.sin(xs * np.pi / 3) * np.sin(ys * np.pi / 3)
    alb = col((34, 34, 36)) * (0.85 + 0.25 * weave)[..., None] * mottle(size, rng, 16, 0.1)
    return alb, normalize(weave), np.full((size, size), 0.9, np.float32), 0.0, 2.0


def cardboard(size, rng):
    ys, xs = _grid(size)
    flutes = 0.5 + 0.5 * np.sin(xs / size * 2 * np.pi * 96)
    alb = col((170, 128, 82)) * mottle(size, rng, 16, 0.12) * (0.97 + 0.03 * flutes)[..., None]
    fib = fbm(size, 256, 2, rng)
    return alb, normalize(0.3 * flutes + 0.7 * fib), np.full((size, size), 0.9, np.float32), 0.0, 1.5


def doormat(size, rng):
    bristle = tile_noise(size, 512, rng, cv2.INTER_NEAREST)
    bristle = _wrap_blur(bristle, 0.7)
    alb = col((120, 88, 52)) * (0.7 + 0.5 * bristle)[..., None]
    return alb, normalize(bristle), np.full((size, size), 0.95, np.float32), 0.0, 4.0


def skin_dummy(size, rng):  # unused placeholder to keep API symmetric
    return None


MATERIALS = {
    "int_paint": int_paint, "ceiling_paint": ceiling_paint, "wood_floor": wood_floor,
    "kitchen_tiles": kitchen_tiles, "backsplash": backsplash, "cabinet": cabinet,
    "front_door_paint": front_door_paint, "counter": counter, "steel": steel,
    "plastic_black": plastic_black, "sofa_fabric": sofa_fabric, "rug": rug,
    "brick": brick, "roof_tiles": roof_tiles, "grass": grass, "pavers": pavers,
    "asphalt": asphalt, "fence_wood": fence_wood, "bark": bark, "leaves": leaves,
    "concrete_clean": concrete_clean, "car_paint": car_paint, "rubber": rubber,
    "car_interior": car_interior, "cardboard": cardboard, "doormat": doormat,
}


def make_note(out, size=512, seed=3):
    """Non-tiling paper note with fake handwriting (UV 0..1 on the Note mesh)."""
    rng = np.random.default_rng(seed)
    w, h = size, int(size * 1.414)
    paper = np.ones((h, w, 3), np.float32) * col((236, 230, 214))
    paper *= (0.95 + 0.05 * cv2.resize(rng.random((16, 12)).astype(np.float32), (w, h)))[..., None]
    ink = np.zeros((h, w), np.float32)
    y = int(h * 0.12)
    while y < h * 0.8:
        x = int(w * 0.1)
        xe = int(w * rng.uniform(0.6, 0.9))
        while x < xe:
            wl = int(rng.uniform(15, 60))
            pts = []
            for i in range(0, wl, 3):
                pts.append((x + i, y + int(4 * np.sin(i * rng.uniform(0.6, 1.4)) + rng.normal(0, 1.2))))
            cv2.polylines(ink, [np.array(pts, np.int32)], False, 1.0, 2, cv2.LINE_AA)
            x += wl + int(rng.uniform(8, 14))
        y += int(rng.uniform(32, 40))
    alb = lerp(paper, col((20, 22, 40)), ink * 0.9)
    fold = np.zeros((h, w), np.float32); fold[h // 2 - 1:h // 2 + 1, :] = 1
    build_pbr(to_u8(alb), os.path.join(out, "note"), normal_strength=1.5,
              height=normalize(_wrap_blur(fold, 2) * -1 + ink * 0.2 + 1),
              roughness=np.full((h, w), 0.85, np.float32))


def make_tv_placeholder(out, w=1024, h=576):
    """16:9 placeholder for the TV screen (renderer replaces map/emissiveMap with a VideoTexture)."""
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
    g = np.dstack([0.08 + 0.1 * ys / h, 0.05 + 0.05 * xs / w, 0.04 + 0 * xs]).astype(np.float32)
    img = to_u8(g)
    cv2.putText(img, "VIDEO", (w // 2 - 170, h // 2 + 30), cv2.FONT_HERSHEY_DUPLEX, 3, (200, 200, 200), 4, cv2.LINE_AA)
    cv2.imwrite(os.path.join(out, "tv_screen_albedo.png"), img)
    cv2.imwrite(os.path.join(out, "tv_screen_normal.png"), np.full((8, 8, 3), (255, 128, 128), np.uint8))
    cv2.imwrite(os.path.join(out, "tv_screen_orm.png"), np.dstack([np.full((8, 8), v, np.uint8) for v in (0, 38, 255)]))  # BGR: metal0 rough0.15 ao1


# fine-grained / small-object materials: 512 px is plenty and keeps the glb small
SMALL = {"plastic_black", "rubber", "cardboard", "car_interior", "doormat", "steel", "int_paint",
         "ceiling_paint", "cabinet", "sofa_fabric", "rug", "car_paint", "counter", "leaves", "bark"}


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(here, "out"))
    ap.add_argument("--size", type=int, default=1024)
    ap.add_argument("--seed", type=int, default=11)
    ap.add_argument("--only", default="")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    names = [n for n in a.only.split(",") if n] or list(MATERIALS)
    for i, name in enumerate(names):
        t0 = time.time()
        rng = np.random.default_rng(a.seed * 1000 + i)
        size = min(a.size, 512) if name in SMALL else a.size
        alb, h, rough, metal, nstr = MATERIALS[name](size, rng)
        mm = metal if isinstance(metal, np.ndarray) else None
        build_pbr(to_u8(alb), os.path.join(a.out, name), normal_strength=nstr, height=np.asarray(h, np.float32),
                  roughness=np.asarray(rough, np.float32), metal=0.0 if mm is not None else metal, metal_mask=mm)
        print(f"{name:16s} {time.time() - t0:5.1f}s")
    if not a.only:
        make_note(a.out)
        make_tv_placeholder(a.out)
        print("note, tv_screen")


if __name__ == "__main__":
    main()
