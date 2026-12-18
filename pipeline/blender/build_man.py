#!/usr/bin/env python3
"""The stalker: realistic adult male from the MakeHuman hm08 CC0 base mesh + macro targets,
skinned to the MPFB2 'mixamo' rig (mixamorig:* bone names -> Mixamo animations retarget 1:1).

    python3 pipeline/blender/build_man.py [--preview]

Outputs web/public/assets/man_casual.glb and man_suit.glb (+ pipeline/preview_man.png)

Source data (CC0, fetched with a sparse git clone into pipeline/vendor/mpfb2, gitignored):
  makehumancommunity/mpfb2: src/mpfb/data/3dobjs/base.obj, targets/macrodetails/**, rigs/standard/*mixamo*
No MakeHuman clothing assets are reachable headless, so clothes are generated from the base mesh's
'helper-tights' proxy (inflated, split into garments by body landmarks, PBR fabric textures).

Model: ~1.88 m, thin, ~40 years old. Rest pose = standing, arms down (T-pose baked away).
Faces +Z in glTF (towards the viewer). Root node "Man", skeleton root mixamorig:Hips.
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
import numpy as np  # noqa: E402
from mathutils import Matrix, Vector, kdtree  # noqa: E402

import lib  # noqa: E402
from lib import MATS, flat, link, pbr  # noqa: E402

VENDOR = os.path.join(lib.PIPE, "vendor", "mpfb2")
DATA = os.path.join(VENDOR, "src", "mpfb", "data")

# macro parameters (MakeHuman semantics, 0..1)
MACRO = {"gender": 1.0, "age": 0.62, "muscle": 0.5, "weight": 0.25, "height": 0.56}


def ensure_vendor():
    if os.path.exists(os.path.join(DATA, "3dobjs", "base.obj")):
        return
    os.makedirs(os.path.dirname(VENDOR), exist_ok=True)
    url = "https://github.com/makehumancommunity/mpfb2"
    subprocess.check_call(["git", "clone", "--depth", "1", "--filter=blob:none", "--sparse", url, VENDOR])
    subprocess.check_call(["git", "-C", VENDOR, "sparse-checkout", "set", "--no-cone",
                           "/src/mpfb/data/3dobjs/*", "/src/mpfb/data/targets/macrodetails/*",
                           "/src/mpfb/data/rigs/standard/rig.mixamo.json",
                           "/src/mpfb/data/rigs/standard/weights.mixamo.json"])


# ------------------------------------------------------------------ data
def parse_obj(path):
    V, VT, groups = [], [], {}
    g = None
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


def load_target(name):
    p = os.path.join(DATA, "targets", "macrodetails", name + ".target.gz")
    idx, d = [], []
    with gzip.open(p, "rt") as f:
        for line in f:
            if not line.strip() or line.startswith("#"):
                continue
            s = line.split()
            idx.append(int(s[0]))
            d.append([float(s[1]), float(s[2]), float(s[3])])
    return np.array(idx, np.int64), np.array(d, np.float64)


def macro_targets(m):
    age = m["age"]
    ages = {"young": 1 - (age - 0.5) / 0.5, "old": (age - 0.5) / 0.5} if age >= 0.5 else \
        {"child": 1 - (age - 0.1875) / 0.3125, "young": (age - 0.1875) / 0.3125}
    w = m["weight"]
    ws = {"minweight": (0.5 - w) / 0.5, "averageweight": 1 - (0.5 - w) / 0.5} if w < 0.5 else \
        {"averageweight": 1 - (w - 0.5) / 0.5, "maxweight": (w - 0.5) / 0.5}
    hgt = m["height"]
    hs = {"maxheight": (hgt - 0.5) / 0.5} if hgt >= 0.5 else {"minheight": (0.5 - hgt) / 0.5}
    g = "male"
    out = []
    for a, aw in ages.items():
        out.append((f"caucasian-{g}-{a}", aw))
        for wn, ww in ws.items():
            out.append((f"universal-{g}-{a}-averagemuscle-{wn}", aw * ww))
            for hn, hw in hs.items():
                out.append((f"height/{g}-{a}-averagemuscle-{wn}-{hn}", aw * ww * hw))
    return [(n, wt) for n, wt in out if wt > 1e-4]


def to_blender(V):
    """MakeHuman OBJ (decimetres, Y-up, faces +Z) -> Blender metres Z-up, faces -Y."""
    B = np.empty_like(V)
    B[:, 0] = V[:, 0] * 0.1
    B[:, 1] = -V[:, 2] * 0.1
    B[:, 2] = V[:, 1] * 0.1
    return B


# ------------------------------------------------------------------ mesh helpers
def make_mesh(name, faces, B, VT, uv=True):
    """faces: list of (global vidx list, vt idx list). Returns (obj, local->global array)."""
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
    ob = link(bpy.data.objects.new(name, me))
    return ob, np.array(used)


def add_weights(ob, l2g, weights):
    g2l = {int(g): l for l, g in enumerate(l2g)}
    for bone, lst in weights.items():
        vg = ob.vertex_groups.new(name=bone)
        by_w = {}
        for gi, w in lst:
            li = g2l.get(gi)
            if li is not None:
                by_w.setdefault(round(w, 4), []).append(li)
        for w, lis in by_w.items():
            vg.add(lis, w, "REPLACE")


def joint_positions(B, groups, rig):
    def centroid(gname):
        vs = {i for f, _ in groups[gname] for i in f}
        return Vector(B[sorted(vs)].mean(axis=0))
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
    arm.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    eb = ad.edit_bones
    for bn, b in rig["bones"].items():
        e = eb.new(bn)
        e.head = pos[(bn, "head")]
        e.tail = pos[(bn, "tail")]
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
    R = Matrix.Translation(h) @ Matrix.Rotation(math.radians(deg), 4, axis) @ Matrix.Translation(-h)
    pb.matrix = R @ pb.matrix
    bpy.context.view_layer.update()


def pose_arms_down(arm, meshes):
    for side, s in (("Left", 1), ("Right", -1)):
        # base mesh rest is an A-pose (upper arm ~55 deg below horizontal)
        rotate_world(arm, f"mixamorig:{side}Arm", "Y", s * 27)
        rotate_world(arm, f"mixamorig:{side}ForeArm", "X", 6)        # slight natural elbow bend
        rotate_world(arm, f"mixamorig:{side}Hand", "Y", s * 4)
    # bake pose into the meshes, then make it the rest pose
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


def inflate(ob, offsets):
    me = ob.data
    for v, o in zip(me.vertices, offsets):
        if o:
            v.co += v.normal * o


# ------------------------------------------------------------------ materials
def build_materials():
    tiles = {"skin": 1.0, "wool_suit": 0.35, "cotton_dark": 0.3, "denim_dark": 0.3, "shirt_white": 0.25,
             "tie_silk": 0.2, "leather_black": 0.2, "hair_dark": 0.15, "suit_front": 1.0}
    for n, t in tiles.items():
        pbr(n, n, t)
    flat("sclera", (0.78, 0.74, 0.68), rough=0.12)
    flat("iris", (0.03, 0.025, 0.02), rough=0.05)


# ------------------------------------------------------------------ build
def build(variant, out_path):
    lib.reset_scene()
    build_materials()
    V, VT, groups = parse_obj(os.path.join(DATA, "3dobjs", "base.obj"))
    for name, w in macro_targets(MACRO):
        idx, d = load_target(name)
        if len(idx):
            V[idx] += d * w
    B = to_blender(V)
    rig = json.load(open(os.path.join(DATA, "rigs", "standard", "rig.mixamo.json")))
    weights = json.load(open(os.path.join(DATA, "rigs", "standard", "weights.mixamo.json")))["weights"]
    pos = joint_positions(B, groups, rig)
    J = {k[0]: v for k, v in pos.items() if k[1] == "head"}
    neck_z, hips_z = J["mixamorig:Neck"].z, J["mixamorig:Hips"].z
    ankle_z = J["mixamorig:LeftFoot"].z
    wrists = [J["mixamorig:LeftHand"], J["mixamorig:RightHand"]]

    body, body_l2g = make_mesh("Man_Body", groups["body"], B, VT)
    body.data.materials.append(MATS["skin"])
    body.data.materials.append(MATS["leather_black"])
    eyes, eyes_l2g = make_mesh("Man_Eyes", groups["helper-l-eye"] + groups["helper-r-eye"], B, VT, uv=False)
    eyes.data.materials.append(MATS["sclera"])
    eyes.data.materials.append(MATS["iris"])
    # short hair: scalp faces of the body (above the hairline / behind the ears), shelled outward
    eye_z = float(B[[i for f, _ in groups["helper-l-eye"] for i in f]][:, 2].mean())
    head_c = Vector(B[[i for f, _ in groups["body"] for i in f if B[i][2] > eye_z - 0.02]].mean(axis=0))
    scalp = []
    for vs, ts in groups["body"]:
        c = Vector(B[vs].mean(axis=0))
        if c.z < neck_z + 0.06:
            continue
        rel = c - head_c
        hairline = eye_z + 0.055 - 0.09 * max(0.0, rel.y + 0.06) / 0.16  # lower towards the back
        sideburn = abs(rel.x) > 0.055 and rel.y > -0.02 and c.z > eye_z - 0.03
        if (c.z > hairline or sideburn) and not (abs(rel.x) > 0.072 and abs(rel.y + 0.0) < 0.03 and c.z < eye_z + 0.03):
            scalp.append((vs, ts))
    hair, hair_l2g = make_mesh("Man_Hair", scalp, B, VT, uv=False)
    hair.data.materials.append(MATS["hair_dark"])
    cloth, cloth_l2g = make_mesh("Man_Clothes", groups["helper-tights"], B, VT, uv=False)

    # eyes: iris on the forward-facing cap of each eyeball
    me = eyes.data
    for f in me.polygons:
        c = f.center
        eye_c = Vector(B[eyes_l2g].mean(axis=0))
        side = eye_c.copy()
        ctr = Vector(B[[g for g in eyes_l2g if (B[g][0] > 0) == (c.x > 0)]].mean(axis=0))
        d = (c - ctr).normalized()
        f.material_index = 1 if d.y < -0.8 else 0
    # hair: a little volume
    inflate(hair, [0.006] * len(hair.data.vertices))
    bm = bmesh.new(); bm.from_mesh(hair.data); lib.box_uv(bm, 0.15); bm.to_mesh(hair.data); bm.free()

    # skin under clothes is deleted (avoids poke-through); feet become shoes
    kd = kdtree.KDTree(len(cloth_l2g))
    for i, g in enumerate(cloth_l2g):
        kd.insert(Vector(B[g]), i)
    kd.balance()
    bm = bmesh.new()
    bm.from_mesh(body.data)
    covered = set()
    for v in bm.verts:
        z = v.co.z
        if ankle_z + 0.05 < z < neck_z - 0.02 and min((v.co - w).length for w in wrists) > 0.05:
            _co, _i, dist = kd.find(v.co)
            if dist < 0.03:
                covered.add(v.index)
    kill = [f for f in bm.faces if all(v.index in covered for v in f.verts)]
    for f in bm.faces:
        if f.calc_center_median().z < ankle_z + 0.035:
            f.material_index = 1
    keep_idx = None
    bmesh.ops.delete(bm, geom=kill, context="FACES")
    # body_l2g must follow the deletion: rebuild mapping by position lookup
    bm.verts.ensure_lookup_table()
    kdb = kdtree.KDTree(len(body_l2g))
    for i, g in enumerate(body_l2g):
        kdb.insert(Vector(B[g]), i)
    kdb.balance()
    new_l2g = np.array([body_l2g[kdb.find(v.co)[1]] for v in bm.verts])
    bm.to_mesh(body.data)
    bm.free()
    body_l2g = new_l2g
    shoe_off = [0.006 if v.co.z < ankle_z + 0.035 else 0 for v in body.data.vertices]
    inflate(body, shoe_off)

    add_weights(body, body_l2g, weights)
    add_weights(eyes, eyes_l2g, weights)
    add_weights(hair, hair_l2g, weights)
    add_weights(cloth, cloth_l2g, weights)
    # smooth the low-poly proxy first (weights are interpolated), then split into garments
    sd = cloth.modifiers.new("Subsurf", "SUBSURF")
    sd.levels = 1
    lib.apply_modifiers(cloth)
    cm = cloth.data
    mats = (["cotton_dark", "denim_dark"] if variant == "casual"
            else ["wool_suit", "wool_suit", "shirt_white", "suit_front"])
    for n in mats:
        cm.materials.append(MATS[n])
    for f in cm.polygons:
        c, n = f.center, f.normal
        if variant == "casual":
            f.material_index = 0 if c.z > hips_z + 0.06 else 1
        else:
            idx = 0 if c.z > hips_z - 0.13 else 1
            depth = neck_z - c.z
            if n.y < -0.15 and abs(c.x) < 0.19 and -0.04 < depth < 0.44:
                idx = 3                                   # planar chest decal (shirt V + tie)
            if min((c - w).length for w in wrists) < 0.05:
                idx = 2                                   # cuffs
            f.material_index = idx
    mat_off = {"cotton_dark": 0.017, "denim_dark": 0.011, "wool_suit": 0.026, "shirt_white": 0.016,
               "tie_silk": 0.019, "suit_front": 0.026}
    vsum = [0.0] * len(cm.vertices)
    vcnt = [0] * len(cm.vertices)
    for f in cm.polygons:
        o = mat_off[cm.materials[f.material_index].name[2:]]
        if f.material_index == 1 and variant == "suit":
            o = 0.013   # trousers
        for vi in f.vertices:
            vsum[vi] += o
            vcnt[vi] += 1
    bmb = bmesh.new(); bmb.from_mesh(cm); bmb.verts.ensure_lookup_table()
    edge_v = {v.index for v in bmb.verts if v.is_boundary}
    bmb.free()
    inflate(cloth, [(s_ / max(1, c_)) * (0.35 if i in edge_v else 1.0)
                    for i, (s_, c_) in enumerate(zip(vsum, vcnt))])
    # uv for fabrics: box projection in object space; chest decal gets a planar front projection
    bm = bmesh.new(); bm.from_mesh(cm)
    lib.box_uv(bm, 0.3)
    uvl = bm.loops.layers.uv.active
    for f in bm.faces:
        if variant == "suit" and f.material_index == 3:
            for lp in f.loops:
                co = lp.vert.co
                lp[uvl].uv = ((co.x + 0.2) / 0.4, (co.z - (neck_z - 0.45)) / 0.5)
    bm.to_mesh(cm); bm.free()

    meshes = [body, eyes, hair, cloth]
    arm = build_armature(rig, pos)
    for ob in meshes:
        ob.parent = arm
        md = ob.modifiers.new("Armature", "ARMATURE")
        md.object = arm
        ob.data.shade_smooth()
    pose_arms_down(arm, meshes)
    arm["character"] = f"man_{variant}"
    arm["note"] = "faces +Z (glTF); mixamorig skeleton; rest pose = arms down"
    # clean bounds -> feet on z=0
    zmin = min((arm.matrix_world @ v.co).z for v in body.data.vertices)
    for ob in meshes:
        for v in ob.data.vertices:
            v.co.z -= zmin
    for b in arm.data.bones:
        pass
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode="EDIT")
    for e in arm.data.edit_bones:
        e.head.z -= zmin
        e.tail.z -= zmin
    bpy.ops.object.mode_set(mode="OBJECT")
    height = max(v.co.z for v in hair.data.vertices)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    bpy.ops.export_scene.gltf(filepath=out_path, export_format="GLB", export_extras=True, export_yup=True,
                              export_apply=True, export_skins=True, export_animations=False,
                              export_image_format="AUTO", export_tangents=True, export_lights=False)
    tris = sum(len(o.data.polygons) * 2 for o in meshes)
    print(f"{out_path}: {os.path.getsize(out_path) / 1e6:.1f} MB, height {height:.2f} m, ~{tris} tris")
    return arm, meshes


def render_preview(path):
    """Front + 3/4 view, both variants side by side, quick Cycles."""
    lib.reset_scene()
    for i, v in enumerate(("casual", "suit")):
        bpy.ops.import_scene.gltf(filepath=os.path.join(lib.ASSET_DIR, f"man_{v}.glb"))
        for o in bpy.context.selected_objects:
            if o.parent is None:
                o.location.x = -0.5 + i * 1.0
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.samples = 24
    sc.cycles.use_denoising = True
    sc.cycles.time_limit = 60
    sc.render.resolution_x, sc.render.resolution_y = 720, 720
    sc.view_settings.view_transform = "AgX"
    w = bpy.data.worlds.new("W"); sc.world = w; w.use_nodes = True
    w.node_tree.nodes["Background"].inputs["Color"].default_value = (0.02, 0.02, 0.025, 1)
    for n, loc, e in (("Key", (-2, -3, 3), 400), ("Rim", (2, 2, 2.5), 250), ("Fill", (2, -3, 1), 80)):
        ld = bpy.data.lights.new(n, "AREA"); ld.energy = e; ld.size = 1.5
        o = link(bpy.data.objects.new(n, ld)); o.location = loc
        o.rotation_euler = (Vector((0, 0, 1)) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    cd = bpy.data.cameras.new("C"); cd.lens = 50
    cam = link(bpy.data.objects.new("C", cd)); cam.location = (0, -5.2, 1.0)
    cam.rotation_euler = (math.radians(90), 0, 0)
    sc.camera = cam
    sc.render.filepath = path
    bpy.ops.render.render(write_still=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--preview", action="store_true")
    a = ap.parse_args()
    t0 = time.time()
    ensure_vendor()
    if not os.path.exists(os.path.join(lib.TEX_DIR, "skin_orm.png")):
        subprocess.check_call([sys.executable, os.path.join(lib.PIPE, "textures", "character_textures.py")])
    for v in ("casual", "suit"):
        build(v, os.path.join(lib.ASSET_DIR, f"man_{v}.glb"))
    print(f"done in {time.time() - t0:.1f}s")
    if a.preview:
        render_preview(os.path.join(lib.PIPE, "preview_man.png"))


if __name__ == "__main__":
    main()
