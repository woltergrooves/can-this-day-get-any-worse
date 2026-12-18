#!/usr/bin/env python3
"""PBR sets for the stalker character: skin (MakeHuman UV atlas, non-tiling noise is fine),
fabrics (tileable, box-projected on clothing), hair, shoe leather.

python3 character_textures.py [--out DIR]
"""
import argparse
import os
import sys

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_pbr_from_albedo import build_pbr  # noqa: E402
from procedural_textures import col, fbm, lerp, normalize, smoothstep, tile_noise, to_u8  # noqa: E402


def _g(size):
    return np.mgrid[0:size, 0:size].astype(np.float32)


def skin(size, rng):
    """Pale, slightly sallow skin with blotches, veins hint and pores."""
    base = col((206, 170, 150))
    blotch = fbm(size, 8, 6, rng)
    red = smoothstep(0.55, 0.9, fbm(size, 16, 5, rng))
    alb = base * (0.9 + 0.12 * blotch)[..., None]
    alb = lerp(alb, alb * col((235, 170, 160)) * 1.15, red * 0.35)
    veins = smoothstep(0.48, 0.5, fbm(size, 32, 4, rng)) * smoothstep(0.52, 0.5, fbm(size, 32, 4, rng))
    alb = lerp(alb, alb * col((150, 160, 200)) * 1.3, veins * 0.12)
    pores = tile_noise(size, size, rng, cv2.INTER_NEAREST)
    pores = (pores > 0.93).astype(np.float32)
    pores = cv2.GaussianBlur(pores, (0, 0), 0.6)
    h = 0.6 - 0.3 * pores + 0.1 * fbm(size, 64, 3, rng)
    rough = np.clip(0.55 + 0.15 * blotch + 0.1 * pores, 0, 1)
    return alb, normalize(h), rough, 0.0, 0.3


def wool_suit(size, rng):
    ys, xs = _g(size)
    twill = 0.5 + 0.5 * np.sin((xs + ys) * 2 * np.pi / 6)
    fibre = fbm(size, 256, 2, rng)
    alb = col((24, 25, 30)) * (0.85 + 0.15 * twill + 0.1 * fibre)[..., None]
    pin = (np.abs(((xs / size * 24) % 1) - 0.5) < 0.012).astype(np.float32)  # faint pinstripe
    alb = lerp(alb, col((70, 70, 78)), pin * 0.35)
    return alb, normalize(0.6 * twill + 0.4 * fibre), np.clip(0.7 + 0.08 * fibre, 0, 1), 0.0, 0.6


def cotton_dark(size, rng):
    ys, xs = _g(size)
    knit = 0.5 + 0.5 * np.sin(xs * 2 * np.pi / 4) * np.sin(ys * 2 * np.pi / 8)
    alb = col((30, 31, 33)) * (0.85 + 0.2 * knit)[..., None] * (0.92 + 0.12 * fbm(size, 8, 5, rng))[..., None]
    fade = smoothstep(0.6, 0.9, fbm(size, 4, 6, rng))
    alb = lerp(alb, col((55, 55, 56)), fade * 0.25)
    return alb, normalize(knit), np.full((size, size), 0.92, np.float32), 0.0, 2.0


def denim_dark(size, rng):
    ys, xs = _g(size)
    twill = 0.5 + 0.5 * np.sin((xs * 2 - ys) * 2 * np.pi / 8)
    slub = fbm(size, 64, 3, rng, aniso=(8, 1))
    alb = lerp(col((18, 22, 32)), col((40, 46, 62)), 0.5 * twill + 0.5 * slub)
    return alb, normalize(twill), np.full((size, size), 0.88, np.float32), 0.0, 2.0


def shirt_white(size, rng):
    ys, xs = _g(size)
    weave = 0.5 + 0.25 * np.sin(xs * np.pi / 2) + 0.25 * np.sin(ys * np.pi / 2)
    alb = col((222, 222, 216)) * (0.96 + 0.05 * weave)[..., None] * (0.95 + 0.06 * fbm(size, 8, 4, rng))[..., None]
    return alb, normalize(weave), np.full((size, size), 0.7, np.float32), 0.0, 1.0


def tie_silk(size, rng):
    ys, xs = _g(size)
    stripe = smoothstep(0.45, 0.55, 0.5 + 0.5 * np.sin((xs + ys) * 2 * np.pi / 40))
    alb = lerp(col((28, 10, 14)), col((54, 18, 24)), stripe)
    return alb, stripe * 0.2, np.full((size, size), 0.35, np.float32), 0.0, 0.5


def leather_black(size, rng):
    grain = fbm(size, 128, 3, rng)
    alb = col((14, 13, 13)) * (0.85 + 0.3 * grain)[..., None]
    scuff = smoothstep(0.7, 0.95, fbm(size, 8, 6, rng))
    alb = lerp(alb, col((60, 56, 52)), scuff * 0.3)
    return alb, grain, np.clip(0.3 + 0.2 * grain + 0.3 * scuff, 0, 1), 0.0, 1.5


def hair_dark(size, rng):
    strands = 0.6 * fbm(size, 512, 2, rng, aniso=(1, 128)) + 0.4 * fbm(size, 128, 3, rng, aniso=(1, 32))
    alb = lerp(col((10, 8, 7)), col((40, 32, 26)), strands)
    return alb, strands, np.clip(0.32 + 0.15 * strands, 0, 1), 0.0, 0.5


def suit_front(size, rng):
    """Planar chest decal for the suit: jacket wool + white shirt V + lapel edges + tie.
    UV: u = (x + 0.2) / 0.4 across the chest, v = 0 at 0.45 m below the neck joint, 1 at +0.05 m."""
    alb, h, rough, _m, _n = wool_suit(size, rng)
    ys, xs = _g(size)
    u = xs / size
    v = 1 - ys / size
    x = u * 0.4 - 0.2
    depth = (1 - v) * 0.5 - 0.05           # metres below the neck joint
    half = 0.012 + np.clip(depth, 0, None) * 0.27
    vmask = smoothstep(0.004, 0.0, np.abs(x) - half) * smoothstep(0.31, 0.29, depth)
    lapel = smoothstep(0.022, 0.0, np.abs(np.abs(x) - half)) * smoothstep(0.31, 0.27, depth)
    shirt = col((220, 220, 214)) * (0.95 + 0.05 * fbm(size, 16, 3, rng))[..., None]
    tie_half = 0.017 + np.clip(depth - 0.06, 0, None) * 0.04
    tmask = smoothstep(0.003, 0.0, np.abs(x) - tie_half) * smoothstep(0.03, 0.04, depth) * vmask
    knot = smoothstep(0.003, 0.0, np.abs(x) - 0.02) * smoothstep(0.012, 0.02, depth) * smoothstep(0.06, 0.05, depth)
    tie, _, _, _, _ = tie_silk(size, rng)
    alb = lerp(alb, alb * 0.55, lapel * (1 - vmask) * 0.7)      # lapel shadow line
    alb = lerp(alb, shirt, vmask)
    alb = lerp(alb, tie, np.clip(tmask + knot, 0, 1))
    h = h * (1 - vmask) + vmask * 0.3 + lapel * 0.4
    rough = np.where(vmask > 0.5, 0.7, rough).astype(np.float32)
    rough = np.where(tmask + knot > 0.5, 0.35, rough).astype(np.float32)
    return alb, normalize(h), rough, 0.0, 1.5


SETS = {"skin": (skin, 1024), "wool_suit": (wool_suit, 512), "cotton_dark": (cotton_dark, 512),
        "denim_dark": (denim_dark, 512), "shirt_white": (shirt_white, 512), "tie_silk": (tie_silk, 256),
        "leather_black": (leather_black, 256), "hair_dark": (hair_dark, 512), "suit_front": (suit_front, 512)}


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(here, "out"))
    a = ap.parse_args()
    for i, (name, (fn, size)) in enumerate(SETS.items()):
        rng = np.random.default_rng(500 + i)
        alb, h, rough, metal, ns = fn(size, rng)
        build_pbr(to_u8(alb), os.path.join(a.out, name), normal_strength=ns, height=np.asarray(h, np.float32),
                  roughness=np.asarray(rough, np.float32), metal=metal)
        print(name)


if __name__ == "__main__":
    main()
