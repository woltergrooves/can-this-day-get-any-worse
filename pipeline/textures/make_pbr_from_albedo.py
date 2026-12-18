#!/usr/bin/env python3
"""Derive a glTF-ready PBR set from a single albedo image.

Outputs (next to --out prefix):
  <prefix>_albedo.png   (optionally made seamless / resized)
  <prefix>_normal.png   tangent-space, OpenGL convention (+Y up) = what glTF expects
  <prefix>_orm.png      R = ambient occlusion, G = roughness, B = metallic (glTF packing)
  <prefix>_height.png   the height map used (handy for parallax / displacement)

Everything heavy is done with OpenCV (C++), with wrap-around borders so a
tileable input stays tileable.

Usage:
  python3 make_pbr_from_albedo.py in.png --out out/dir/name [--seamless] [--size 1024]
        [--normal-strength 4] [--rough-base 0.75] [--rough-range 0.25]
        [--metal 0.0 | --metal-mask mask.png] [--height height.png] [--invert-height]
"""
import argparse
import os
import sys

import cv2
import numpy as np


def _wrap_blur(img, sigma):
    """Gaussian blur with toroidal (wrap) borders, keeps tileability."""
    if sigma <= 0:
        return img
    pad = int(min(max(3, sigma * 3), min(img.shape[:2]) // 2 - 1))
    p = cv2.copyMakeBorder(img, pad, pad, pad, pad, cv2.BORDER_WRAP)
    p = cv2.GaussianBlur(p, (0, 0), sigma)
    return p[pad:-pad, pad:-pad]


def make_seamless(img, blend=0.25):
    """Classic offset-and-crossfade: blend the image with a half-shifted copy so
    the original edge seams are hidden; the shifted copy's seams sit in the
    centre where the original has full weight."""
    h, w = img.shape[:2]
    shifted = np.roll(np.roll(img, h // 2, axis=0), w // 2, axis=1)
    ys = np.linspace(-1, 1, h, dtype=np.float32)
    xs = np.linspace(-1, 1, w, dtype=np.float32)
    # weight of original: 1 in the middle, 0 at the borders
    wy = np.clip((1 - np.abs(ys)) / blend, 0, 1)
    wx = np.clip((1 - np.abs(xs)) / blend, 0, 1)
    wgt = np.minimum.outer(wy, wx)
    wgt = wgt * wgt * (3 - 2 * wgt)  # smoothstep
    if img.ndim == 3:
        wgt = wgt[..., None]
    out = img.astype(np.float32) * wgt + shifted.astype(np.float32) * (1 - wgt)
    return out.astype(img.dtype)


def height_from_albedo(albedo_f, invert=False):
    """Luminance -> height, with large-scale shading removed (high-pass) so
    lighting gradients in AI/photo albedos don't become fake slopes."""
    lum = cv2.cvtColor(albedo_f, cv2.COLOR_BGR2GRAY)
    low = _wrap_blur(lum, max(lum.shape) / 16)
    hp = lum - low
    hp = (hp - hp.min()) / max(1e-6, hp.max() - hp.min())
    h = 0.75 * hp + 0.25 * lum
    if invert:
        h = 1 - h
    return h.astype(np.float32)


def normal_from_height(height, strength=4.0):
    """Sobel on a slightly blurred height map (wrap borders). OpenGL convention."""
    h = _wrap_blur(height, 0.8)
    p = cv2.copyMakeBorder(h, 2, 2, 2, 2, cv2.BORDER_WRAP)
    dx = cv2.Sobel(p, cv2.CV_32F, 1, 0, ksize=3)[2:-2, 2:-2]
    dy = cv2.Sobel(p, cv2.CV_32F, 0, 1, ksize=3)[2:-2, 2:-2]
    # scale strength with resolution so 512 and 2048 look alike
    s = strength * (h.shape[1] / 1024.0)
    nx = -dx * s
    ny = dy * s  # image rows go down, OpenGL green points up
    nz = np.ones_like(h)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)
    n = np.dstack([nx * inv, ny * inv, nz * inv])
    rgb = (n * 0.5 + 0.5)
    return (np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8)  # RGB order


def ao_from_height(height, radius_frac=1 / 48, strength=2.2):
    """Cheap cavity AO: how far below its neighbourhood each texel sits."""
    r = max(1.0, height.shape[1] * radius_frac)
    ao = np.ones_like(height)
    for mul, wgt in ((0.5, 0.5), (1.0, 0.35), (3.0, 0.15)):
        diff = _wrap_blur(height, r * mul) - height
        ao -= np.clip(diff * strength, 0, 1) * wgt * 2
    return np.clip(ao, 0.15, 1.0)


def roughness_from_albedo(albedo_f, height, base=0.75, rng=0.25):
    """Darker / dirtier / lower areas are rougher; bright clean areas a bit glossier."""
    lum = cv2.cvtColor(albedo_f, cv2.COLOR_BGR2GRAY)
    lum_n = (lum - lum.mean()) / max(1e-6, lum.std())
    h_n = (height - height.mean()) / max(1e-6, height.std())
    r = base - rng * 0.5 * (0.6 * lum_n + 0.4 * h_n) / 2.0
    return np.clip(r, 0.04, 1.0).astype(np.float32)


def build_pbr(albedo_bgr_u8, out_prefix, *, seamless=False, size=None,
              normal_strength=4.0, rough_base=0.75, rough_range=0.25,
              metal=0.0, metal_mask=None, height=None, roughness=None,
              invert_height=False, write_height=True):
    """Library entry point (also used by procedural_textures.py).
    albedo_bgr_u8: HxWx3 uint8 BGR. height/roughness/metal_mask: optional float32 0..1."""
    img = albedo_bgr_u8
    if size:
        img = cv2.resize(img, (size, size), interpolation=cv2.INTER_AREA)
    if seamless:
        img = make_seamless(img)
    alb = img.astype(np.float32) / 255.0

    def fit(a):
        if a is None:
            return None
        if a.shape[:2] != img.shape[:2]:
            a = cv2.resize(a, (img.shape[1], img.shape[0]), interpolation=cv2.INTER_AREA)
        if seamless:
            a = make_seamless(a)
        return a.astype(np.float32)

    height = fit(height)
    if height is None:
        height = height_from_albedo(alb, invert_height)
    roughness = fit(roughness)
    if roughness is None:
        roughness = roughness_from_albedo(alb, height, rough_base, rough_range)
    metal_mask = fit(metal_mask)
    metallic = metal_mask if metal_mask is not None else np.full_like(height, float(metal))

    normal_rgb = normal_from_height(height, normal_strength)
    ao = ao_from_height(height)
    orm = np.dstack([ao, roughness, metallic])  # R,G,B
    orm_u8 = (np.clip(orm, 0, 1) * 255 + 0.5).astype(np.uint8)

    d = os.path.dirname(out_prefix)
    if d:
        os.makedirs(d, exist_ok=True)
    paths = {
        "albedo": out_prefix + "_albedo.png",
        "normal": out_prefix + "_normal.png",
        "orm": out_prefix + "_orm.png",
    }
    cv2.imwrite(paths["albedo"], img)
    cv2.imwrite(paths["normal"], cv2.cvtColor(normal_rgb, cv2.COLOR_RGB2BGR))
    cv2.imwrite(paths["orm"], cv2.cvtColor(orm_u8, cv2.COLOR_RGB2BGR))
    if write_height:
        paths["height"] = out_prefix + "_height.png"
        cv2.imwrite(paths["height"], (np.clip(height, 0, 1) * 65535).astype(np.uint16))
    return paths


def _read_gray(path):
    a = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if a is None:
        sys.exit(f"cannot read {path}")
    if a.ndim == 3:
        a = cv2.cvtColor(a[..., :3], cv2.COLOR_BGR2GRAY)
    return a.astype(np.float32) / (65535.0 if a.dtype == np.uint16 else 255.0)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("albedo")
    ap.add_argument("--out", help="output prefix (default: input path without extension)")
    ap.add_argument("--seamless", action="store_true", help="make tileable via offset crossfade")
    ap.add_argument("--size", type=int, help="resize to SIZE x SIZE first")
    ap.add_argument("--normal-strength", type=float, default=4.0)
    ap.add_argument("--rough-base", type=float, default=0.75)
    ap.add_argument("--rough-range", type=float, default=0.25)
    ap.add_argument("--metal", type=float, default=0.0, help="constant metallic 0..1")
    ap.add_argument("--metal-mask", help="grayscale image, white = metal")
    ap.add_argument("--height", help="use this height map instead of deriving from luminance")
    ap.add_argument("--invert-height", action="store_true", help="dark = high (e.g. dark grout is low by default)")
    a = ap.parse_args()

    img = cv2.imread(a.albedo, cv2.IMREAD_COLOR)
    if img is None:
        sys.exit(f"cannot read {a.albedo}")
    out = a.out or os.path.splitext(a.albedo)[0]
    paths = build_pbr(
        img, out, seamless=a.seamless, size=a.size, normal_strength=a.normal_strength,
        rough_base=a.rough_base, rough_range=a.rough_range, metal=a.metal,
        metal_mask=_read_gray(a.metal_mask) if a.metal_mask else None,
        height=_read_gray(a.height) if a.height else None, invert_height=a.invert_height)
    for k, v in paths.items():
        print(f"{k:7s} {v}")


if __name__ == "__main__":
    main()
