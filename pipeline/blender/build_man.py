#!/usr/bin/env python3
"""The stalker ("the man"): almost-normal adult male that is just *off*.

    python3 pipeline/blender/build_man.py [--preview]

Outputs web/public/assets/man_casual.glb, man_suit.glb (+ pipeline/preview_man.png, preview_man_dark.png)

Base: MakeHuman hm08 CC0 base mesh + macro/measure targets + CC0 expression units, skinned to the
MPFB2 'mixamo' rig (mixamorig:* bones). Data via sparse clone of makehumancommunity/mpfb2 -> vendor/.

What makes him wrong:
  * ~1.95 m, very thin, upper/lower arms + fingers a few cm too long (fingertips past mid-thigh),
    long thin neck, slightly narrow long head.
  * waxy, almost poreless pale skin; deep-set dark eyes (near-black iris, grey sclera) behind a
    glossy cornea shell so they catch light; painted brows, darkened sockets, bloodless lips.
  * slicked, side-parted short hair shell (part on his left).
  * suit: immaculate (pressed trouser creases, jacket with real thickness, geometric lapels,
    tie with knot, white shirt with collar band and cuffs showing). casual: loose dark sweater with
    fold detail, dark trousers.
Morph targets (glTF): smile (too wide, closed lips), smile_teeth, mouth_open_slight, eyes_wide.
Animations (hand-keyed, mixamorig): idle_breathe (very subtle, loops), wave (slow, polite).
Faces +Z in glTF; rest pose = standing, arms down. Root node "Man".
"""
import argparse
import gzip
import json
import math
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy  # noqa: E402
import bmesh  # noqa: E402
import cv2  # noqa: E402
import numpy as np  # noqa: E402
from mathutils import Matrix, Quaternion, Vector, bvhtree, kdtree  # noqa: E402

import lib  # noqa: E402
from lib import MATS, flat, link, pbr  # noqa: E402

VENDOR = os.path.join(lib.PIPE, "vendor", "mpfb2")
DATA = os.path.join(VENDOR, "src", "mpfb", "data")
SPARSE = ["/src/mpfb/data/3dobjs/*", "/src/mpfb/data/targets/macrodetails/*",
          "/src/mpfb/data/targets/arms/*", "/src/mpfb/data/targets/hands/*", "/src/mpfb/data/targets/neck/*",
          "/src/mpfb/data/targets/head/*", "/src/mpfb/data/targets/torso/*",
          "/src/mpfb/data/targets/expression/units/caucasian/*",
          "/src/mpfb/data/rigs/standard/rig.mixamo.json", "/src/mpfb/data/rigs/standard/weights.mixamo.json"]

MACRO = {"age": 0.62, "weight": 0.08, "height": 0.62}
DETAIL = [  # (target, weight): proportions that are just off
    ("arms/measure-upperarm-length-incr", 0.8), ("arms/measure-lowerarm-length-incr", 0.9),
    ("hands/l-hand-fingers-length-incr", 0.7), ("hands/r-hand-fingers-length-incr", 0.7),
    ("hands/l-hand-scale-incr", 0.25), ("hands/r-hand-scale-incr", 0.25),
    ("neck/measure-neck-height-incr", 0.7), ("neck/measure-neck-circ-decr", 0.5),
    ("head/head-scale-horiz-decr", 0.25), ("head/head-oval", 0.4), ("head/head-fat-decr", 0.5),
    ("torso/measure-waist-circ-decr", 0.4), ("arms/l-upperarm-fat-decr", 0.5), ("arms/r-upperarm-fat-decr", 0.5),
]
EXPR = "expression/units/caucasian/"
SHAPES = {
    "smile": [("mouth-corner-puller", 1.0), ("mouth-retraction", 0.7), ("mouth-compression", 0.35)],
    "smile_teeth": [("mouth-corner-puller", 1.0), ("mouth-retraction", 0.75), ("mouth-parling", 0.9),
                    ("mouth-upward-retraction", 0.45), ("mouth-depression-retraction", 0.25)],
    "mouth_open_slight": [("mouth-open", 0.3), ("mouth-parling", 0.3)],
    "eyes_wide": [("eye-left-opened-up", 0.8), ("eye-right-opened-up", 0.8)],
}


def ensure_vendor():
    if not os.path.exists(os.path.join(DATA, "3dobjs", "base.obj")):
        os.makedirs(os.path.dirname(VENDOR), exist_ok=True)
        subprocess.check_call(["git", "clone", "--depth", "1", "--filter=blob:none", "--sparse",
                               "https://github.com/makehumancommunity/mpfb2", VENDOR])
    if not os.path.exists(os.path.join(DATA, "targets", EXPR, "mouth-open.target.gz")) or \
            not os.path.exists(os.path.join(DATA, "targets", "head")):
        subprocess.check_call(["git", "-C", VENDOR, "sparse-checkout", "set", "--no-cone"] + SPARSE)


# ------------------------------------------------------------------ data
def parse_obj(path):
    V, VT, groups, g = [], [], {}, None
    with open(path) as f:
        for line in f:
            if line.startswith("v "):
                V.append([float(x) for x in line.split()[1:4]])
            elif line.startswith("vt "):
                VT.append([float(x) for x in line.split()[1:3]])
            elif line.startswith("g "):
                g = line.split()[1]
                groups.setdefault(g, [])
            elif line.startswith("f "):
                vs, ts = [], []
                for p in line.split()[1:]:
                    q = p.split("/")
                    vs.append(int(q[0]) - 1)
                    ts.append(int(q[1]) - 1 if len(q) > 1 and q[1] else -1)
                groups[g].append((vs, ts))
    return np.array(V, np.float64), np.array(VT, np.float64), groups


def load_target(rel):
    p = os.path.join(DATA, "targets", rel + ".target.gz")
    idx, d = [], []
    with gzip.open(p, "rt") as f:
        for line in f:
            if line.strip() and not line.startswith("#"):
                s = line.split()
                idx.append(int(s[0]))
                d.append([float(s[1]), float(s[2]), float(s[3])])
    return np.array(idx, np.int64), np.array(d, np.float64).reshape(-1, 3)


def macro_targets(m):
    age, w, hgt = m["age"], m["weight"], m["height"]
    ages = {"young": 1 - (age - 0.5) / 0.5, "old": (age - 0.5) / 0.5}
    ws = {"minweight": (0.5 - w) / 0.5, "averageweight": 1 - (0.5 - w) / 0.5}
    hs = {"maxheight": (hgt - 0.5) / 0.5}
    out = []
    for a, aw in ages.items():
        out.append((f"macrodetails/caucasian-male-{a}", aw))
        for wn, ww in ws.items():
            out.append((f"macrodetails/universal-male-{a}-averagemuscle-{wn}", aw * ww))
            for hn, hw in hs.items():
                out.append((f"macrodetails/height/male-{a}-averagemuscle-{wn}-{hn}", aw * ww * hw))
    return [(n, x) for n, x in out if x > 1e-4]


def obj_to_b(D):
    """MakeHuman (decimetres, Y-up, faces +Z) -> Blender (metres, Z-up, faces -Y)."""
    B = np.empty_like(D)
    B[:, 0], B[:, 1], B[:, 2] = D[:, 0] * 0.1, -D[:, 2] * 0.1, D[:, 1] * 0.1
    return B


# ------------------------------------------------------------------ mesh helpers
def make_mesh(name, faces, B, VT, uv=True):
    used = sorted({i for vs, _ in faces for i in vs})
    g2l = {gi: li for li, gi in enumerate(used)}
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(B[i]) for i in used], [], [[g2l[i] for i in vs] for vs, _ in faces])
    if uv and len(VT):
        layer = me.uv_layers.new(name="UVMap")
        k = 0
        for vs, ts in faces:
            for t in ts:
                layer.data[k].uv = tuple(VT[t]) if t >= 0 else (0, 0)
                k += 1
    me.validate()
    me.update()
    return link(bpy.data.objects.new(name, me)), np.array(used)


def add_weights(ob, l2g, weights):
    g2l = {int(g): l for l, g in enumerate(l2g)}
    for bone, lst in weights.items():
        vg = ob.vertex_groups.get(bone) or ob.vertex_groups.new(name=bone)
        by_w = {}
        for gi, w in lst:
            li = g2l.get(gi)
            if li is not None:
                by_w.setdefault(round(w, 4), []).append(li)
        for w, lis in by_w.items():
            vg.add(lis, w, "REPLACE")


def copy_weights(src, dst):
    """Nearest-vertex weight transfer (src and dst in the same space)."""
    kd = kdtree.KDTree(len(src.data.vertices))
    for v in src.data.vertices:
        kd.insert(v.co, v.index)
    kd.balance()
    names = {g.index: g.name for g in src.vertex_groups}
    for n in names.values():
        if not dst.vertex_groups.get(n):
            dst.vertex_groups.new(name=n)
    for v in dst.data.vertices:
        _co, si, _d = kd.find(v.co)
        for ge in src.data.vertices[si].groups:
            dst.vertex_groups[names[ge.group]].add([v.index], ge.weight, "REPLACE")


def inflate(ob, offsets):
    for v, o in zip(ob.data.vertices, offsets):
        if o:
            v.co += v.normal * o


def dup(ob, name):
    o = ob.copy()
    o.data = ob.data.copy()
    o.name = name
    o.data.name = name
    link(o)
    return o


def delete_faces(ob, pred):
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bm.normal_update()
    kill = [f for f in bm.faces if pred(f.calc_center_median(), f.normal)]
    bmesh.ops.delete(bm, geom=kill, context="FACES")
    bm.to_mesh(ob.data)
    bm.free()
    ob.data.update()


def solidify(ob, t, offset=-1.0, even=True):
    md = ob.modifiers.new("Solidify", "SOLIDIFY")
    md.thickness = t
    md.offset = offset
    md.use_rim = True
    md.use_even_offset = even
    lib.apply_modifiers(ob)


def boxuv(ob, tile):
    bm = bmesh.new(); bm.from_mesh(ob.data); lib.box_uv(bm, tile); bm.to_mesh(ob.data); bm.free()


def bvh_of(ob):
    bm = bmesh.new(); bm.from_mesh(ob.data); bm.normal_update()
    t = bvhtree.BVHTree.FromBMesh(bm)
    bm.free()
    return t


def surf(tree, x, z, y0=-1.0):
    """Ray from the front (-Y) towards +Y; returns (hit point, normal) on a mesh surface."""
    hit, n, _i, _d = tree.ray_cast(Vector((x, y0, z)), Vector((0, 1, 0)))
    return hit, n


def strip_mesh(name, rows, mat, thickness=0.004):
    """rows: list of (left Vector, right Vector) cross-sections -> quad strip, solidified."""
    bm = bmesh.new()
    prev = None
    for l, r in rows:
        cur = (bm.verts.new(l), bm.verts.new(r))
        if prev:
            bm.faces.new((prev[0], prev[1], cur[1], cur[0]))
        prev = cur
    bm.normal_update()
    if sum(f.normal.y for f in bm.faces) > 0:  # make it face the viewer (-Y)
        bmesh.ops.reverse_faces(bm, faces=bm.faces)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me); bm.free()
    me.materials.append(MATS[mat])
    ob = link(bpy.data.objects.new(name, me))
    if thickness:
        solidify(ob, thickness, offset=1.0, even=False)
    boxuv(ob, lib.TILE.get(mat, 0.3))
    ob.data.shade_smooth()
    return ob


# ------------------------------------------------------------------ materials
def build_materials(skin_dir):
    tiles = {"wool_suit": 0.35, "cotton_dark": 0.35, "denim_dark": 0.3, "shirt_white": 0.25,
             "tie_silk": 0.12, "leather_black": 0.2, "hair_dark": 0.12}
    for n, t in tiles.items():
        pbr(n, n, t)
    pbr("skin", "man_skin", 1.0, tex_dir=skin_dir)
    pbr("skin_face", "man_face", 1.0, tex_dir=skin_dir)
    flat("sclera", (0.26, 0.24, 0.22), rough=0.3)
    flat("iris", (0.012, 0.01, 0.01), rough=0.2)
    flat("teeth", (0.72, 0.68, 0.58), rough=0.25)
    flat("mouth", (0.06, 0.02, 0.02), rough=0.6)
    flat("button", (0.02, 0.02, 0.02), rough=0.3)
    for n in ("sclera", "iris"):  # glossy cornea: clear-coat layer (KHR_materials_clearcoat)
        b = MATS[n].node_tree.nodes["Principled BSDF"]
        b.inputs["Coat Weight"].default_value = 1.0
        b.inputs["Coat Roughness"].default_value = 0.02


# ------------------------------------------------------------------ skin texture (UV bake)
def bake_skin(body, eye_c, mouth_c, head_c, lip_w, out_dir, size=2048):
    """Paint the waxy skin in the hm08 UV atlas: rasterise the head triangles with interpolated
    object-space positions and evaluate 3D features (sockets, brows, lips) per texel."""
    me = body.data
    uv = me.uv_layers[0].data
    pos = np.zeros((size, size, 3), np.float32)
    lipm = np.zeros((size, size), np.float32)
    has = np.zeros((size, size), np.float32)
    me.calc_loop_triangles()
    for tri in me.loop_triangles:
        if me.polygons[tri.polygon_index].material_index != 2:
            continue
        P = np.array([[uv[l].uv[0] * size, (1 - uv[l].uv[1]) * size] for l in tri.loops], np.float32)
        X = np.array([me.vertices[v].co for v in tri.vertices], np.float32)
        Lw = np.array([lip_w.get(v, 0.0) for v in tri.vertices], np.float32)
        x0, y0 = np.floor(P.min(0)).astype(int)
        x1, y1 = np.ceil(P.max(0)).astype(int)
        x0, y0 = max(x0, 0), max(y0, 0)
        x1, y1 = min(x1, size - 1), min(y1, size - 1)
        if x1 < x0 or y1 < y0:
            continue
        gx, gy = np.meshgrid(np.arange(x0, x1 + 1) + 0.5, np.arange(y0, y1 + 1) + 0.5)
        v0, v1 = P[1] - P[0], P[2] - P[0]
        den = v0[0] * v1[1] - v1[0] * v0[1]
        if abs(den) < 1e-9:
            continue
        px, py = gx - P[0][0], gy - P[0][1]
        b1 = (px * v1[1] - v1[0] * py) / den
        b2 = (v0[0] * py - px * v0[1]) / den
        b0 = 1 - b1 - b2
        inside = (b0 >= -0.02) & (b1 >= -0.02) & (b2 >= -0.02)
        if not inside.any():
            continue
        p3 = b0[..., None] * X[0] + b1[..., None] * X[1] + b2[..., None] * X[2]
        sl = (slice(y0, y1 + 1), slice(x0, x1 + 1))
        pos[sl][inside] = p3[inside]
        lipm[sl][inside] = (b0 * Lw[0] + b1 * Lw[1] + b2 * Lw[2])[inside]
        has[sl][inside] = 1
    rng = np.random.default_rng(7)

    def noise(cells, s=size):
        g = rng.random((cells, cells)).astype(np.float32)
        return cv2.resize(g, (s, s), interpolation=cv2.INTER_CUBIC)
    alb = np.ones((size, size, 3), np.float32) * (np.array([162, 178, 206], np.float32) / 255)  # BGR pale waxy
    alb *= (0.97 + 0.04 * noise(16))[..., None]
    h = has > 0
    X, Y, Z = pos[..., 0], pos[..., 1], pos[..., 2]
    sock = np.zeros((size, size), np.float32)
    for ec in eye_c:
        d = np.sqrt((X - ec.x) ** 2 + ((Y - ec.y) * 0.6) ** 2 + ((Z - ec.z) * 1.15) ** 2)
        sock = np.maximum(sock, np.clip(1 - (d - 0.012) / 0.022, 0, 1))
    sock *= h
    alb = alb * (1 - 0.45 * sock[..., None]) + sock[..., None] * 0.36 * (np.array([105, 92, 104], np.float32) / 255)
    brow = np.zeros((size, size), np.float32)
    for ec in eye_c:
        s = 1 if ec.x > 0 else -1
        t = np.clip((X * s - (abs(ec.x) - 0.022)) / 0.05, 0, 1)
        zc = ec.z + 0.021 + 0.007 * np.sin(np.pi * np.clip(t * 1.1, 0, 1)) - 0.004 * t
        half = 0.0055 * (1 - 0.55 * t)
        inx = ((X * s) > abs(ec.x) - 0.024) & ((X * s) < abs(ec.x) + 0.03)
        front = Y < head_c.y - 0.04
        brow = np.maximum(brow, np.clip(1 - np.abs(Z - zc) / half, 0, 1) * inx * front)
    strokes = cv2.GaussianBlur(rng.random((size, size)).astype(np.float32), (0, 0), 0.7)
    strokes = (strokes - strokes.mean()) / (strokes.std() + 1e-6)
    brow = np.clip(brow * (0.8 + 0.25 * strokes), 0, 1) * h
    brow = cv2.GaussianBlur(brow, (0, 0), 0.8)
    alb = alb * (1 - 0.85 * brow[..., None]) + brow[..., None] * 0.85 * (np.array([24, 28, 34], np.float32) / 255)
    lips = cv2.GaussianBlur(np.clip(lipm * 1.2, 0, 1) * h, (0, 0), 4)
    alb = alb * (1 - 0.35 * lips[..., None]) + lips[..., None] * 0.35 * (np.array([128, 112, 150], np.float32) / 255)
    cheek = np.clip(1 - np.sqrt(((np.abs(X) - 0.045) / 0.02) ** 2 + ((Z - (mouth_c.z + 0.03)) / 0.025) ** 2), 0, 1)
    cheek *= (Y < head_c.y - 0.03) * h
    alb *= (1 - 0.06 * cv2.GaussianBlur(cheek.astype(np.float32), (0, 0), 6))[..., None]
    flush = np.clip(1 - np.sqrt(X ** 2 + ((Z - (eye_c[0].z - 0.035)) / 1.2) ** 2) / 0.025, 0, 1) * (Y < head_c.y - 0.06)
    flush = np.maximum(flush, (np.abs(X) > 0.068) * (np.abs(Z - eye_c[0].z + 0.02) < 0.035) * 0.6) * h
    alb = alb * (1 - 0.18 * flush[..., None]) + flush[..., None] * 0.18 * (np.array([150, 150, 205], np.float32) / 255)
    os.makedirs(out_dir, exist_ok=True)
    # fill texels outside the islands with the base tone (avoids dark mip bleeding at the seam)
    base = np.array([162, 178, 206], np.float32) / 255
    alb = np.where(h[..., None], alb, base)
    cv2.imwrite(os.path.join(out_dir, "man_face_albedo.png"), (np.clip(alb, 0, 1) * 255).astype(np.uint8))
    plain = np.ones((512, 512, 3), np.float32) * base * (0.97 + 0.04 * cv2.resize(rng.random((16, 16)).astype(np.float32), (512, 512)))[..., None]
    cv2.imwrite(os.path.join(out_dir, "man_skin_albedo.png"), (np.clip(plain, 0, 1) * 255).astype(np.uint8))
    ns = 1024
    fine = cv2.GaussianBlur(rng.random((ns, ns)).astype(np.float32), (0, 0), 0.8)
    gx = cv2.Sobel(fine, cv2.CV_32F, 1, 0) * 0.04
    gy = cv2.Sobel(fine, cv2.CV_32F, 0, 1) * 0.04
    nz = 1 / np.sqrt(1 + gx * gx + gy * gy)
    n = np.dstack([(nz * 0.5 + 0.5), (gy * nz * 0.5 + 0.5), (-gx * nz * 0.5 + 0.5)])  # BGR
    cv2.imwrite(os.path.join(out_dir, "man_face_normal.png"), (n * 255).astype(np.uint8))
    cv2.imwrite(os.path.join(out_dir, "man_skin_normal.png"), cv2.resize((n * 255).astype(np.uint8), (512, 512)))
    rough = np.full((size, size), 0.44, np.float32) - 0.12 * lips - 0.05 * sock + 0.15 * brow
    ao = 1 - 0.35 * sock
    orm = np.dstack([np.zeros_like(rough), rough, ao])  # BGR = metal, rough, ao
    orm = cv2.resize(orm, (1024, 1024), interpolation=cv2.INTER_AREA)
    cv2.imwrite(os.path.join(out_dir, "man_face_orm.png"), (np.clip(orm, 0, 1) * 255).astype(np.uint8))
    cv2.imwrite(os.path.join(out_dir, "man_skin_orm.png"),
                np.dstack([np.zeros((64, 64), np.uint8), np.full((64, 64), 115, np.uint8), np.full((64, 64), 255, np.uint8)]))


# ------------------------------------------------------------------ rig
def joint_positions(B, groups, rig):
    def centroid(gname):
        vs = sorted({i for f, _ in groups[gname] for i in f})
        return Vector(B[vs].mean(axis=0))
    pos = {}
    for bn, b in rig["bones"].items():
        for end in ("head", "tail"):
            s = b[end]
            if s["strategy"] == "CUBE":
                p = centroid(s["cube_name"])
            elif s["strategy"] == "MEAN":
                p = Vector(B[s["vertex_indices"]].mean(axis=0))
            elif s["strategy"] == "VERTEX":
                p = Vector(B[s["vertex_index"]])
            else:
                p = Vector(s["default_position"])
            pos[(bn, end)] = p
    return pos


def build_armature(rig, pos):
    ad = bpy.data.armatures.new("Man_Armature")
    arm = link(bpy.data.objects.new("Man", ad))
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode="EDIT")
    eb = ad.edit_bones
    for bn, b in rig["bones"].items():
        e = eb.new(bn)
        e.head, e.tail = pos[(bn, "head")], pos[(bn, "tail")]
        if (e.tail - e.head).length < 1e-4:
            e.tail = e.head + Vector((0, 0, 0.02))
        e.roll = b.get("roll", 0.0)
    for bn, b in rig["bones"].items():
        if b.get("parent"):
            eb[bn].parent = eb[b["parent"]]
            eb[bn].use_connect = b.get("use_connect", False)
    bpy.ops.object.mode_set(mode="OBJECT")
    return arm


def rotate_world(arm, bone, axis, deg):
    pb = arm.pose.bones[bone]
    h = pb.head.copy()
    ax = axis if isinstance(axis, str) else Vector(axis)
    pb.matrix = Matrix.Translation(h) @ Matrix.Rotation(math.radians(deg), 4, ax) @ Matrix.Translation(-h) @ pb.matrix
    bpy.context.view_layer.update()


def reset_pose(arm):
    for pb in arm.pose.bones:
        pb.rotation_mode = "QUATERNION"
        pb.rotation_quaternion = Quaternion()
        pb.location = (0, 0, 0)
        pb.scale = (1, 1, 1)
    bpy.context.view_layer.update()


def pose_rest(arm, meshes):
    for side, s in (("Left", 1), ("Right", -1)):
        rotate_world(arm, f"mixamorig:{side}Arm", "Y", s * 28)        # A-pose -> arms hanging
        rotate_world(arm, f"mixamorig:{side}Arm", "X", 4)
        rotate_world(arm, f"mixamorig:{side}ForeArm", "X", 4)
        rotate_world(arm, f"mixamorig:{side}Hand", "Y", s * 4)
    for ob in meshes:
        lib.apply_modifiers(ob)
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode="POSE")
    bpy.ops.pose.select_all(action="SELECT")
    bpy.ops.pose.armature_apply(selected=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    for ob in meshes:
        md = ob.modifiers.new("Armature", "ARMATURE")
        md.object = arm


def key_pose(arm, frame, bones):
    for b in bones:
        arm.pose.bones[b].keyframe_insert("rotation_quaternion", frame=frame)


def make_actions(arm):
    """Hand-keyed clips (no external mocap): idle_breathe (loop) and wave."""
    arm.animation_data_create()
    acts = []
    fps = bpy.context.scene.render.fps
    act = bpy.data.actions.new("idle_breathe")
    arm.animation_data.action = act
    bones = ["mixamorig:Spine1", "mixamorig:Spine2", "mixamorig:LeftShoulder", "mixamorig:RightShoulder",
             "mixamorig:Head"]
    for ph in (0, 0.5, 1.0):
        reset_pose(arm)
        a = math.sin(math.pi * ph) if ph < 1 else 0.0
        rotate_world(arm, "mixamorig:Spine1", "X", -0.9 * a)
        rotate_world(arm, "mixamorig:Spine2", "X", -0.6 * a)
        rotate_world(arm, "mixamorig:LeftShoulder", "Y", -1.2 * a)
        rotate_world(arm, "mixamorig:RightShoulder", "Y", 1.2 * a)
        rotate_world(arm, "mixamorig:Head", "X", 0.4 * a)
        key_pose(arm, 1 + int(ph * 4.8 * fps), bones)
    acts.append(act)
    act = bpy.data.actions.new("wave")
    arm.animation_data.action = act
    bones = ["mixamorig:RightArm", "mixamorig:RightForeArm", "mixamorig:RightHand", "mixamorig:Head"]

    def wave_pose(lift, bend, wag, tilt):
        reset_pose(arm)
        rotate_world(arm, "mixamorig:RightArm", "Y", 38 * lift)
        rotate_world(arm, "mixamorig:RightArm", "X", -18 * lift)
        rotate_world(arm, "mixamorig:RightForeArm", (0, 1, 0), -105 * bend)
        rotate_world(arm, "mixamorig:RightHand", (0, -1, 0), wag)
        rotate_world(arm, "mixamorig:Head", "Y", tilt)
    keys = [(0, 0, 0, 0, 0), (1.4, 1, 1, 0, 4), (2.0, 1, 1, 18, 6), (2.6, 1, 1, -12, 6), (3.2, 1, 1, 18, 7),
            (3.8, 1, 1, -12, 7), (4.6, 1, 1, 0, 7), (6.0, 0, 0, 0, 0)]
    for t, lift, bend, wag, tilt in keys:
        wave_pose(lift, bend, wag, tilt)
        key_pose(arm, 1 + int(t * fps), bones)
    acts.append(act)
    reset_pose(arm)
    arm.animation_data.action = None
    for act in acts:
        tr = arm.animation_data.nla_tracks.new()
        tr.name = act.name
        st = tr.strips.new(act.name, 1, act)
        st.name = act.name
    return [a.name for a in acts]


# ------------------------------------------------------------------ build
def build(variant, out_path):
    lib.reset_scene()
    skin_dir = os.path.join(lib.TEX_DIR, "man")
    V, VT, groups = parse_obj(os.path.join(DATA, "3dobjs", "base.obj"))
    for name, w in macro_targets(MACRO) + DETAIL:
        idx, d = load_target(name)
        if len(idx):
            V[idx] += d * w
    B = obj_to_b(V)
    rig = json.load(open(os.path.join(DATA, "rigs", "standard", "rig.mixamo.json")))
    weights = json.load(open(os.path.join(DATA, "rigs", "standard", "weights.mixamo.json")))["weights"]
    pos = joint_positions(B, groups, rig)
    J = {k[0]: v for k, v in pos.items() if k[1] == "head"}
    neck_z, hips_z, ankle_z = J["mixamorig:Neck"].z, J["mixamorig:Hips"].z, J["mixamorig:LeftFoot"].z
    wrists = [J["mixamorig:LeftHand"], J["mixamorig:RightHand"]]

    def gverts(*gs):
        return sorted({i for g in gs for f, _ in groups[g] for i in f})
    eye_c = [Vector(B[gverts("helper-l-eye")].mean(0)), Vector(B[gverts("helper-r-eye")].mean(0))]
    eye_z = (eye_c[0].z + eye_c[1].z) / 2
    head_c = Vector(B[[i for i in gverts("body") if B[i][2] > eye_z - 0.02]].mean(0))
    mouth_c = Vector(B[gverts("helper-upper-teeth", "helper-lower-teeth")].mean(0))

    shape_d = {}
    for sk, parts in SHAPES.items():
        D = np.zeros_like(B)
        for t, w in parts:
            idx, d = load_target(EXPR + t)
            D[idx] += obj_to_b(d) * w
        shape_d[sk] = D
    lip_mag = np.linalg.norm(shape_d["smile"], axis=1)

    for n in ("man_skin_albedo", "man_skin_normal", "man_skin_orm", "man_face_albedo", "man_face_normal",
              "man_face_orm"):
        p = os.path.join(skin_dir, n + ".png")
        if not os.path.exists(p):
            os.makedirs(skin_dir, exist_ok=True)
            cv2.imwrite(p, np.full((4, 4, 3), 128, np.uint8))
    build_materials(skin_dir)

    body, body_l2g = make_mesh("Man_Body", groups["body"], B, VT)
    body.data.materials.append(MATS["skin"])
    body.data.materials.append(MATS["leather_black"])
    body.data.materials.append(MATS["skin_face"])
    eyes, eyes_l2g = make_mesh("Man_Eyes", groups["helper-l-eye"] + groups["helper-r-eye"], B, VT, uv=False)
    eyes.data.materials.append(MATS["sclera"])
    eyes.data.materials.append(MATS["iris"])
    teeth, teeth_l2g = make_mesh("Man_Teeth", groups["helper-upper-teeth"] + groups["helper-lower-teeth"],
                                 B, VT, uv=False)
    teeth.data.materials.append(MATS["teeth"])
    tongue, tongue_l2g = make_mesh("Man_Tongue", groups["helper-tongue"], B, VT, uv=False)
    tongue.data.materials.append(MATS["mouth"])
    back = Vector((0, 0.0025, 0))  # deep-set eyes
    for v in eyes.data.vertices:
        v.co += back
    ys = {1: [v.co.y for v in eyes.data.vertices if v.co.x > 0], -1: [v.co.y for v in eyes.data.vertices if v.co.x <= 0]}
    for f in eyes.data.polygons:
        yy = ys[1 if f.center.x > 0 else -1]
        front = (max(yy) - f.center.y) / (max(yy) - min(yy))   # 1 = frontmost
        f.material_index = 1 if front > 0.62 else 0
    mb = bmesh.new()
    lib.add_sphere(mb, mouth_c + Vector((0, 0.022, -0.004)), 0.028, 2, (1.2, 1.0, 0.8))
    bmesh.ops.reverse_faces(mb, faces=mb.faces)
    mouth = lib.mesh_obj("Man_MouthCavity", mb, ["mouth"])

    bv = np.array(gverts("body"))
    ear_pts = B[bv][(np.abs(B[bv][:, 0]) > 0.08) & (np.abs(B[bv][:, 2] - eye_z) < 0.07)]
    ear_c = Vector((float(np.abs(ear_pts[:, 0]).mean()), float(ear_pts[:, 1].mean()), float(ear_pts[:, 2].mean())))
    # hair: scalp shell, slicked back, side part on his left (+X)
    part_x = 0.028
    scalp = []
    for vs, ts in groups["body"]:
        c = Vector(B[vs].mean(axis=0))
        rel = c - head_c
        if c.z < neck_z + 0.08:
            continue
        def sstep(a, b, x):
            t = min(1.0, max(0.0, (x - a) / (b - a)))
            return t * t * (3 - 2 * t)
        if rel.y > 0.045:
            hairline = neck_z + 0.10 + 0.04 * max(0.0, 1 - (rel.y - 0.045) / 0.04)   # nape
        else:
            front_h = eye_z + 0.062 + 0.014 * min(1.0, abs(rel.x) / 0.06)         # slight temple recession
            side_h = eye_z + 0.03                                                 # above the ears
            t = sstep(-0.085, -0.03, rel.y) * sstep(0.035, 0.06, abs(rel.x))
            hairline = front_h + (side_h - front_h) * t
        in_ear = abs(c.x) > 0.06 and ((abs(c.x) - ear_c.x) ** 2 / 0.03 ** 2 + (c.y - ear_c.y) ** 2 / 0.04 ** 2
                                       + (c.z - ear_c.z) ** 2 / 0.045 ** 2) < 1.0
        if c.z > hairline and rel.y > -0.11 and not in_ear:
            scalp.append((vs, ts))
    hair, hair_l2g = make_mesh("Man_Hair", scalp, B, VT, uv=False)
    hair.data.materials.append(MATS["hair_dark"])
    bmh = bmesh.new(); bmh.from_mesh(hair.data); bmh.verts.ensure_lookup_table(); bmh.normal_update()
    bmesh.ops.holes_fill(bmh, edges=[e for e in bmh.edges if e.is_boundary], sides=8)  # pin-holes only
    bmh.verts.ensure_lookup_table()
    # smooth the stair-stepped hairline along the boundary, then snap back onto the scalp
    head_bm = bmesh.new()
    for vs, _ts in groups["body"]:
        pass
    scalp_tree = bvhtree.BVHTree.FromPolygons([tuple(B[i]) for i in range(len(B))],
                                              [vs for vs, _ in groups["body"] if B[vs[0]][2] > neck_z])
    bverts = [v for v in bmh.verts if v.is_boundary]
    for _it in range(8):
        newp = {}
        for v in bverts:
            nb = [e.other_vert(v) for e in v.link_edges if e.is_boundary]
            if len(nb) == 2:
                newp[v] = v.co * 0.4 + (nb[0].co + nb[1].co) * 0.3
        for v, p_ in newp.items():
            hitp = scalp_tree.find_nearest(p_)[0]
            v.co = hitp if hitp is not None else p_
    head_bm.free()
    bmh.normal_update()
    ring = {v.index: 0 for v in bmh.verts if v.is_boundary}
    frontier = [bmh.verts[i] for i in ring]
    for r in range(1, 5):
        nxt = []
        for v in frontier:
            for e in v.link_edges:
                o = e.other_vert(v)
                if o.index not in ring:
                    ring[o.index] = r
                    nxt.append(o)
        frontier = nxt
    offs = []
    for v in bmh.verts:
        rel = v.co - head_c
        top = min(1.0, max(0.0, (v.co.z - (eye_z + 0.04)) / 0.07))
        off = 0.0035 + 0.0085 * top
        if rel.y > 0.02:
            off *= max(0.35, 1 - (rel.y - 0.02) / 0.08)
        off -= 0.005 * math.exp(-((v.co.x - part_x) / 0.005) ** 2) * (v.co.z > eye_z + 0.07)
        if v.co.x < part_x and rel.y < -0.02 and top > 0.6:
            off += 0.003
        r = ring.get(v.index, 5)
        off = 0.0008 + (off - 0.0008) * min(1.0, r / 4.0) ** 1.5   # feathered hairline
        offs.append(off)
    for v, o in zip(bmh.verts, offs):
        v.co += v.normal * o
    uvl = bmh.loops.layers.uv.verify()
    for f in bmh.faces:
        for lp in f.loops:
            co = lp.vert.co
            lp[uvl].uv = (co.y / 0.12, (co.x - part_x) / 0.12)
    bmh.to_mesh(hair.data); bmh.free()

    # ----- garments from the tights proxy -----
    proxy, proxy_l2g = make_mesh("Man_Proxy", groups["helper-tights"], B, VT, uv=False)
    for ob, l2g in ((body, body_l2g), (eyes, eyes_l2g), (hair, hair_l2g),
                    (proxy, proxy_l2g), (teeth, teeth_l2g), (tongue, tongue_l2g)):
        add_weights(ob, l2g, weights)
    md = proxy.modifiers.new("Subsurf", "SUBSURF"); md.levels = 1
    lib.apply_modifiers(proxy)
    kd = kdtree.KDTree(len(proxy.data.vertices))
    for v in proxy.data.vertices:
        kd.insert(v.co, v.index)
    kd.balance()

    def near_wrist(c, r):
        return min((c - w).length for w in wrists) < r
    garments = []
    if variant == "suit":
        def vopen(c, n):
            d = neck_z - c.z
            if n.y > -0.1 or not (-0.05 < d < 0.62) or abs(c.x) > 0.2:
                return False
            return d < 0.40 and abs(c.x) < 0.07 * (1 - d / 0.40) + 0.006
        shirt = dup(proxy, "Man_Shirt")
        delete_faces(shirt, lambda c, n: c.z < hips_z - 0.05)
        jacket_full = dup(proxy, "Man_JacketFull")   # ray target for lapels/buttons (no V hole)
        jacket = dup(proxy, "Man_Jacket")
        delete_faces(jacket, lambda c, n: c.z < hips_z - 0.16 or vopen(c, n) or near_wrist(c, 0.05)
                     or c.z > neck_z - 0.005)
        trousers = dup(proxy, "Man_Trousers")
        delete_faces(trousers, lambda c, n: c.z > hips_z + 0.07)
        inflate(shirt, [0.009] * len(shirt.data.vertices))
        bm = bmesh.new(); bm.from_mesh(shirt.data); bm.normal_update()
        neck_edges = [e for e in bm.edges if e.is_boundary and all(v.co.z > neck_z - 0.08 for v in e.verts)]
        ext = bmesh.ops.extrude_edge_only(bm, edges=neck_edges)
        ny = J["mixamorig:Neck"].y
        for v in [g for g in ext["geom"] if isinstance(g, bmesh.types.BMVert)]:
            out = Vector((v.co.x, v.co.y - ny, 0)).normalized()
            v.co += Vector((0, 0, 0.016)) + out * 0.005
        bm.to_mesh(shirt.data); bm.free()
        for jo in (jacket, jacket_full):
            jb = bmesh.new(); jb.from_mesh(jo.data); jb.normal_update()
            for v in jb.verts:
                off = 0.022
                if v.co.z > neck_z - 0.08 and abs(v.co.x) < 0.09:
                    off = 0.014
                if v.co.z > neck_z - 0.15 and abs(v.co.x) > 0.13:
                    off += 0.003
                v.co += v.normal * off
            jb.to_mesh(jo.data); jb.free()
        solidify(jacket, 0.007, even=False)
        tb = bmesh.new(); tb.from_mesh(trousers.data); tb.normal_update()
        for v in tb.verts:
            leg_cx = J["mixamorig:LeftUpLeg"].x if v.co.x > 0 else J["mixamorig:RightUpLeg"].x
            crease = 0.0
            if v.normal.y < -0.6 and v.co.z < hips_z - 0.12:
                crease = 0.005 * math.exp(-((v.co.x - leg_cx) / 0.012) ** 2)
            v.co += v.normal * (0.014 + crease)
        tb.to_mesh(trousers.data); tb.free()
        shirt.data.materials.append(MATS["shirt_white"])
        jacket.data.materials.append(MATS["wool_suit"])
        trousers.data.materials.append(MATS["wool_suit"])
        garments += [shirt, jacket, trousers]
        st = bvh_of(shirt)
        rows = []
        z0, z1 = neck_z - 0.035, hips_z
        n = 22
        for i in range(n + 1):
            z = z0 - (z0 - z1) * i / n
            hit, _nn = surf(st, 0.0, z)
            if hit is None:
                continue
            w = 0.018 + 0.026 * i / n
            if i == n:
                rows.append((hit + Vector((-0.0005, -0.004, -0.03)), hit + Vector((0.0005, -0.004, -0.03))))
            else:
                rows.append((hit + Vector((-w, -0.004, 0)), hit + Vector((w, -0.004, 0))))
        tie = strip_mesh("Man_Tie", rows, "tie_silk", 0.004)
        kb = bmesh.new()
        hit, _ = surf(st, 0.0, neck_z - 0.025)
        lib.add_box(kb, hit + Vector((0, -0.012, 0)), (0.034, 0.016, 0.03))
        knot = lib.mesh_obj("Man_TieKnot", kb, ["tie_silk"], "tie_silk", bevel=0.005, bevel_seg=2, smooth_angle=60)
        tie = lib.join([tie, knot], "Man_Tie")
        jt = bvh_of(jacket_full)
        bpy.data.objects.remove(jacket_full)
        lapels = []
        for s in (1, -1):
            rows = []
            for i in range(19):
                t = i / 18
                d = 0.005 + 0.395 * t
                z = neck_z - d
                xin = s * (0.07 * (1 - d / 0.40) - 0.01)
                w = max(0.012, 0.075 * math.sin(math.pi * min(1.0, t * 1.15)) ** 0.7)
                if 0.12 < t < 0.2:
                    w *= 0.45
                h_in, _ = surf(jt, xin, z)
                h_out, _ = surf(jt, xin + s * max(w, 0.004), z)
                if h_in is None or h_out is None:
                    continue
                pair = (h_in + Vector((0, -0.004, 0)), h_out + Vector((0, -0.003, 0)))
                rows.append(pair if s > 0 else (pair[1], pair[0]))
            lapels.append(strip_mesh(f"Man_Lapel_{'L' if s > 0 else 'R'}", rows, "wool_suit", 0.004))
        lapel = lib.join(lapels, "Man_Lapels")
        btn = bmesh.new()
        for dz in (0.43, 0.53):
            h_b, _nn = surf(jt, 0.0, neck_z - dz)
            if h_b is not None:
                lib.add_cyl(btn, h_b + Vector((0, -0.001, 0)), h_b + Vector((0, -0.006, 0)), 0.009, seg=16)
        buttons = lib.mesh_obj("Man_Buttons", btn, ["button"], smooth_angle=50)
        for o in (tie, lapel, buttons):
            copy_weights(shirt, o)
        garments += [tie, lapel, buttons]
        cover_top = neck_z - 0.01
    else:
        top = dup(proxy, "Man_Sweater")
        delete_faces(top, lambda c, n: c.z < hips_z - 0.09)
        trousers = dup(proxy, "Man_Trousers")
        delete_faces(trousers, lambda c, n: c.z > hips_z + 0.07)
        tb = bmesh.new(); tb.from_mesh(top.data); tb.normal_update()
        for v in tb.verts:
            bunch = 0.0
            for jn in ("mixamorig:LeftForeArm", "mixamorig:RightForeArm"):
                d = (v.co - J[jn]).length
                if d < 0.09:
                    bunch += 0.004 * (1 - d / 0.09) * math.sin(v.co.z * 260)
            if v.co.z < hips_z + 0.05:
                bunch += 0.003 * math.sin(v.co.x * 90 + v.co.y * 60)
            v.co += v.normal * ((0.009 if v.co.z > neck_z - 0.05 else 0.021) + bunch)
        tb.to_mesh(top.data); tb.free()
        solidify(top, 0.005)
        lb = bmesh.new(); lb.from_mesh(trousers.data); lb.normal_update()
        for v in lb.verts:
            knee = min((v.co - J[k]).length for k in ("mixamorig:LeftLeg", "mixamorig:RightLeg"))
            v.co += v.normal * (0.012 + 0.003 * max(0.0, 1 - knee / 0.1) * math.sin(v.co.z * 220))
        lb.to_mesh(trousers.data); lb.free()
        top.data.materials.append(MATS["cotton_dark"])
        trousers.data.materials.append(MATS["denim_dark"])
        garments += [top, trousers]
        cover_top = neck_z - 0.03
    for g in garments:
        boxuv(g, lib.TILE[g.data.materials[0].name[2:]])
        g.data.shade_smooth()
    bpy.data.objects.remove(proxy)

    bm = bmesh.new(); bm.from_mesh(body.data)
    covered = set()
    for v in bm.verts:
        if ankle_z + 0.05 < v.co.z < cover_top and min((v.co - w).length for w in wrists) > 0.05:
            if kd.find(v.co)[2] < 0.03:
                covered.add(v.index)
    for f in bm.faces:
        if f.calc_center_median().z < ankle_z + 0.035:
            f.material_index = 1
    bmesh.ops.delete(bm, geom=[f for f in bm.faces if all(v.index in covered for v in f.verts)], context="FACES")
    kdb = kdtree.KDTree(len(body_l2g))
    for i, g in enumerate(body_l2g):
        kdb.insert(Vector(B[g]), i)
    kdb.balance()
    body_l2g = np.array([body_l2g[kdb.find(v.co)[1]] for v in bm.verts])
    bm.to_mesh(body.data); bm.free()
    inflate(body, [0.006 if v.co.z < ankle_z + 0.035 else 0 for v in body.data.vertices])

    # head + upper neck: own material with a cylindrical UV (the hm08 atlas gives the face ~10% of
    # the texture); seam at the back of the head, under the hair
    bm = bmesh.new(); bm.from_mesh(body.data)
    uvl = bm.loops.layers.uv.active
    face_z0 = neck_z + 0.03
    for f in bm.faces:
        if f.calc_center_median().z > face_z0 and f.material_index == 0:
            f.material_index = 2
            cy = head_c.y + 0.01
            th0 = math.atan2(f.calc_center_median().x, -(f.calc_center_median().y - cy))
            for lp in f.loops:
                co = lp.vert.co
                th = math.atan2(co.x, -(co.y - cy))
                if abs(th - th0) > math.pi:            # keep a face on one side of the seam
                    th += 2 * math.pi if th0 > 0 else -2 * math.pi
                lp[uvl].uv = (0.5 + th / (2 * math.pi), (co.z - face_z0) / 0.32)
    bm.to_mesh(body.data); bm.free()
    lip_w = {}
    for li, g in enumerate(body_l2g):
        if lip_mag[g] > 0.002 and abs(B[g][2] - mouth_c.z) < 0.022 and B[g][1] < mouth_c.y - 0.01:
            lip_w[li] = min(1.0, lip_mag[g] / 0.006)
    bake_skin(body, eye_c, mouth_c, head_c, lip_w, skin_dir)
    for img in bpy.data.images:
        img.reload()

    copy_weights(teeth, mouth)
    meshes = [body, eyes, teeth, tongue, hair, mouth] + garments
    arm = build_armature(rig, pos)
    for ob in meshes:
        ob.parent = arm
        md = ob.modifiers.new("Armature", "ARMATURE")
        md.object = arm
        ob.data.shade_smooth()
    pose_rest(arm, meshes)

    # morph targets after the pose bake (modifiers can't be applied once shape keys exist)
    for ob, l2g in ((body, body_l2g), (teeth, teeth_l2g), (tongue, tongue_l2g)):
        ob.shape_key_add(name="Basis", from_mix=False)
        for sk, D in shape_d.items():
            key = ob.shape_key_add(name=sk, from_mix=False)
            key.value = 0.0
            for li, g in enumerate(l2g):
                if D[g].any():
                    key.data[li].co = key.data[li].co + Vector(D[g])

    zmin = min(v.co.z for v in body.data.vertices)
    for ob in meshes:
        for v in ob.data.vertices:
            v.co.z -= zmin
        if ob.data.shape_keys:
            for kb_ in ob.data.shape_keys.key_blocks:
                for p in kb_.data:
                    p.co.z -= zmin
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode="EDIT")
    for e in arm.data.edit_bones:
        e.head.z -= zmin
        e.tail.z -= zmin
    bpy.ops.object.mode_set(mode="OBJECT")
    clips = make_actions(arm)
    arm["character"] = f"man_{variant}"
    arm["morphs"] = list(SHAPES)
    arm["clips"] = clips
    arm["note"] = "faces +Z (glTF); mixamorig skeleton; rest pose = arms down"
    height = max(v.co.z for v in hair.data.vertices)
    fingertip = min(v.co.z for v in body.data.vertices if abs(v.co.x) > 0.1 and v.co.z > 0.4)
    hipj = J["mixamorig:LeftUpLeg"].z - zmin
    kneej = J["mixamorig:LeftLeg"].z - zmin
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    bpy.ops.export_scene.gltf(filepath=out_path, export_format="GLB", export_extras=True, export_yup=True,
                              export_apply=True, export_skins=True, export_morph=True, export_morph_normal=True,
                              export_animations=True, export_animation_mode="NLA_TRACKS",
                              export_image_format="AUTO", export_tangents=True, export_lights=False)
    tris = sum(len(o.data.polygons) * 2 for o in meshes)
    print(f"{out_path}: {os.path.getsize(out_path) / 1e6:.1f} MB, height {height:.2f} m, fingertips z "
          f"{fingertip:.2f} (hip {hipj:.2f}, knee {kneej:.2f}, mid-thigh {(hipj + kneej) / 2:.2f}), "
          f"~{tris} tris, clips {clips}")
    return arm, meshes


# ------------------------------------------------------------------ previews
def _scene_with_men(spacing=1.0):
    lib.reset_scene()
    roots = []
    for i, v in enumerate(("casual", "suit")):
        bpy.ops.import_scene.gltf(filepath=os.path.join(lib.ASSET_DIR, f"man_{v}.glb"))
        for o in bpy.context.selected_objects:
            if o.parent is None:
                o.location.x = -spacing / 2 + i * spacing
                roots.append(o)
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.use_denoising = True
    sc.view_settings.view_transform = "AgX"
    w = bpy.data.worlds.new("W"); sc.world = w; w.use_nodes = True
    return sc, w, roots


def _area(name, loc, target, energy, size=1.5, color=(1, 1, 1)):
    ld = bpy.data.lights.new(name, "AREA"); ld.energy = energy; ld.size = size; ld.color = color
    o = link(bpy.data.objects.new(name, ld)); o.location = loc
    o.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    return o


def render_preview(path, dark_path):
    sc, w, roots = _scene_with_men(1.0)
    sc.cycles.samples = 24
    sc.cycles.time_limit = 60
    sc.render.resolution_x, sc.render.resolution_y = 960, 720
    w.node_tree.nodes["Background"].inputs["Color"].default_value = (0.02, 0.02, 0.025, 1)
    _area("Key", (-2, -3, 3), (0, 0, 1.2), 450)
    _area("Rim", (2, 2, 2.5), (0, 0, 1.4), 300)
    _area("Fill", (2, -3, 1), (0, 0, 1), 90)
    cd = bpy.data.cameras.new("C"); cd.lens = 50
    cam = link(bpy.data.objects.new("C", cd)); cam.location = (0, -6.2, 1.05)
    cam.rotation_euler = (math.radians(90), 0, 0)
    sc.camera = cam
    sc.render.filepath = path
    bpy.ops.render.render(write_still=True)
    # dark shot: suit, face only lit by a cold rim + a faint catch-light for the eyes; smile morph on
    for o in list(bpy.data.objects):
        if o.type == "LIGHT":
            bpy.data.objects.remove(o)
    w.node_tree.nodes["Background"].inputs["Color"].default_value = (0, 0, 0, 1)
    suit = roots[1]
    for o in suit.children_recursive:
        if o.type == "MESH" and o.data.shape_keys:
            kbk = o.data.shape_keys.key_blocks.get("smile")
            if kbk:
                kbk.value = 1.0
    hz = max((o.matrix_world @ v.co).z for o in suit.children_recursive if o.type == "MESH"
             and o.name.startswith("Man_Eyes") for v in o.data.vertices)
    x = suit.location.x
    _area("RimL", (x - 0.9, 0.6, hz + 0.2), (x, 0, hz - 0.05), 14, 0.4, (0.7, 0.8, 1.0))
    _area("RimR", (x + 0.9, 0.5, hz + 0.1), (x, 0, hz - 0.05), 8, 0.4, (0.7, 0.8, 1.0))
    _area("Catch", (x + 0.15, -1.6, hz + 0.3), (x, 0, hz), 0.35, 0.08)
    cam.location = (x, -1.15, hz - 0.03)
    cam.data.lens = 70
    sc.render.resolution_x, sc.render.resolution_y = 720, 720
    sc.cycles.samples = 48
    sc.render.filepath = dark_path
    bpy.ops.render.render(write_still=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--preview", action="store_true")
    ap.add_argument("--only", choices=["casual", "suit"])
    a = ap.parse_args()
    t0 = time.time()
    ensure_vendor()
    if not os.path.exists(os.path.join(lib.TEX_DIR, "wool_suit_orm.png")):
        subprocess.check_call([sys.executable, os.path.join(lib.PIPE, "textures", "character_textures.py")])
    for v in ([a.only] if a.only else ["casual", "suit"]):
        build(v, os.path.join(lib.ASSET_DIR, f"man_{v}.glb"))
    print(f"done in {time.time() - t0:.1f}s")
    if a.preview:
        render_preview(os.path.join(lib.PIPE, "preview_man.png"), os.path.join(lib.PIPE, "preview_man_dark.png"))


if __name__ == "__main__":
    main()
