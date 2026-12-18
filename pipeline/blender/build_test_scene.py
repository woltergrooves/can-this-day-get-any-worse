#!/usr/bin/env python3
"""Procedurally build the abandoned-hospital test corridor with bpy and export it.

    python3 pipeline/blender/build_test_scene.py [--no-textures-regen] [--preview] [--blend]

Outputs
  web/public/assets/corridor.glb     glTF binary (Y-up, meters, PBR image textures)
  web/public/assets/corridor.json    manifest (spawn, light anchors, doors, colliders)
  pipeline/preview.png               (--preview) small Cycles CPU render, time-boxed
  pipeline/blender/corridor.blend    (--blend) for inspection in the Blender UI

Conventions
  * Blender world: X = across corridor, Y = along corridor (0..20 m), Z = up.
  * glTF / three.js: exporter converts to Y-up: (x, y, z)_blender -> (x, z, -y)_gltf.
    The manifest is written in glTF/three.js coordinates.
  * All UVs are box-projected in object space at real-world scale
    (MAT_TILE_M = metres per texture repeat), so texel density is consistent.
  * Static architecture is joined per material; repeated props (lamps, debris)
    share mesh data so the glTF has one mesh referenced by many nodes (instancing).
  * Materials = Principled BSDF + image textures only (baseColor, normal, ORM with
    occlusion routed through a "glTF Material Output" group) -> exports 1:1.
"""
import argparse
import json
import math
import os
import random
import subprocess
import sys
import time

import bpy  # noqa: E402  (must come before bmesh/mathutils in the pip 'bpy' module)
import bmesh  # noqa: E402
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
PIPE = os.path.dirname(HERE)
ROOT = os.path.dirname(PIPE)
TEX_DIR = os.path.join(PIPE, "textures", "out")
ASSET_DIR = os.path.join(ROOT, "web", "public", "assets")

# ---------------------------------------------------------------- dimensions (m)
W = 3.0          # inner corridor width
H = 3.0          # ceiling height
L = 20.0         # length
WT = 0.20        # wall thickness
WAIN_H = 1.20    # wainscot (tiled dado) height
DOOR_W = 1.10    # doorway opening width
DOOR_H = 2.20    # doorway opening height
X_IN = W / 2     # inner wall face |x|

# (side -1 = left / +1 = right, centre y, state)
DOORS = [
    (-1, 4.5, "closed"),
    (+1, 9.0, "half_open"),
    (-1, 13.0, "doorless"),
    (+1, 16.5, "closed"),
]
LAMP_Y = [2.5, 6.5, 10.5, 14.5, 18.5]
# per-lamp behaviour, consumed by the renderer through the manifest
LAMP_STATE = ["steady", "flicker", "off", "broken_flicker", "off"]

MAT_TILE_M = {  # metres per texture repeat
    "floor_tiles": 2.4, "wainscot_tiles": 1.2, "wall_paint": 2.0, "concrete": 3.0,
    "rusty_metal": 0.8, "old_wood": 1.2, "stained_fabric": 1.0,
}

rnd = random.Random(1985)


# ---------------------------------------------------------------- helpers
def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.unit_settings.system = "METRIC"
    sc.unit_settings.scale_length = 1.0


def b2g(v):
    """Blender Z-up -> glTF Y-up."""
    return [round(v[0], 4), round(v[2], 4), round(-v[1], 4)]


def link(obj):
    bpy.context.scene.collection.objects.link(obj)
    return obj


def box_uv(bm, tile, swap=False):
    """Box projection in object space, metres/tile. swap rotates 90° (grain direction)."""
    uv = bm.loops.layers.uv.verify()
    bm.normal_update()
    for f in bm.faces:
        n = f.normal
        ax = max(range(3), key=lambda i: abs(n[i]))
        s = 1.0 if n[ax] >= 0 else -1.0
        for lp in f.loops:
            c = lp.vert.co
            if ax == 2:
                u, v = c.x * s, c.y
            elif ax == 0:
                u, v = -c.y * s, c.z
            else:
                u, v = c.x * s, c.z
            if swap:
                u, v = v, -u
            lp[uv].uv = (u / tile, v / tile)


def add_box(bm, center, size, rot=None):
    m = Matrix.Translation(Vector(center))
    if rot is not None:
        m = m @ rot
    m = m @ Matrix.Diagonal(Vector((size[0], size[1], size[2], 1.0)))
    return bmesh.ops.create_cube(bm, size=1.0, matrix=m)["verts"]


def add_cyl(bm, p0, p1, r, seg=12, caps=True):
    p0, p1 = Vector(p0), Vector(p1)
    d = p1 - p0
    rot = d.to_track_quat("Z", "Y").to_matrix().to_4x4()
    m = Matrix.Translation((p0 + p1) / 2) @ rot
    return bmesh.ops.create_cone(bm, cap_ends=caps, cap_tris=False, segments=seg,
                                 radius1=r, radius2=r, depth=d.length, matrix=m)["verts"]


def mesh_obj(name, bm, mat_names, tile_mat=None, swap=False, bevel=0.0, bevel_seg=2,
             smooth_angle=35):
    """bmesh -> object. Optional bevel via a real Bevel modifier that is applied
    (evaluated) immediately so the export has no live modifiers."""
    ngons = [f for f in bm.faces if len(f.verts) > 4]
    if ngons:  # tangent export (normal maps) needs tris/quads
        bmesh.ops.triangulate(bm, faces=ngons)
    if tile_mat:
        box_uv(bm, MAT_TILE_M[tile_mat], swap)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    for mn in mat_names:
        me.materials.append(MATS[mn])
    ob = link(bpy.data.objects.new(name, me))
    if bevel > 0:
        md = ob.modifiers.new("Bevel", "BEVEL")
        md.width = bevel
        md.segments = bevel_seg
        md.limit_method = "ANGLE"
        md.harden_normals = False
        apply_modifiers(ob)
    me = ob.data
    me.shade_smooth()
    me.set_sharp_from_angle(angle=math.radians(smooth_angle))
    return ob


def apply_modifiers(ob):
    dg = bpy.context.evaluated_depsgraph_get()
    new = bpy.data.meshes.new_from_object(ob.evaluated_get(dg))
    old = ob.data
    ob.modifiers.clear()
    ob.data = new
    name = old.name
    if old.users == 0:
        bpy.data.meshes.remove(old)
    new.name = name


def join(objs, name):
    """Join objects (keeps per-material slots)."""
    objs = [o for o in objs if o]
    with bpy.context.temp_override(active_object=objs[0], object=objs[0],
                                   selected_objects=objs, selected_editable_objects=objs):
        bpy.ops.object.join()
    objs[0].name = name
    objs[0].data.name = name
    return objs[0]


# ---------------------------------------------------------------- materials
MATS = {}


def gltf_output_group():
    name = "glTF Material Output"
    if name in bpy.data.node_groups:
        return bpy.data.node_groups[name]
    g = bpy.data.node_groups.new(name, "ShaderNodeTree")
    g.interface.new_socket("Occlusion", in_out="INPUT", socket_type="NodeSocketFloat")
    return g


def load_img(path, non_color):
    img = bpy.data.images.load(path, check_existing=True)
    img.colorspace_settings.name = "Non-Color" if non_color else "sRGB"
    return img


def pbr_material(name, tex):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial"); out.location = (600, 0)
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled"); bsdf.location = (250, 0)
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    base = nt.nodes.new("ShaderNodeTexImage"); base.location = (-400, 300)
    base.image = load_img(os.path.join(TEX_DIR, f"{tex}_albedo.png"), False)
    nt.links.new(base.outputs["Color"], bsdf.inputs["Base Color"])
    orm = nt.nodes.new("ShaderNodeTexImage"); orm.location = (-400, 0)
    orm.image = load_img(os.path.join(TEX_DIR, f"{tex}_orm.png"), True)
    sep = nt.nodes.new("ShaderNodeSeparateColor"); sep.location = (-100, 0)
    nt.links.new(orm.outputs["Color"], sep.inputs["Color"])
    nt.links.new(sep.outputs["Green"], bsdf.inputs["Roughness"])
    nt.links.new(sep.outputs["Blue"], bsdf.inputs["Metallic"])
    grp = nt.nodes.new("ShaderNodeGroup"); grp.node_tree = gltf_output_group()
    grp.location = (250, -400)
    nt.links.new(sep.outputs["Red"], grp.inputs["Occlusion"])
    nrm = nt.nodes.new("ShaderNodeTexImage"); nrm.location = (-400, -300)
    nrm.image = load_img(os.path.join(TEX_DIR, f"{tex}_normal.png"), True)
    nmap = nt.nodes.new("ShaderNodeNormalMap"); nmap.location = (-100, -300)
    nt.links.new(nrm.outputs["Color"], nmap.inputs["Color"])
    nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])
    return m


def emissive_material(name, color, strength):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = 0.3
    b.inputs["Emission Color"].default_value = (*color, 1)
    b.inputs["Emission Strength"].default_value = strength
    return m


def build_materials():
    for key in MAT_TILE_M:
        MATS[key] = pbr_material("M_" + key, key)
    MATS["tube_on"] = emissive_material("M_tube_on", (0.85, 0.95, 1.0), 6.0)
    MATS["tube_off"] = emissive_material("M_tube_off", (0.55, 0.57, 0.55), 0.0)


# ---------------------------------------------------------------- architecture
COLLIDERS = []  # (min, max) in blender coords


def collider(cmin, cmax, name):
    COLLIDERS.append((name, cmin, cmax))


def wall_intervals(side):
    cuts = sorted((y - DOOR_W / 2, y + DOOR_W / 2) for s, y, _ in DOORS if s == side)
    segs, y = [], 0.0
    for a, b in cuts:
        segs.append((y, a))
        y = b
    segs.append((y, L))
    return segs, cuts


def build_shell():
    paint, wain, rail = bmesh.new(), bmesh.new(), bmesh.new()
    for side in (-1, 1):
        xc = side * (X_IN + WT / 2)
        segs, cuts = wall_intervals(side)
        for y0, y1 in segs:
            ln, yc = y1 - y0, (y0 + y1) / 2
            add_box(paint, (xc, yc, (WAIN_H + H) / 2), (WT, ln, H - WAIN_H))
            # tiled dado 1.5 cm proud of the paint
            add_box(wain, (xc - side * 0.0075, yc, WAIN_H / 2), (WT + 0.015, ln, WAIN_H))
            add_box(rail, (side * (X_IN - 0.02), yc, WAIN_H + 0.03), (0.05, ln, 0.06))
            collider((xc - WT / 2, y0, 0), (xc + WT / 2, y1, H), f"wall_{side}_{y0:.1f}")
        for a, b in cuts:  # lintel above each doorway
            add_box(paint, (xc, (a + b) / 2, (DOOR_H + H) / 2), (WT, b - a, H - DOOR_H))
    # end walls (full width incl. wall thickness)
    for y in (-WT / 2, L + WT / 2):
        add_box(paint, (0, y, (WAIN_H + H) / 2), (W + 2 * WT, WT, H - WAIN_H))
        inner = 1 if y < 0 else -1
        add_box(wain, (0, y + inner * 0.0075, WAIN_H / 2), (W, WT + 0.015, WAIN_H))
        add_box(rail, (0, y + inner * (WT / 2 + 0.02), WAIN_H + 0.03), (W, 0.05, 0.06))
        collider((-X_IN - WT, y - WT / 2, 0), (X_IN + WT, y + WT / 2, H), f"endwall_{y:.1f}")
    objs = [
        mesh_obj("Arch_Wall_Paint", paint, ["wall_paint"], "wall_paint"),
        mesh_obj("Arch_Wall_Wainscot", wain, ["wainscot_tiles"], "wainscot_tiles"),
        mesh_obj("Arch_ChairRail", rail, ["old_wood"], "old_wood", bevel=0.008),
    ]
    # floor & ceiling, subdivided 1 m grid (helps vertex fog / per-vertex effects)
    fl = bmesh.new()
    bmesh.ops.create_grid(fl, x_segments=3, y_segments=20, size=0.5,
                          matrix=Matrix.Translation((0, L / 2, 0)) @ Matrix.Diagonal((W, L, 1, 1)))
    objs.append(mesh_obj("Arch_Floor", fl, ["floor_tiles"], "floor_tiles"))
    cl = bmesh.new()
    bmesh.ops.create_grid(cl, x_segments=3, y_segments=20, size=0.5,
                          matrix=Matrix.Translation((0, L / 2, H)) @ Matrix.Diagonal((W, L, 1, 1)))
    bmesh.ops.reverse_faces(cl, faces=cl.faces)  # face down
    objs.append(mesh_obj("Arch_Ceiling", cl, ["concrete"], "concrete"))
    collider((-X_IN, 0, -0.2), (X_IN, L, 0), "floor")
    return objs


def build_room(side, yc, name):
    """Small 3x3.5 m dark room behind a doorway (inward-facing box, no corridor wall)."""
    x0 = side * (X_IN + WT)
    x1 = side * (X_IN + WT + 3.0)
    y0, y1 = yc - 1.75, yc + 1.75
    pts = {"xmin": min(x0, x1), "xmax": max(x0, x1)}
    walls, floor, ceil = bmesh.new(), bmesh.new(), bmesh.new()
    T = 0.1
    add_box(walls, ((x0 + x1) / 2, y0 - T / 2, H / 2), (3.0, T, H))
    add_box(walls, ((x0 + x1) / 2, y1 + T / 2, H / 2), (3.0, T, H))
    add_box(walls, (x1 + side * T / 2, yc, H / 2), (T, 3.5 + 2 * T, H))
    add_box(floor, ((x0 + x1) / 2, yc, -T / 2), (3.0, 3.5, T))
    add_box(ceil, ((x0 + x1) / 2, yc, H + T / 2), (3.0, 3.5, T))
    collider((pts["xmin"], y0 - T, 0), (pts["xmax"], y0, H), name + "_w0")
    collider((pts["xmin"], y1, 0), (pts["xmax"], y1 + T, H), name + "_w1")
    collider((min(x1, x1 + side * T), y0, 0), (max(x1, x1 + side * T), y1, H), name + "_w2")
    collider((pts["xmin"], y0, -0.2), (pts["xmax"], y1, 0), name + "_floor")
    # the corridor wall's outer face is the 4th wall; fill its door-side gaps
    return [mesh_obj(name + "_Walls", walls, ["wall_paint"], "wall_paint"),
            mesh_obj(name + "_Floor", floor, ["floor_tiles"], "floor_tiles"),
            mesh_obj(name + "_Ceiling", ceil, ["concrete"], "concrete")]


# ---------------------------------------------------------------- doors
_door_mesh = None
_frame_mesh = None
INTERACTIVES = []


def door_mesh():
    """Door slab in local space: hinge edge at origin, door extends along +X."""
    global _door_mesh
    if _door_mesh:
        return _door_mesh
    w, t, h = DOOR_W - 0.06, 0.045, DOOR_H - 0.03
    slab = bmesh.new()
    add_box(slab, (w / 2, 0, h / 2 + 0.01), (w, t, h))
    # raised panels both sides
    for sy in (-1, 1):
        add_box(slab, (w / 2, sy * (t / 2 + 0.006), h * 0.30), (w * 0.72, 0.012, h * 0.42))
        add_box(slab, (w / 2, sy * (t / 2 + 0.006), h * 0.75), (w * 0.72, 0.012, h * 0.34))
    wood = mesh_obj("Door_Slab", slab, ["old_wood"], "old_wood", swap=True, bevel=0.004)
    hw = bmesh.new()
    for sy in (-1, 1):
        add_cyl(hw, (w - 0.07, 0, 1.0), (w - 0.07, sy * 0.07, 1.0), 0.012)
        add_cyl(hw, (w - 0.07, sy * 0.07, 1.0), (w - 0.2, sy * 0.07, 1.0), 0.011)
        add_box(hw, (w - 0.07, sy * (t / 2 + 0.003), 1.0), (0.05, 0.006, 0.2))
    for z in (0.25, h - 0.25):  # hinges
        add_cyl(hw, (0, 0, z - 0.06), (0, 0, z + 0.06), 0.012)
    metal = mesh_obj("Door_Hardware", hw, ["rusty_metal"], "rusty_metal")
    ob = join([wood, metal], "Door_Mesh_Tmp")
    _door_mesh = ob.data
    _door_mesh.name = "Door"
    bpy.data.objects.remove(ob)
    return _door_mesh


def frame_mesh():
    """Steel door frame in local space: doorway centred on origin along X, wall along X."""
    global _frame_mesh
    if _frame_mesh:
        return _frame_mesh
    bm = bmesh.new()
    fw, depth = 0.07, WT + 0.04
    add_box(bm, (-DOOR_W / 2 - fw / 2 + 0.02, 0, DOOR_H / 2), (fw, depth, DOOR_H))
    add_box(bm, (DOOR_W / 2 + fw / 2 - 0.02, 0, DOOR_H / 2), (fw, depth, DOOR_H))
    add_box(bm, (0, 0, DOOR_H + fw / 2 - 0.02), (DOOR_W + 2 * fw - 0.04, depth, fw))
    ob = mesh_obj("DoorFrame_Tmp", bm, ["rusty_metal"], "rusty_metal", bevel=0.006)
    _frame_mesh = ob.data
    _frame_mesh.name = "DoorFrame"
    bpy.data.objects.remove(ob)
    return _frame_mesh


def build_doors():
    out = []
    for i, (side, yc, state) in enumerate(DOORS, 1):
        xw = side * (X_IN + WT / 2)
        fr = link(bpy.data.objects.new(f"DoorFrame_{i:02d}", frame_mesh()))
        fr.location = (xw, yc, 0)
        fr.rotation_euler = (0, 0, math.pi / 2)
        out.append(fr)
        if state == "doorless":
            continue
        d = link(bpy.data.objects.new(f"Door_{i:02d}", door_mesh()))
        hinge = Vector((xw, yc - (DOOR_W - 0.06) / 2, 0))
        d.location = hinge
        closed = math.pi / 2                    # slab along +Y
        open_full = closed - side * math.radians(95)   # swings away from corridor
        yaw = closed if state == "closed" else closed - side * math.radians(38)
        d.rotation_euler = (0, 0, yaw)
        d["interactive"] = "door"
        d["state"] = state
        out.append(d)
        INTERACTIVES.append({
            "node": d.name, "type": "door", "state": state,
            "hinge": b2g(hinge), "axis": [0, 1, 0],
            "yawClosed": round(closed, 4), "yawOpen": round(open_full, 4), "yaw": round(yaw, 4),
            "note": "node origin is the hinge; rotate node about +Y (glTF) to animate",
        })
        if state == "closed":
            collider((xw - 0.05, yc - DOOR_W / 2, 0), (xw + 0.05, yc + DOOR_W / 2, DOOR_H), d.name)
    # far end: closed double-door look (frame + door against the wall, no opening)
    fr = link(bpy.data.objects.new("DoorFrame_End", frame_mesh()))
    fr.location = (0, L + 0.06, 0)
    out.append(fr)
    d = link(bpy.data.objects.new("Door_End", door_mesh()))
    d.location = (-(DOOR_W - 0.06) / 2, L - 0.035, 0)
    d["interactive"] = "door"
    d["state"] = "locked"
    INTERACTIVES.append({"node": "Door_End", "type": "door", "state": "locked",
                         "hinge": b2g(d.location), "axis": [0, 1, 0],
                         "yawClosed": 0.0, "yawOpen": 0.0, "yaw": 0.0})
    out.append(d)
    return out


# ---------------------------------------------------------------- lamps
LIGHTS = []


def build_lamps():
    hb = bmesh.new()
    add_box(hb, (0, 0, -0.045), (0.28, 1.25, 0.07))
    add_box(hb, (0, 0.6, -0.1), (0.24, 0.03, 0.06))   # end caps / tube holders
    add_box(hb, (0, -0.6, -0.1), (0.24, 0.03, 0.06))
    housing = mesh_obj("LampHousing", hb, ["rusty_metal"], "rusty_metal", bevel=0.01)
    hmesh = housing.data
    bpy.data.objects.remove(housing)
    tb = bmesh.new()
    for x in (-0.06, 0.06):
        add_cyl(tb, (x, -0.58, -0.105), (x, 0.58, -0.105), 0.016, seg=10)
    tubes_on = mesh_obj("LampTubes", tb, ["tube_on"], None)
    ton = tubes_on.data
    bpy.data.objects.remove(tubes_on)
    toff = ton.copy(); toff.name = "LampTubes_Off"
    toff.materials[0] = MATS["tube_off"]
    tb2 = bmesh.new()  # broken: one tube only, snapped
    add_cyl(tb2, (0.06, -0.58, -0.105), (0.06, 0.15, -0.105), 0.016, seg=10)
    broken = mesh_obj("LampTubes_Broken", tb2, ["tube_on"], None)
    tbroken = broken.data
    bpy.data.objects.remove(broken)

    out = []
    for i, (y, state) in enumerate(zip(LAMP_Y, LAMP_STATE), 1):
        root = link(bpy.data.objects.new(f"Lamp_{i:02d}", None))
        root.empty_display_type = "PLAIN_AXES"
        root.location = (0, y, H)
        h = link(bpy.data.objects.new(f"Lamp_{i:02d}_Housing", hmesh)); h.parent = root
        tmesh = {"off": toff, "broken_flicker": tbroken}.get(state, ton)
        t = link(bpy.data.objects.new(f"Lamp_{i:02d}_Tubes", tmesh)); t.parent = root
        t["emissive"] = state != "off"
        pos = Vector((0, y, H - 0.25))
        if state == "broken_flicker":
            # hangs from its +Y end, swung down ~40°
            root.location = (0, y + 0.6, H)
            for c in (h, t):
                c.location = (0, -0.6, 0)
            root.rotation_euler = (math.radians(40), 0, math.radians(6))
            pos = Vector((0.05, y + 0.6 - 0.6 * math.cos(math.radians(40)),
                          H - 0.6 * math.sin(math.radians(40)) - 0.2))
            chain = bmesh.new()
            add_cyl(chain, (0, y - 0.6, H), (0, y - 0.55, H - 0.55), 0.004, seg=6)
            out.append(mesh_obj(f"Lamp_{i:02d}_Wire", chain, ["rusty_metal"], "rusty_metal"))
        root["light_anchor"] = True
        root["light_state"] = state
        out += [root, h, t]
        LIGHTS.append({
            "id": f"lamp_{i:02d}", "node": root.name, "tubeNode": t.name, "type": "fluorescent",
            "position": b2g(pos), "color": [0.85, 0.95, 1.0],
            "intensity": 0.0 if state == "off" else (6.0 if state == "steady" else 4.0),
            "range": 7.0, "state": state,
            "flicker": state in ("flicker", "broken_flicker"),
            "castShadow": state in ("steady", "broken_flicker"),
        })
    return out


# ---------------------------------------------------------------- props
def build_pipe():
    bm = bmesh.new()
    x, z = X_IN - 0.25, H - 0.18
    add_cyl(bm, (x, 0, z), (x, L, z), 0.055, seg=16, caps=False)
    for y in range(1, int(L), 3):
        add_cyl(bm, (x, y, z - 0.07), (x, y, H), 0.012, seg=8)
        add_cyl(bm, (x, y - 0.03, z), (x, y + 0.03, z), 0.068, seg=16)
    return mesh_obj("Prop_CeilingPipe", bm, ["rusty_metal"], "rusty_metal")


def build_gurney():
    Lg, Wg, Hg = 1.95, 0.62, 0.78
    fr = bmesh.new()
    r = 0.016
    for sx in (-1, 1):  # long rails top + bottom
        x = sx * Wg / 2
        add_cyl(fr, (x, -Lg / 2, Hg), (x, Lg / 2, Hg), r)
        add_cyl(fr, (x, -Lg / 2 + 0.1, 0.28), (x, Lg / 2 - 0.1, 0.28), r)
        for sy in (-1, 1):  # legs
            y = sy * (Lg / 2 - 0.1)
            add_cyl(fr, (x, y, 0.13), (x, y, Hg), r)
    for sy in (-1, 1):  # cross bars
        add_cyl(fr, (-Wg / 2, sy * Lg / 2, Hg), (Wg / 2, sy * Lg / 2, Hg), r)
        add_cyl(fr, (-Wg / 2, sy * (Lg / 2 - 0.1), 0.28), (Wg / 2, sy * (Lg / 2 - 0.1), 0.28), r)
    # head-end push bar
    add_cyl(fr, (-Wg / 2, Lg / 2, Hg), (-Wg / 2, Lg / 2 + 0.02, Hg + 0.25), r)
    add_cyl(fr, (Wg / 2, Lg / 2, Hg), (Wg / 2, Lg / 2 + 0.02, Hg + 0.25), r)
    add_cyl(fr, (-Wg / 2, Lg / 2 + 0.02, Hg + 0.25), (Wg / 2, Lg / 2 + 0.02, Hg + 0.25), r)
    # casters
    for sx in (-1, 1):
        for sy in (-1, 1):
            x, y = sx * Wg / 2, sy * (Lg / 2 - 0.1)
            add_box(fr, (x, y, 0.115), (0.04, 0.05, 0.03))
            add_cyl(fr, (x - 0.015, y + 0.02, 0.065), (x + 0.015, y + 0.02, 0.065), 0.055, seg=14)
    add_box(fr, (0, 0, 0.29), (Wg, Lg - 0.2, 0.012))  # lower tray
    frame = mesh_obj("Gurney_Frame", fr, ["rusty_metal"], "rusty_metal")
    mt = bmesh.new()
    add_box(mt, (0, -0.05, Hg + 0.07), (Wg - 0.04, Lg - 0.15, 0.11))
    mat = mesh_obj("Gurney_Mattress", mt, ["stained_fabric"], "stained_fabric",
                   bevel=0.035, bevel_seg=4, smooth_angle=60)
    g = join([frame, mat], "Prop_Gurney")
    g.location = (-0.85, 7.3, 0)
    g.rotation_euler = (0, 0, math.radians(8))
    g["prop"] = "gurney"
    collider((-0.85 - 0.45, 7.3 - 1.05, 0), (-0.85 + 0.45, 7.3 + 1.05, 1.0), "gurney")
    return g


def build_debris():
    out = []
    # plaster chunk: one shared mesh, many linked instances
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=1, radius=0.5)
    r2 = random.Random(3)
    for v in bm.verts:
        v.co *= 0.75 + 0.5 * r2.random()
    bmesh.ops.scale(bm, vec=(1.0, 0.8, 0.45), verts=bm.verts)
    chunk = mesh_obj("Debris_Chunk", bm, ["wall_paint"], "wall_paint", smooth_angle=20)
    cm = chunk.data
    bpy.data.objects.remove(chunk)
    n = 0
    for _ in range(30):
        side = rnd.choice((-1, 1))
        y = rnd.uniform(0.8, L - 0.8)
        x = side * (X_IN - rnd.uniform(0.05, 0.5) ** 1.5)
        if abs(y - 14.5) < 2 and rnd.random() < 0.7:  # pile under broken lamp
            x = rnd.uniform(-0.6, 0.6)
        s = rnd.uniform(0.04, 0.16)
        n += 1
        o = link(bpy.data.objects.new(f"Debris_Chunk_{n:02d}", cm))
        o.location = (x, y, s * 0.18)
        o.rotation_euler = (rnd.uniform(-0.3, 0.3), rnd.uniform(-0.3, 0.3), rnd.uniform(0, 6.28))
        o.scale = (s, s, s)
        out.append(o)
    # fallen ceiling slabs
    bm = bmesh.new()
    add_box(bm, (0, 0, 0), (0.6, 0.6, 0.02))
    slab = mesh_obj("Debris_CeilingSlab", bm, ["concrete"], "concrete", bevel=0.004)
    sm = slab.data
    bpy.data.objects.remove(slab)
    for i, (x, y, rx, rz) in enumerate([(0.3, 14.1, 0.05, 0.4), (-0.4, 15.2, 0.25, 1.1),
                                        (0.9, 13.6, -0.1, 2.2)], 1):
        o = link(bpy.data.objects.new(f"Debris_CeilingSlab_{i:02d}", sm))
        o.location = (x, y, 0.02 + 0.12 * abs(math.sin(rx)))
        o.rotation_euler = (rx, 0.02, rz)
        out.append(o)
    # planks
    bm = bmesh.new()
    add_box(bm, (0, 0, 0), (0.1, 1.3, 0.025))
    plank = mesh_obj("Debris_Plank", bm, ["old_wood"], "old_wood", swap=True, bevel=0.004)
    pm = plank.data
    bpy.data.objects.remove(plank)
    for i, (x, y, rz, tilt) in enumerate([(1.25, 11.6, 0.15, 0.55), (-1.0, 16.0, 1.3, 0.0),
                                          (-0.9, 15.8, 1.45, 0.0)], 1):
        o = link(bpy.data.objects.new(f"Debris_Plank_{i:02d}", pm))
        o.location = (x, y, 0.0125 + (0.45 if tilt else 0) + (0.025 if i == 3 else 0))
        o.rotation_euler = (tilt, 0, rz)
        out.append(o)
    return out


def add_markers():
    sp = link(bpy.data.objects.new("Spawn", None))
    sp.location = (0, 1.0, 0)
    sp["spawn"] = True
    return sp


# ---------------------------------------------------------------- export
def export(glb):
    os.makedirs(os.path.dirname(glb), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=glb, export_format="GLB", export_extras=True, export_yup=True,
        export_apply=True, export_lights=False, export_cameras=False,
        export_image_format="AUTO", export_tangents=True, export_materials="EXPORT",
        use_selection=False)


def write_manifest(path):
    cols = []
    for name, a, b in COLLIDERS:
        ga, gb = b2g(a), b2g(b)
        cols.append({"name": name, "min": [min(ga[i], gb[i]) for i in range(3)],
                     "max": [max(ga[i], gb[i]) for i in range(3)]})
    man = {
        "version": 1,
        "scene": "corridor",
        "glb": "corridor.glb",
        "glbOptimized": "corridor.opt.glb",
        "units": "meters",
        "coordinateSystem": "glTF / three.js: +Y up, corridor runs from z=0 towards z=-20",
        "spawn": {"node": "Spawn", "position": b2g((0, 1.0, 1.65)), "eyeHeight": 1.65,
                  "yaw": 0.0, "lookAt": b2g((0, 10.0, 1.6))},
        "bounds": {"min": b2g((-X_IN, L, 0)), "max": b2g((X_IN, 0, H))},
        "lights": LIGHTS,
        "interactives": INTERACTIVES,
        "colliders": cols,
        "materials": {k: f"M_{k}" for k in MAT_TILE_M},
        "notes": [
            "Lamp_xx empties are light anchors (extras.light_anchor); tube meshes use M_tube_on "
            "(emissive) – modulate material.emissiveIntensity for flicker.",
            "No punctual lights are exported; create them from 'lights'.",
            "Door nodes have their origin on the hinge; animate rotation.y between yawClosed and yawOpen.",
            "Colliders are axis-aligned boxes (world space) for walls, floor, closed doors and the gurney.",
        ],
    }
    with open(path, "w") as f:
        json.dump(man, f, indent=2)


def render_preview(path, time_limit=90):
    """Small Cycles CPU render, time-boxed. Adds temporary lights (not exported)."""
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = 24
    sc.cycles.time_limit = time_limit
    sc.cycles.use_denoising = True
    sc.cycles.max_bounces = 3
    sc.render.resolution_x, sc.render.resolution_y = 960, 540
    sc.render.film_transparent = False
    sc.view_settings.view_transform = "AgX"
    sc.view_settings.look = "AgX - Punchy" if "AgX - Punchy" in [
        i.identifier for i in sc.view_settings.bl_rna.properties["look"].enum_items] else "None"
    sc.view_settings.exposure = 0.5
    world = bpy.data.worlds.new("W"); world.use_nodes = True
    world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.002, 0.002, 0.003, 1)
    sc.world = world
    for lt in LIGHTS:
        if lt["intensity"] <= 0:
            continue
        p = lt["position"]
        ld = bpy.data.lights.new(lt["id"], "AREA")
        ld.shape = "RECTANGLE"; ld.size = 0.25; ld.size_y = 1.2
        ld.energy = 120 if lt["state"] == "steady" else 70
        ld.color = (0.85, 0.95, 1.0)
        o = link(bpy.data.objects.new(lt["id"], ld))
        o.location = (p[0], -p[2], p[1] - 0.02)
    cam_d = bpy.data.cameras.new("Cam"); cam_d.lens = 22
    cam = link(bpy.data.objects.new("PreviewCam", cam_d))
    cam.location = (0.35, 0.6, 1.6)
    cam.rotation_euler = (math.radians(88), 0, math.radians(-3))
    sc.camera = cam
    sc.render.filepath = path
    sc.render.image_settings.file_format = "PNG"
    bpy.ops.render.render(write_still=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-textures-regen", action="store_true")
    ap.add_argument("--preview", action="store_true", help="render pipeline/preview.png")
    ap.add_argument("--blend", action="store_true", help="also save corridor.blend")
    ap.add_argument("--out", default=os.path.join(ASSET_DIR, "corridor.glb"))
    a = ap.parse_args()
    t0 = time.time()
    if not a.no_textures_regen or not os.path.exists(os.path.join(TEX_DIR, "old_wood_orm.png")):
        subprocess.check_call([sys.executable, os.path.join(PIPE, "textures", "procedural_textures.py"),
                               "--out", TEX_DIR])
    reset_scene()
    build_materials()
    build_shell()
    build_room(+1, 9.0, "Room_B")
    build_room(-1, 13.0, "Room_C")
    build_doors()
    build_lamps()
    build_pipe()
    build_gurney()
    build_debris()
    add_markers()
    export(a.out)
    write_manifest(os.path.splitext(a.out)[0] + ".json")
    print(f"exported {a.out} ({os.path.getsize(a.out) / 1e6:.1f} MB) in {time.time() - t0:.1f}s")
    if a.blend:
        bpy.ops.wm.save_as_mainfile(filepath=os.path.join(HERE, "corridor.blend"))
    if a.preview:
        t1 = time.time()
        render_preview(os.path.join(PIPE, "preview.png"))
        print(f"preview rendered in {time.time() - t1:.1f}s")


if __name__ == "__main__":
    main()
