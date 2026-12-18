#!/usr/bin/env python3
"""Level 1 "Can This Day Get Any Worse": modest single-storey suburban house + plot.

    python3 pipeline/blender/build_house.py [--no-textures-regen] [--preview] [--man PATH.glb] [--blend]

Outputs  web/public/assets/house.glb, house.json  (+ pipeline/preview_house.png with --preview)

Blender frame (metres): X = east, Y = north/back (garden at +Y, street at -Y), Z = up.
glTF/three.js: (x, y, z)_blender -> (x, z, -y). Manifest is in glTF coordinates.

Plan (house outer footprint x 0..12, y 0..9, floor z=0, ceiling 2.6, ground z=-0.15)
  front band y<3 : bedroom W | hallway (x 5.1..6.9, front door) | bedroom E   (bedrooms closed)
  back  band     : living room W (TV on y=3.1 wall, sofa faces TV, sliding door to garden behind)
                   bathroom behind hall (closed) | kitchen E (counter+sink under window, back door)
  garden y 9..20 fenced, front yard / driveway / car y -7..0, street y < -8.5
"""
import argparse
import json
import math
import os
import random
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy  # noqa: E402
import bmesh  # noqa: E402
from mathutils import Euler, Matrix, Vector  # noqa: E402

import lib  # noqa: E402
from lib import (MATS, add_box, add_box_mm, add_cyl, add_sphere, add_torus, b2g, empty,  # noqa: E402
                 extrude_profile, flat, instance, join, link, mesh_obj, pbr, take_mesh,
                 yaw_from_dir_blender)

rnd = random.Random(2026)
H = 2.6          # ceiling
GROUND = -0.15
COLLIDERS = []
INTERACTIVES = []
LIGHTS = []
ANCHORS = {}


def solid(name, mn, mx):
    COLLIDERS.append((name, tuple(mn), tuple(mx)))


# ------------------------------------------------------------------ materials
def build_materials():
    T = {  # name: (texture, metres per repeat)
        "brick": 0.9, "int_paint": 1.5, "ceiling_paint": 2.0, "wood_floor": 1.6,
        "kitchen_tiles": 1.2, "backsplash": 0.6, "cabinet": 1.0, "front_door_paint": 1.0,
        "counter": 1.0, "steel": 0.5, "plastic_black": 0.5, "sofa_fabric": 0.8, "rug": 1.2,
        "roof_tiles": 2.0, "grass": 3.0, "pavers": 1.6, "asphalt": 4.0, "fence_wood": 1.0,
        "bark": 1.0, "leaves": 1.5, "concrete_clean": 2.0, "car_paint": 1.5, "rubber": 0.5,
        "car_interior": 0.6, "cardboard": 0.4, "doormat": 0.5,
    }
    for n, t in T.items():
        pbr(n, n, t, double_sided=n in ("leaves",))
    pbr("note", "note", 1.0, double_sided=True)
    pbr("tv_screen", "tv_screen", 1.0, emissive="albedo", emissive_strength=1.0)
    flat("glass", (0.55, 0.62, 0.62), rough=0.04, alpha=0.14, double_sided=True)
    flat("glass_dark", (0.03, 0.035, 0.04), rough=0.08, metal=0.2)
    flat("car_glass", (0.05, 0.06, 0.07), rough=0.03, alpha=0.55, double_sided=True)
    flat("lamp_warm", (1, 0.85, 0.6), emission=(1, 0.8, 0.55), strength=4.0)
    flat("lamp_cool", (0.9, 0.95, 1), emission=(0.9, 0.95, 1), strength=3.0)
    flat("street_sodium", (1, 0.75, 0.45), emission=(1, 0.65, 0.35), strength=6.0)
    flat("lampshade", (0.85, 0.8, 0.7), rough=0.8, double_sided=True)
    flat("headlight", (0.85, 0.85, 0.82), rough=0.05, metal=0.3)
    flat("taillight", (0.45, 0.02, 0.02), rough=0.1)
    flat("timer_screen", (0.02, 0.0, 0.0), emission=(1.0, 0.05, 0.02), strength=0.0)


# ------------------------------------------------------------------ walls
def wall(bm, axis, a0, a1, t0, t1, z0, z1, openings=(), name="wall", collide=True):
    """Axis-aligned wall running along `axis` ('x' or 'y') from a0..a1, thickness t0..t1.
    openings: (start, end, sill, top) along the run axis."""
    def B(r0, r1, zz0, zz1):
        if r1 - r0 < 1e-4 or zz1 - zz0 < 1e-4:
            return
        if axis == "x":
            mn, mx = (r0, t0, zz0), (r1, t1, zz1)
        else:
            mn, mx = (t0, r0, zz0), (t1, r1, zz1)
        add_box_mm(bm, mn, mx)
        if collide and (zz0 < 1.8 and zz1 > 0.3):
            solid(name, mn, mx)
    pos = a0
    for s, e, sill, top in sorted(openings):
        B(pos, s, z0, z1)
        B(s, e, z0, sill)
        B(s, e, top, z1)
        pos = e
    B(pos, a1, z0, z1)


FRONT_OPEN = [(1.5, 3.5, 0.9, 2.1), (5.55, 6.45, 0, 2.1), (8.5, 10.5, 0.9, 2.1)]
BACK_OPEN = [(1.0, 4.0, 0, 2.2), (5.6, 6.4, 1.5, 2.0), (8.0, 9.6, 1.05, 2.1), (10.3, 11.2, 0, 2.1)]
HALL_W_OPEN = [(1.2, 2.1, 0, 2.05), (3.9, 5.1, 0, 2.1)]
HALL_E_OPEN = [(1.2, 2.1, 0, 2.05), (3.9, 5.1, 0, 2.1)]
HALL_BACK_OPEN = [(5.55, 6.45, 0, 2.05)]


def build_shell():
    brick, paint = bmesh.new(), bmesh.new()
    zb0, zb1 = GROUND, 2.75
    # exterior: brick skin (0.11) + plastered inner leaf (0.19)
    wall(brick, "x", 0, 12, 0, 0.11, zb0, zb1, FRONT_OPEN, "ext_front")
    wall(brick, "x", 0, 12, 8.89, 9.0, zb0, zb1, BACK_OPEN, "ext_back")
    wall(brick, "y", 0.11, 8.89, 0, 0.11, zb0, zb1, (), "ext_west")
    wall(brick, "y", 0.11, 8.89, 11.89, 12, zb0, zb1, (), "ext_east")
    wall(paint, "x", 0.11, 11.89, 0.11, 0.3, 0, H, FRONT_OPEN, "ext_front_in")
    wall(paint, "x", 0.11, 11.89, 8.7, 8.89, 0, H, BACK_OPEN, "ext_back_in")
    wall(paint, "y", 0.3, 8.7, 0.11, 0.3, 0, H, (), "ext_west_in")
    wall(paint, "y", 0.3, 8.7, 11.7, 11.89, 0, H, (), "ext_east_in")
    # interior partitions
    wall(paint, "x", 0.3, 5.0, 3.0, 3.1, 0, H, (), "int_livingW")
    wall(paint, "x", 7.0, 11.7, 3.0, 3.1, 0, H, (), "int_kitchenE")
    wall(paint, "y", 0.3, 8.7, 5.0, 5.1, 0, H, HALL_W_OPEN, "int_hallW")
    wall(paint, "y", 0.3, 8.7, 6.9, 7.0, 0, H, HALL_E_OPEN, "int_hallE")
    wall(paint, "x", 5.1, 6.9, 6.0, 6.1, 0, H, HALL_BACK_OPEN, "int_hallBack")
    # gables
    for x0, x1 in ((0, 0.3), (11.7, 12)):
        extrude_profile(brick, [(0, 2.75), (9, 2.75), (4.5, 4.45)], x0, x1)
    out = [mesh_obj("House_Brick", brick, ["brick"], "brick"),
           mesh_obj("House_Walls", paint, ["int_paint"], "int_paint")]
    # floors / ceiling
    fl = bmesh.new(); add_box_mm(fl, (0.3, 0.3, -0.05), (11.7, 8.7, 0))
    out.append(mesh_obj("House_Floor_Wood", fl, ["wood_floor"], "wood_floor"))
    kt = bmesh.new(); add_box_mm(kt, (7.0, 3.1, 0), (11.7, 8.7, 0.004))
    out.append(mesh_obj("House_Floor_Kitchen", kt, ["kitchen_tiles"], "kitchen_tiles"))
    cl = bmesh.new()
    bmesh.ops.create_grid(cl, x_segments=1, y_segments=1, size=0.5,
                          matrix=Matrix.Translation((6, 4.5, H)) @ Matrix.Diagonal((11.4, 8.4, 1, 1)))
    bmesh.ops.reverse_faces(cl, faces=cl.faces)
    out.append(mesh_obj("House_Ceiling", cl, ["ceiling_paint"], "ceiling_paint"))
    solid("house_floor", (0.3, 0.3, -0.3), (11.7, 8.7, 0))
    # roof
    rf = bmesh.new()
    extrude_profile(rf, [(-0.5, 2.56), (4.5, 4.45), (4.5, 4.61), (-0.5, 2.72)], -0.4, 12.4)
    extrude_profile(rf, [(4.5, 4.45), (9.5, 2.56), (9.5, 2.72), (4.5, 4.61)], -0.4, 12.4)
    out.append(mesh_obj("House_Roof", rf, ["roof_tiles"], "roof_tiles", smooth_angle=10))
    fas = bmesh.new()
    for y in (-0.52, 9.52):
        add_box_mm(fas, (-0.42, y - 0.03, 2.42), (12.42, y + 0.03, 2.62))
    out.append(mesh_obj("House_Fascia", fas, ["cabinet"], "cabinet"))
    # skirting boards (interior, along main walls)
    sk = bmesh.new()
    for (x0, y0, x1, y1) in [(0.3, 3.1, 5.0, 3.12), (0.3, 8.68, 1.0, 8.7), (4.0, 8.68, 5.0, 8.7),
                             (0.3, 3.1, 0.32, 8.7), (4.98, 5.1, 5.0, 8.7), (7.0, 3.1, 11.7, 3.12),
                             (11.68, 3.1, 11.7, 8.7)]:
        add_box_mm(sk, (x0, y0, 0), (x1, y1, 0.09))
    out.append(mesh_obj("House_Skirting", sk, ["cabinet"], "cabinet"))
    return out


def window(name, axis, a0, a1, t_mid, sill, top, frame_mat="cabinet", depth=0.07, mullion=True):
    """Frame + glass in an opening. axis = run axis of the wall; t_mid = wall-normal coord."""
    fr, gl = bmesh.new(), bmesh.new()
    f = 0.05

    def BB(r0, r1, z0, z1, t0, t1, bm):
        if axis == "x":
            add_box_mm(bm, (r0, t0, z0), (r1, t1, z1))
        else:
            add_box_mm(bm, (t0, r0, z0), (t1, r1, z1))
    t0, t1 = t_mid - depth / 2, t_mid + depth / 2
    BB(a0, a1, sill, sill + f, t0, t1, fr)
    BB(a0, a1, top - f, top, t0, t1, fr)
    BB(a0, a0 + f, sill, top, t0, t1, fr)
    BB(a1 - f, a1, sill, top, t0, t1, fr)
    if mullion and a1 - a0 > 1.2:
        m = (a0 + a1) / 2
        BB(m - f / 2, m + f / 2, sill, top, t0, t1, fr)
    BB(a0 + f, a1 - f, sill + f, top - f, t_mid - 0.003, t_mid + 0.003, gl)
    o1 = mesh_obj(name + "_Frame", fr, [frame_mat], frame_mat, bevel=0.006)
    o2 = mesh_obj(name + "_Glass", gl, ["glass"])
    if sill < 0.05:
        if axis == "x":
            solid(name, (a0, t0, 0), (a1, t1, top))
        else:
            solid(name, (t0, a0, 0), (t1, a1, top))
    return [o1, o2]


def build_windows():
    out = []
    out += window("Win_BedW", "x", 1.5, 3.5, 0.2, 0.9, 2.1)
    out += window("Win_BedE", "x", 8.5, 10.5, 0.2, 0.9, 2.1)
    out += window("Win_Bath", "x", 5.6, 6.4, 8.8, 1.5, 2.0)
    out += window("Win_Kitchen", "x", 8.0, 9.6, 8.8, 1.05, 2.1)
    # sliding door: fixed west pane + sliding east pane on separate tracks
    fr = bmesh.new()
    for (a, b, z0, z1) in [(1.0, 4.0, 0, 0.04), (1.0, 4.0, 2.15, 2.2), (1.0, 1.05, 0, 2.2), (3.95, 4.0, 0, 2.2)]:
        add_box_mm(fr, (a, 8.74, z0), (b, 8.86, z1))
    out.append(mesh_obj("SlidingDoor_Frame", fr, ["plastic_black"], "plastic_black", bevel=0.005))
    for nm, a, b, y in (("SlidingDoor_Fixed", 1.05, 2.55, 8.83), ("SlidingDoor_Slide", 2.45, 3.95, 8.77)):
        pf, pg = bmesh.new(), bmesh.new()
        for (x0, x1, z0, z1) in [(0, 1.5, 0.04, 0.1), (0, 1.5, 2.09, 2.15), (0, 0.06, 0.04, 2.15), (1.44, 1.5, 0.04, 2.15)]:
            add_box_mm(pf, (x0, -0.025, z0), (x1, 0.025, z1))
        add_box_mm(pg, (0.06, -0.004, 0.1), (1.44, 0.004, 2.09))
        o = mesh_obj(nm, pf, ["plastic_black"], "plastic_black", bevel=0.004)
        g = mesh_obj(nm + "_Glass", pg, ["glass"])
        g.parent = o
        o.location = (a, y, 0)
        out += [o, g]
    solid("sliding_door", (1.0, 8.74, 0), (4.0, 8.86, 2.2))
    INTERACTIVES.append({"node": "SlidingDoor_Slide", "type": "sliding_door", "state": "closed",
                         "axis": b2g((1, 0, 0)), "openOffset": -1.35,
                         "note": "translate along axis by openOffset (m) to open"})
    # curtains (gathered, static) beside sliding door, closed curtains on bedroom windows
    cu = bmesh.new()
    for x0 in (0.55, 4.05):
        for i in range(6):
            add_cyl(cu, (x0 + i * 0.07, 8.62, 0.02), (x0 + i * 0.07, 8.62, 2.45), 0.045, seg=8)
    for x0, x1 in ((1.4, 3.6), (8.4, 10.6)):
        for i in range(int((x1 - x0) / 0.09)):
            add_cyl(cu, (x0 + i * 0.09, 0.36, 0.8), (x0 + i * 0.09, 0.36, 2.3), 0.05, seg=8)
    rail = bmesh.new()
    for x0, x1, y in ((0.5, 4.5, 8.62), (1.3, 3.7, 0.36), (8.3, 10.7, 0.36)):
        add_cyl(rail, (x0, y, 2.47), (x1, y, 2.47), 0.012)
    out.append(mesh_obj("Curtains", cu, ["sofa_fabric"], "sofa_fabric", smooth_angle=80))
    out.append(mesh_obj("Curtain_Rails", rail, ["steel"], "steel"))
    return out


# ------------------------------------------------------------------ doors
def door_parts(name, w, h, slab_mat, peephole=False, glass_panel=False, t=0.045):
    """Door with hinge at local origin, slab along +X, thickness along Y.
    Returns (door_obj, handle_obj). Handle origin = spindle (rotate about local Y to rattle)."""
    bm = bmesh.new()
    add_box_mm(bm, (0.005, -t / 2, 0.005), (w, t / 2, h))
    for sy in (-1, 1):  # panel mouldings
        y0 = sy * t / 2
        for (z0, z1) in ((0.15, h * 0.45), (h * 0.52, h - 0.15)):
            if glass_panel and z0 > 1:
                continue
            add_box_mm(bm, (0.14, y0 - 0.004 if sy < 0 else y0, z0), (w - 0.14, y0 if sy < 0 else y0 + 0.004, z1))
    door = mesh_obj(name, bm, [slab_mat], slab_mat, swap=True, bevel=0.003)
    hw = bmesh.new()
    for z in (0.25, h - 0.3, h / 2 + 0.1):
        add_cyl(hw, (0, 0, z - 0.05), (0, 0, z + 0.05), 0.01)
    for sy in (-1, 1):  # escutcheon plates
        add_box_mm(hw, (w - 0.1, sy * t / 2 - 0.004 if sy < 0 else t / 2, 0.88),
                   (w - 0.05, -t / 2 if sy < 0 else t / 2 + 0.004, 1.1))
    if peephole:
        add_cyl(hw, (w / 2, -t / 2 - 0.006, 1.55), (w / 2, t / 2 + 0.006, 1.55), 0.009, seg=12)
    hinges = mesh_obj(name + "_Hardware", hw, ["steel"], "steel")
    hinges.parent = door
    if glass_panel:
        g = bmesh.new()
        add_box_mm(g, (0.16, -0.004, h * 0.55), (w - 0.16, 0.004, h - 0.16))
        gl = mesh_obj(name + "_Glass", g, ["glass"])
        gl.parent = door
    hb = bmesh.new()
    for sy in (-1, 1):
        y = sy * (t / 2 + 0.05)
        add_cyl(hb, (0, 0, 0), (0, y, 0), 0.008)
        add_cyl(hb, (0, y, 0), (-0.13, y, 0), 0.009)
    handle = mesh_obj(name + "_Handle", hb, ["steel"], "steel", smooth_angle=60)
    handle.parent = door
    handle.location = (w - 0.075, 0, 1.0)
    return door, handle


_int_door_mesh = None


def build_doors():
    out = []
    # front door: opening x 5.55..6.45 in front wall (y 0..0.3); swings inward (+Y)
    fd, fh = door_parts("FrontDoor", 0.88, 2.08, "front_door_paint", peephole=True)
    fd.location = (5.56, 0.2, 0.0)
    fd.rotation_euler = (0, 0, 0)
    fd["interactive"] = "door"
    out += [fd, fh]
    INTERACTIVES.append({"node": "FrontDoor", "type": "door", "state": "closed", "handle": "FrontDoor_Handle",
                         "hinge": b2g(fd.location), "axis": [0, 1, 0], "yawClosed": 0.0,
                         "yawOpen": round(math.radians(100), 4),
                         "note": "origin on hinge; rotation.y from yawClosed to yawOpen opens inward"})
    solid("FrontDoor", (5.55, 0.17, 0), (6.45, 0.23, 2.08))
    # peephole camera anchors (children of the door so they follow it)
    ph = empty("Peephole", (0.44, 0.06, 1.55), (math.radians(90), 0, math.pi), parent=fd,
               interactive="peephole", note="inside eye point; looks out to the street (+Z in glTF)")
    pv = empty("Peephole_View", (0.44, -0.35, 1.55), (math.radians(90), 0, math.pi), parent=fd,
               note="camera for the fisheye peephole view, looking out")
    INTERACTIVES.append({"node": "Peephole", "type": "peephole", "viewNode": "Peephole_View",
                         "position": b2g((6.0, 0.26, 1.55)), "viewPosition": b2g((6.0, -0.15, 1.55)),
                         "viewYaw": yaw_from_dir_blender((0, -1, 0)), "fov": 150})
    # back door: opening x 10.3..11.2 in back wall; hinge east side, swings inward (-Y)
    bd, bh = door_parts("BackDoor", 0.88, 2.08, "cabinet", glass_panel=False)
    bd.location = (11.19, 8.79, 0)
    bd.rotation_euler = (0, 0, math.pi)  # slab extends -X from hinge
    bd["interactive"] = "door"
    out += [bd, bh]
    INTERACTIVES.append({"node": "BackDoor", "type": "door", "state": "locked", "handle": "BackDoor_Handle",
                         "hinge": b2g(bd.location), "axis": [0, 1, 0], "yawClosed": round(math.pi, 4),
                         "yawOpen": round(math.pi - math.radians(100), 4),
                         "handleRattle": {"axis": "local Y of handle (door normal)", "angle": 0.6},
                         "note": "BackDoor_Handle origin is the spindle; rotate it for the rattle"})
    solid("BackDoor", (10.3, 8.76, 0), (11.2, 8.82, 2.08))
    # interior doors (closed, shared mesh)
    tmpl, _h = door_parts("InteriorDoor_Tmpl", 0.86, 2.02, "cabinet")
    dm = tmpl.data
    hm = _h.data
    hw_obj = [c for c in tmpl.children if c.name.startswith("InteriorDoor_Tmpl_Hardware")][0]
    hwm = hw_obj.data
    for c in list(tmpl.children):
        bpy.data.objects.remove(c)
    bpy.data.objects.remove(tmpl)
    dm.name, hm.name, hwm.name = "InteriorDoor", "InteriorDoor_Handle", "InteriorDoor_Hardware"
    for i, (loc, rz) in enumerate([((5.05, 1.22, 0), math.pi / 2), ((6.95, 1.22, 0), math.pi / 2),
                                   ((5.57, 6.05, 0), 0)], 1):
        d = instance(f"InteriorDoor_{i:02d}", dm, loc, (0, 0, rz))
        instance(f"InteriorDoor_{i:02d}_Hardware", hwm, (0, 0, 0), parent=d)
        instance(f"InteriorDoor_{i:02d}_Handle", hm, (0.785, 0, 1.0), parent=d)
        out.append(d)
        mn = (loc[0] - 0.03, loc[1], 0) if rz else (loc[0], loc[1] - 0.03, 0)
        mx = (loc[0] + 0.03, loc[1] + 0.86, 2.02) if rz else (loc[0] + 0.86, loc[1] + 0.03, 2.02)
        solid(f"InteriorDoor_{i:02d}", mn, mx)
    # architraves around every door opening (inside)
    ar = bmesh.new()

    def arch_x(a0, a1, y, top, side):
        y0, y1 = (y, y + side * 0.015)
        y0, y1 = min(y0, y1), max(y0, y1)
        add_box_mm(ar, (a0 - 0.07, y0, 0), (a0, y1, top + 0.07))
        add_box_mm(ar, (a1, y0, 0), (a1 + 0.07, y1, top + 0.07))
        add_box_mm(ar, (a0 - 0.07, y0, top), (a1 + 0.07, y1, top + 0.07))

    def arch_y(a0, a1, x, top, side):
        x0, x1 = min(x, x + side * 0.015), max(x, x + side * 0.015)
        add_box_mm(ar, (x0, a0 - 0.07, 0), (x1, a0, top + 0.07))
        add_box_mm(ar, (x0, a1, 0), (x1, a1 + 0.07, top + 0.07))
        add_box_mm(ar, (x0, a0 - 0.07, top), (x1, a1 + 0.07, top + 0.07))
    arch_x(5.55, 6.45, 0.3, 2.1, 1)
    arch_x(10.3, 11.2, 8.7, 2.1, -1)
    arch_x(5.55, 6.45, 6.0, 2.05, -1)
    for x, s in ((5.0, -1), (5.1, 1), (6.9, -1), (7.0, 1)):
        arch_y(1.2, 2.1, x, 2.05, s)
        arch_y(3.9, 5.1, x, 2.1, s)
    out.append(mesh_obj("House_Architraves", ar, ["cabinet"], "cabinet", bevel=0.003))
    return out


# ------------------------------------------------------------------ living room
def build_living():
    out = []
    # TV cabinet + TV against y=3.1 wall, screen faces +Y (towards sofa)
    cab = bmesh.new()
    add_box_mm(cab, (1.85, 3.12, 0.08), (3.45, 3.55, 0.5))
    for x in (1.9, 3.37):
        add_box_mm(cab, (x, 3.15, 0), (x + 0.04, 3.2, 0.08))
        add_box_mm(cab, (x, 3.47, 0), (x + 0.04, 3.52, 0.08))
    out.append(mesh_obj("TV_Cabinet", cab, ["wood_floor"], "wood_floor", bevel=0.006))
    solid("tv_cabinet", (1.85, 3.1, 0), (3.45, 3.55, 0.5))
    tv = bmesh.new()
    w, hgt, cx, cy, zb = 1.23, 0.71, 2.65, 3.33, 0.62
    add_box_mm(tv, (cx - w / 2 - 0.01, cy - 0.03, zb), (cx + w / 2 + 0.01, cy + 0.025, zb + hgt + 0.02))
    add_box_mm(tv, (cx - 0.04, cy - 0.02, 0.5), (cx + 0.04, cy + 0.01, zb))
    add_box_mm(tv, (cx - 0.2, cy - 0.12, 0.5), (cx + 0.2, cy + 0.1, 0.515))
    out.append(mesh_obj("TV", tv, ["plastic_black"], "plastic_black", bevel=0.004))
    # TV_Screen: own mesh + material, UV 0..1 as seen by the viewer (u to viewer's right = -X)
    me = bpy.data.meshes.new("TV_Screen")
    x0, x1, z0, z1, y = cx + w / 2 - 0.012, cx - w / 2 + 0.012, zb + 0.022, zb + hgt - 0.002, cy + 0.0265
    me.from_pydata([(x0, y, z0), (x1, y, z0), (x1, y, z1), (x0, y, z1)], [], [(0, 3, 2, 1)])
    me.uv_layers.new(name="UVMap")
    for li, uv in zip(range(4), [(0, 0), (0, 1), (1, 1), (1, 0)]):
        me.uv_layers[0].data[li].uv = uv
    me.validate()
    me.update()
    # make sure normal faces +Y
    me.calc_loop_triangles()
    if me.polygons[0].normal.y < 0:
        me.flip_normals()
        for li, uv in zip(range(4), [(0, 0), (1, 0), (1, 1), (0, 1)]):
            me.uv_layers[0].data[li].uv = uv
    me.materials.append(MATS["tv_screen"])
    scr = link(bpy.data.objects.new("TV_Screen", me))
    scr["video_surface"] = True
    out.append(scr)
    # sofa (faces -Y towards TV), centre x 2.65, y 6.6
    so = bmesh.new()
    sx0, sx1, sy0, sy1 = 1.6, 3.7, 6.14, 7.06
    add_box_mm(so, (sx0 + 0.18, sy0 + 0.02, 0.12), (sx1 - 0.18, sy1, 0.42))
    for i in range(3):
        a = sx0 + 0.18 + i * 0.58
        add_box_mm(so, (a + 0.005, sy0, 0.42), (a + 0.575, sy1 - 0.2, 0.57))
        add_box_mm(so, (a + 0.005, sy1 - 0.24, 0.45), (a + 0.575, sy1 - 0.02, 0.92))
    for a in (sx0, sx1 - 0.18):
        add_box_mm(so, (a, sy0, 0.1), (a + 0.18, sy1, 0.66))
    add_box_mm(so, (sx0 + 0.18, sy1 - 0.12, 0.12), (sx1 - 0.18, sy1, 0.8))
    sofa = mesh_obj("Sofa", so, ["sofa_fabric"], "sofa_fabric", bevel=0.035, bevel_seg=3, smooth_angle=50)
    lg = bmesh.new()
    for x in (sx0 + 0.05, sx1 - 0.09):
        for y in (sy0 + 0.05, sy1 - 0.09):
            add_cyl(lg, (x + 0.02, y + 0.02, 0), (x + 0.02, y + 0.02, 0.1), 0.02, r2=0.015)
    legs = mesh_obj("Sofa_Legs", lg, ["wood_floor"], "wood_floor")
    out.append(join([sofa, legs], "Sofa"))
    solid("sofa", (sx0, sy0, 0), (sx1, sy1, 0.9))
    # coffee table, rug
    ct = bmesh.new()
    add_box_mm(ct, (2.1, 4.85, 0.40), (3.2, 5.4, 0.44))
    add_box_mm(ct, (2.15, 4.9, 0.12), (3.15, 5.35, 0.14))
    for x in (2.13, 3.13):
        for y in (4.88, 5.33):
            add_box_mm(ct, (x - 0.02, y - 0.02, 0), (x + 0.02, y + 0.02, 0.4))
    out.append(mesh_obj("Coffee_Table", ct, ["wood_floor"], "wood_floor", bevel=0.004))
    solid("coffee_table", (2.1, 4.85, 0), (3.2, 5.4, 0.44))
    rg = bmesh.new(); add_box_mm(rg, (1.35, 4.2, 0), (3.95, 7.4, 0.008))
    out.append(mesh_obj("Rug", rg, ["rug"], "rug"))
    # remote + mug on coffee table (small props)
    pr = bmesh.new()
    add_box_mm(pr, (2.4, 5.0, 0.44), (2.45, 5.17, 0.458))
    rm = mesh_obj("Remote", pr, ["plastic_black"], "plastic_black", bevel=0.003)
    rm["interactive"] = "remote"
    out.append(rm)
    # floor lamp near sofa
    fl = bmesh.new()
    add_cyl(fl, (4.35, 7.35, 0), (4.35, 7.35, 0.03), 0.16, seg=24)
    add_cyl(fl, (4.35, 7.35, 0.03), (4.35, 7.35, 1.45), 0.012)
    lamp_post = mesh_obj("FloorLamp", fl, ["steel"], "steel")
    sh = bmesh.new()
    add_cyl(sh, (4.35, 7.35, 1.4), (4.35, 7.35, 1.7), 0.21, seg=24, caps=False, r2=0.15)
    shade = mesh_obj("FloorLamp_Shade", sh, ["lampshade"], "lampshade")
    shade.parent = lamp_post
    bb = bmesh.new(); add_sphere(bb, (4.35, 7.35, 1.5), 0.04, 2)
    bulb = mesh_obj("FloorLamp_Bulb", bb, ["lamp_warm"])
    bulb.parent = lamp_post
    out += [lamp_post, shade, bulb]
    solid("floor_lamp", (4.15, 7.15, 0), (4.55, 7.55, 1.7))
    # side table + bookshelf on west wall
    bs = bmesh.new()
    add_box_mm(bs, (0.3, 4.3, 0), (0.65, 5.5, 1.9))
    bsh = mesh_obj("Bookshelf", bs, ["wood_floor"], "wood_floor", bevel=0.004)
    books = bmesh.new()
    for shelf in range(4):
        z = 0.08 + shelf * 0.45
        y = 4.35
        while y < 5.4:
            bw = rnd.uniform(0.025, 0.06)
            hh = rnd.uniform(0.2, 0.32)
            add_box_mm(books, (0.66, y, z), (0.66 + rnd.uniform(0.13, 0.2), y + bw, z + hh))
            y += bw + 0.004
    bko = mesh_obj("Bookshelf_Books", books, ["sofa_fabric"], "sofa_fabric")
    out.append(join([bsh, bko], "Bookshelf"))
    solid("bookshelf", (0.3, 4.3, 0), (0.86, 5.5, 1.9))
    # pendant light
    pd = bmesh.new()
    add_cyl(pd, (2.65, 5.6, H - 0.7), (2.65, 5.6, H), 0.004, seg=6)
    cord = mesh_obj("Pendant_Living", pd, ["plastic_black"], "plastic_black")
    ps = bmesh.new()
    add_cyl(ps, (2.65, 5.6, H - 0.85), (2.65, 5.6, H - 0.7), 0.25, seg=32, caps=False, r2=0.06)
    s2 = mesh_obj("Pendant_Living_Shade", ps, ["lampshade"], "lampshade")
    pb = bmesh.new(); add_sphere(pb, (2.65, 5.6, H - 0.78), 0.05, 2)
    b2 = mesh_obj("Pendant_Living_Bulb", pb, ["lamp_warm"])
    s2.parent = cord; b2.parent = cord
    out += [cord, s2, b2]
    # picture frames
    pf = bmesh.new()
    for (y0, y1, z0, z1) in ((5.9, 6.6, 1.3, 1.8), (6.8, 7.3, 1.4, 1.75)):
        add_box_mm(pf, (0.3, y0, z0), (0.33, y1, z1))
    out.append(mesh_obj("Picture_Frames", pf, ["plastic_black"], "plastic_black", bevel=0.003))
    pi = bmesh.new()
    for (y0, y1, z0, z1) in ((5.94, 6.56, 1.34, 1.76), (6.84, 7.26, 1.44, 1.71)):
        add_box_mm(pi, (0.33, y0, z0), (0.332, y1, z1))
    out.append(mesh_obj("Picture_Prints", pi, ["note"], "note"))
    return out


# ------------------------------------------------------------------ kitchen
def build_kitchen():
    out = []
    # base cabinets along back wall x 7.0..10.0, y 8.1..8.7
    cb = bmesh.new()
    add_box_mm(cb, (7.0, 8.15, 0.1), (10.0, 8.7, 0.88))
    add_box_mm(cb, (7.0, 8.2, 0), (10.0, 8.7, 0.1))
    for i in range(5):
        x0 = 7.0 + i * 0.6
        add_box_mm(cb, (x0 + 0.003, 8.13, 0.12), (x0 + 0.597, 8.15, 0.86))
    cab = mesh_obj("Kitchen_Cabinets", cb, ["cabinet"], "cabinet", bevel=0.002)
    hd = bmesh.new()
    for i in range(5):
        x0 = 7.0 + i * 0.6
        add_cyl(hd, (x0 + 0.1, 8.11, 0.78), (x0 + 0.5, 8.11, 0.78), 0.007)
    handles = mesh_obj("Kitchen_Handles", hd, ["steel"], "steel")
    out.append(join([cab, handles], "Kitchen_Cabinets"))
    # countertop with sink cut-out x 8.45..9.15, y 8.2..8.58
    ct = bmesh.new()
    z0, z1 = 0.88, 0.92
    add_box_mm(ct, (7.0, 8.1, z0), (8.45, 8.7, z1))
    add_box_mm(ct, (9.15, 8.1, z0), (10.02, 8.7, z1))
    add_box_mm(ct, (8.45, 8.1, z0), (9.15, 8.2, z1))
    add_box_mm(ct, (8.45, 8.58, z0), (9.15, 8.7, z1))
    out.append(mesh_obj("Countertop", ct, ["counter"], "counter", bevel=0.003))
    solid("counter", (7.0, 8.1, 0), (10.02, 8.7, 0.92))
    sk = bmesh.new()
    d = 0.18
    add_box_mm(sk, (8.45, 8.2, z1 - d), (9.15, 8.58, z1 - d + 0.01))
    add_box_mm(sk, (8.45, 8.2, z1 - d), (8.46, 8.58, z1))
    add_box_mm(sk, (9.14, 8.2, z1 - d), (9.15, 8.58, z1))
    add_box_mm(sk, (8.45, 8.2, z1 - d), (9.15, 8.21, z1))
    add_box_mm(sk, (8.45, 8.57, z1 - d), (9.15, 8.58, z1))
    add_cyl(sk, (8.8, 8.39, z1 - d + 0.01), (8.8, 8.39, z1 - d + 0.013), 0.03, seg=16)
    out.append(mesh_obj("Sink", sk, ["steel"], "steel"))
    # tap (origin at base); handle lever separate child
    tp = bmesh.new()
    add_cyl(tp, (0, 0, 0), (0, 0, 0.03), 0.028, seg=16)
    add_cyl(tp, (0, 0, 0.03), (0, 0, 0.28), 0.014, seg=12)
    prev = Vector((0, 0, 0.28))
    for i in range(1, 9):  # gooseneck arc towards -Y
        a = math.pi * i / 8
        p = Vector((0, -0.09 * (1 - math.cos(a)), 0.28 + 0.07 * math.sin(a)))
        add_cyl(tp, prev, p, 0.013, seg=12)
        prev = p
    tap = mesh_obj("Tap", tp, ["steel"], "steel", smooth_angle=70)
    tap.location = (8.8, 8.63, z1)
    tap["interactive"] = "tap"
    lv = bmesh.new()
    add_cyl(lv, (0, 0, 0), (0.0, 0, 0.03), 0.012)
    add_cyl(lv, (0, 0, 0.03), (0.1, 0, 0.05), 0.006)
    lever = mesh_obj("Tap_Lever", lv, ["steel"], "steel", smooth_angle=70)
    lever.parent = tap
    lever.location = (0.035, 0, 0.12)
    spout = empty("Tap_Spout", (0, -0.18, 0.27), parent=tap, note="water stream origin, flows -Z (Blender)")
    out += [tap, lever, spout]
    INTERACTIVES.append({"node": "Tap", "type": "tap", "lever": "Tap_Lever", "spout": "Tap_Spout",
                         "spoutPosition": b2g((8.8, 8.45, z1 + 0.27)), "position": b2g((8.8, 8.63, z1))})
    # glass (tumbler) on the counter
    gl = bmesh.new()
    add_cyl(gl, (0, 0, 0), (0, 0, 0.11), 0.034, seg=24, caps=False, r2=0.038)
    add_cyl(gl, (0, 0, 0), (0, 0, 0.008), 0.034, seg=24)
    glass = mesh_obj("Glass", gl, ["glass"], smooth_angle=80)
    glass.location = (9.45, 8.33, z1)
    glass["interactive"] = "glass"
    out.append(glass)
    INTERACTIVES.append({"node": "Glass", "type": "pickup", "position": b2g((9.45, 8.33, z1)),
                         "fillAnchor": "Tap_Spout", "note": "pick up, hold under tap, drink"})
    # backsplash + upper cabinets
    bk = bmesh.new()
    add_box_mm(bk, (7.0, 8.69, z1), (8.0, 8.7, 1.5))
    add_box_mm(bk, (9.6, 8.69, z1), (10.02, 8.7, 1.5))
    add_box_mm(bk, (8.0, 8.69, z1), (9.6, 8.7, 1.05))
    out.append(mesh_obj("Backsplash", bk, ["backsplash"], "backsplash"))
    uc = bmesh.new()
    for x0, x1 in ((7.0, 7.95), (9.65, 10.02)):
        add_box_mm(uc, (x0, 8.35, 1.5), (x1, 8.7, 2.25))
    out.append(mesh_obj("Upper_Cabinets", uc, ["cabinet"], "cabinet", bevel=0.004))
    # kettle/jar props
    pr = bmesh.new()
    add_cyl(pr, (7.35, 8.45, z1), (7.35, 8.45, z1 + 0.2), 0.08, seg=20)
    add_cyl(pr, (7.6, 8.5, z1), (7.6, 8.5, z1 + 0.16), 0.05, seg=16)
    out.append(mesh_obj("Kitchen_Props", pr, ["steel"], "steel"))
    # fridge against hall/kitchen wall (x 7.0), doors facing +X
    fz = bmesh.new()
    add_box_mm(fz, (7.02, 6.5, 0.02), (7.68, 7.2, 1.85))
    body = mesh_obj("Fridge", fz, ["steel"], "steel", bevel=0.01)
    body["interactive"] = "fridge"
    out.append(body)
    solid("fridge", (7.0, 6.5, 0), (7.72, 7.2, 1.85))
    for nm, z0d, z1d in (("Fridge_Door", 0.72, 1.84), ("Freezer_Door", 0.03, 0.70)):
        db = bmesh.new()
        add_box_mm(db, (0, -0.69, z0d), (0.04, 0, z1d))  # hinge at local origin, door extends -Y
        hz = (z0d + 0.1, z0d + 0.5) if nm == "Fridge_Door" else (z1d - 0.45, z1d - 0.08)
        add_cyl(db, (0.07, -0.62, hz[0]), (0.07, -0.62, hz[1]), 0.012)
        add_box_mm(db, (0.04, -0.63, hz[0]), (0.07, -0.61, hz[0] + 0.02))
        add_box_mm(db, (0.04, -0.63, hz[1] - 0.02), (0.07, -0.61, hz[1]))
        dob = mesh_obj(nm, db, ["steel"], "steel", bevel=0.006)
        dob.location = (7.68, 7.195, 0)
        out.append(dob)
    INTERACTIVES.append({"node": "Fridge_Door", "type": "door", "state": "closed",
                         "hinge": b2g((7.68, 7.195, 0)), "axis": [0, 1, 0], "yawClosed": 0.0,
                         "yawOpen": round(math.radians(-100), 4), "light": "fridge"})
    # kitchen table + chairs
    tb = bmesh.new()
    add_box_mm(tb, (8.7, 4.9, 0.72), (9.9, 5.7, 0.75))
    for x in (8.75, 9.81):
        for y in (4.95, 5.61):
            add_box_mm(tb, (x, y, 0), (x + 0.04, y + 0.04, 0.72))
    out.append(mesh_obj("Kitchen_Table", tb, ["wood_floor"], "wood_floor", bevel=0.004))
    solid("kitchen_table", (8.7, 4.9, 0), (9.9, 5.7, 0.75))
    ch = bmesh.new()
    add_box_mm(ch, (-0.21, -0.21, 0.44), (0.21, 0.21, 0.47))
    for x in (-0.19, 0.16):
        for y in (-0.19, 0.16):
            add_box_mm(ch, (x, y, 0), (x + 0.03, y + 0.03, 0.44))
    add_box_mm(ch, (-0.21, 0.17, 0.47), (0.21, 0.21, 0.9))
    chair = take_mesh(mesh_obj("Chair_Tmp", ch, ["wood_floor"], "wood_floor", bevel=0.003), "Kitchen_Chair")
    for i, (loc, rz) in enumerate((((9.0, 6.0, 0), 0.1), ((9.6, 4.55, 0), math.pi - 0.15)), 1):
        out.append(instance(f"Kitchen_Chair_{i:02d}", chair, loc, (0, 0, rz)))
        solid(f"chair_{i}", (loc[0] - 0.22, loc[1] - 0.22, 0), (loc[0] + 0.22, loc[1] + 0.22, 0.9))
    return out


# ------------------------------------------------------------------ hallway & lights
def ceiling_light(name, x, y, mat="lamp_warm", r=0.17):
    bm = bmesh.new()
    add_cyl(bm, (x, y, H - 0.06), (x, y, H), r, seg=32)
    o = mesh_obj(name, bm, [mat], smooth_angle=60)
    return o


def build_hall():
    out = []
    ct = bmesh.new()
    add_box_mm(ct, (6.6, 2.4, 0.78), (6.9, 3.4, 0.81))
    for y in (2.43, 3.33):
        add_box_mm(ct, (6.63, y, 0), (6.66, y + 0.03, 0.78))
        add_box_mm(ct, (6.84, y, 0), (6.87, y + 0.03, 0.78))
    out.append(mesh_obj("Hall_Console", ct, ["wood_floor"], "wood_floor", bevel=0.003))
    solid("hall_console", (6.6, 2.4, 0), (6.9, 3.4, 0.81))
    kb = bmesh.new(); add_cyl(kb, (6.75, 2.7, 0.81), (6.75, 2.7, 0.86), 0.09, seg=20, r2=0.07)
    out.append(mesh_obj("Key_Bowl", kb, ["counter"], "counter"))
    keys = bmesh.new(); add_torus(keys, (0, 0, 0), 0.015, 0.002, 12, 6, axis="Z")
    add_box_mm(keys, (0.012, -0.004, -0.001), (0.06, 0.004, 0.001))
    k = mesh_obj("Car_Keys", keys, ["steel"], "steel")
    k.location = (6.76, 2.68, 0.83)
    k["interactive"] = "car_keys"
    out.append(k)
    INTERACTIVES.append({"node": "Car_Keys", "type": "pickup", "position": b2g((6.76, 2.68, 0.83))})
    hk = bmesh.new()
    add_box_mm(hk, (5.1, 1.0 - 0.6 + 1.6, 1.6), (5.12, 2.6 + 0.6, 1.7))
    for i in range(4):
        add_cyl(hk, (5.12, 2.25 + i * 0.25, 1.65), (5.18, 2.25 + i * 0.25, 1.68), 0.008)
    out.append(mesh_obj("Coat_Hooks", hk, ["wood_floor"], "wood_floor"))
    coat = bmesh.new()
    add_box_mm(coat, (5.12, 2.33, 0.75), (5.3, 2.77, 1.62))
    co = mesh_obj("Coat", coat, ["car_interior"], "car_interior", bevel=0.05, bevel_seg=3, smooth_angle=60)
    out.append(co)
    dm = bmesh.new(); add_box_mm(dm, (5.7, 0.4, 0), (6.3, 0.85, 0.012))
    out.append(mesh_obj("Doormat_Inside", dm, ["doormat"], "doormat"))
    return out


def build_lights():
    out = []
    out.append(ceiling_light("Light_Hall", 6.0, 2.0))
    out.append(ceiling_light("Light_Hall_Back", 6.0, 4.8))
    out.append(ceiling_light("Light_Kitchen", 9.35, 5.8, "lamp_cool", 0.25))
    # porch lantern on brick face left of the front door
    pl = bmesh.new()
    add_box_mm(pl, (5.08, -0.06, 1.72), (5.26, 0.0, 1.76))
    add_box_mm(pl, (5.1, -0.2, 1.76), (5.24, -0.06, 2.0))
    add_box_mm(pl, (5.08, -0.22, 2.0), (5.26, -0.04, 2.04))
    lantern = mesh_obj("Porch_Light", pl, ["plastic_black"], "plastic_black", bevel=0.003)
    gb = bmesh.new(); add_box_mm(gb, (5.115, -0.19, 1.77), (5.225, -0.07, 1.99))
    glow = mesh_obj("Porch_Light_Glass", gb, ["lamp_warm"])
    glow.parent = lantern
    out += [lantern, glow]
    # streetlight
    st = bmesh.new()
    add_cyl(st, (2.0, -8.2, GROUND), (2.0, -8.2, 5.9), 0.07, seg=16, r2=0.05)
    add_cyl(st, (2.0, -8.2, 5.85), (2.0, -9.3, 5.95), 0.04)
    add_box_mm(st, (1.82, -9.6, 5.85), (2.18, -9.1, 6.0))
    pole = mesh_obj("Streetlight", st, ["steel"], "steel")
    hb = bmesh.new(); add_box_mm(hb, (1.85, -9.57, 5.84), (2.15, -9.13, 5.85))
    head = mesh_obj("Streetlight_Lamp", hb, ["street_sodium"])
    head.parent = pole
    out += [pole, head]
    solid("streetlight", (1.9, -8.3, GROUND), (2.1, -8.1, 5.9))

    def L(id_, node, pos, color, kind, night, day, rng, shadow=False, **kw):
        d = {"id": id_, "emissiveNode": node, "type": kind, "position": b2g(pos), "color": color,
             "range": rng, "castShadow": shadow, "night": night, "day": day}
        d.update(kw)
        LIGHTS.append(d)
    warm, cool = [1.0, 0.78, 0.55], [0.9, 0.95, 1.0]
    L("living_pendant", "Pendant_Living_Bulb", (2.65, 5.6, H - 0.82), warm, "point",
      {"on": True, "intensity": 25}, {"on": False, "intensity": 0}, 7, True)
    L("floor_lamp", "FloorLamp_Bulb", (4.35, 7.35, 1.5), warm, "point",
      {"on": True, "intensity": 12}, {"on": False, "intensity": 0}, 5)
    L("tv_glow", "TV_Screen", (2.65, 3.6, 0.97), [0.6, 0.7, 1.0], "rect_area",
      {"on": True, "intensity": 6, "width": 1.23, "height": 0.71, "driveFromVideo": True},
      {"on": False, "intensity": 0}, 6, False, facing=b2g((0, 1, 0)))
    L("hall_ceiling", "Light_Hall", (6.0, 2.0, H - 0.1), warm, "point",
      {"on": False, "intensity": 15}, {"on": False, "intensity": 0}, 5,
      note="off at start of night; player can switch on")
    L("hall_back_ceiling", "Light_Hall_Back", (6.0, 4.8, H - 0.1), warm, "point",
      {"on": False, "intensity": 15}, {"on": False, "intensity": 0}, 5)
    L("kitchen_ceiling", "Light_Kitchen", (9.35, 5.8, H - 0.1), cool, "point",
      {"on": True, "intensity": 22}, {"on": False, "intensity": 0}, 7, True)
    L("fridge", "Fridge_Door", (7.4, 6.85, 1.6), [0.95, 0.97, 1.0], "point",
      {"on": False, "intensity": 3, "onlyWhenOpen": "Fridge_Door"}, {"on": False, "intensity": 0}, 2.5)
    L("porch", "Porch_Light_Glass", (5.17, -0.35, 1.85), warm, "point",
      {"on": True, "intensity": 10}, {"on": True, "intensity": 6, "note": "still on at dawn"}, 6, True)
    L("streetlight", "Streetlight_Lamp", (2.0, -9.35, 5.75), [1.0, 0.68, 0.4], "spot",
      {"on": True, "intensity": 120, "angle": 1.0, "penumbra": 0.5},
      {"on": True, "intensity": 80, "angle": 1.0, "penumbra": 0.5}, 20, True,
      target=b2g((2.0, -9.3, 0)))
    return out


# ------------------------------------------------------------------ outside
def build_grounds():
    out = []
    g = bmesh.new(); add_box_mm(g, (-40, -8.5, GROUND - 0.1), (50, 45, GROUND))
    out.append(mesh_obj("Ground_Grass", g, ["grass"], "grass"))
    solid("ground", (-40, -8.5, GROUND - 0.5), (50, 45, GROUND))
    rd = bmesh.new(); add_box_mm(rd, (-40, -16, GROUND - 0.12), (50, -9.0, GROUND - 0.02))
    out.append(mesh_obj("Street", rd, ["asphalt"], "asphalt"))
    solid("street", (-40, -40, GROUND - 0.6), (50, -8.5, GROUND - 0.02))
    sw = bmesh.new()
    add_box_mm(sw, (-40, -9.0, GROUND - 0.1), (50, -7.3, GROUND + 0.02))   # sidewalk + curb
    add_box_mm(sw, (4.95, -1.45, GROUND), (7.05, 0, 0.0))                  # porch slab
    add_box_mm(sw, (5.25, -1.75, GROUND), (6.75, -1.45, -0.075))           # step
    out.append(mesh_obj("Concrete_Walks", sw, ["concrete_clean"], "concrete_clean"))
    solid("porch", (4.95, -1.45, GROUND), (7.05, 0, 0))
    pv = bmesh.new()
    add_box_mm(pv, (5.5, -7.3, GROUND), (6.5, -1.75, GROUND + 0.015))      # path
    add_box_mm(pv, (8.0, -7.3, GROUND), (11.6, 0, GROUND + 0.02))          # driveway
    add_box_mm(pv, (0.5, 9.0, GROUND), (4.5, 11.0, GROUND + 0.02))         # patio
    add_box_mm(pv, (10.2, 9.0, GROUND), (11.3, 10.0, GROUND + 0.02))       # back door step
    out.append(mesh_obj("Pavers", pv, ["pavers"], "pavers"))
    dm = bmesh.new(); add_box_mm(dm, (5.7, -0.75, 0), (6.3, -0.3, 0.012))
    out.append(mesh_obj("Doormat_Outside", dm, ["doormat"], "doormat"))
    # porch canopy
    cp = bmesh.new()
    add_box_mm(cp, (4.95, -1.45, 2.42), (7.05, 0, 2.52))
    for x in (5.0, 6.92):
        add_box_mm(cp, (x, -1.4, 0), (x + 0.08, -1.32, 2.42))
    out.append(mesh_obj("Porch_Canopy", cp, ["cabinet"], "cabinet", bevel=0.005))
    for x in (5.0, 6.92):
        solid("porch_post", (x, -1.4, 0), (x + 0.08, -1.32, 2.42))
    # mailbox
    mb = bmesh.new()
    add_box_mm(mb, (7.0, -7.15, GROUND), (7.08, -7.07, 1.0))
    add_box_mm(mb, (6.9, -7.3, 1.0), (7.18, -6.85, 1.22))
    out.append(mesh_obj("Mailbox", mb, ["plastic_black"], "plastic_black", bevel=0.01))
    return out


def fence_run(bm, p0, p1, h=1.8):
    p0, p1 = Vector(p0), Vector(p1)
    d = p1 - p0
    L = d.length
    ang = math.atan2(d.y, d.x)
    rot = Euler((0, 0, ang)).to_matrix().to_4x4()
    n = int(L / 0.115)
    for i in range(n):
        c = p0 + d * ((i + 0.5) / n)
        hh = h + rnd.uniform(-0.03, 0.02)
        add_box(bm, (c.x, c.y, GROUND + hh / 2), (0.1, 0.018, hh), rot)
    for t in range(int(L / 2.0) + 1):
        c = p0 + d * min(1.0, t * 2.0 / L)
        add_box(bm, (c.x, c.y, GROUND + h / 2), (0.09, 0.09, h + 0.05), rot)
    for z in (0.3, h - 0.25):
        c = (p0 + p1) / 2
        add_box(bm, (c.x, c.y, GROUND + z), (L, 0.04, 0.09), rot)


def build_garden():
    out = []
    fb = bmesh.new()
    fence_run(fb, (-1, 0.5, 0), (-1, 20, 0))
    fence_run(fb, (-1, 20, 0), (13, 20, 0))
    fence_run(fb, (13, 20, 0), (13, 0.5, 0))
    out.append(mesh_obj("Fence", fb, ["fence_wood"], "fence_wood", swap=True, smooth_angle=20))
    solid("fence_w", (-1.1, 0.5, GROUND), (-0.9, 20, 1.8))
    solid("fence_n", (-1, 19.9, GROUND), (13, 20.1, 1.8))
    solid("fence_e", (12.9, 0.5, GROUND), (13.1, 20, 1.8))
    # trees (trunk + jittered canopy blobs); keep the sofa->stalker sight line (x 1..4.5) clear
    trees = [(-0.1, 18.6, 1.0), (11.6, 18.4, 1.15), (12.1, 12.6, 0.9), (0.8, -4.5, 1.0), (-6, 4, 1.2), (16.5, 14, 1.1)]
    for i, (x, y, s) in enumerate(trees, 1):
        tb, lb = bmesh.new(), bmesh.new()
        add_cyl(tb, (x, y, GROUND), (x + 0.1 * s, y, GROUND + 2.6 * s), 0.16 * s, seg=12, r2=0.09 * s)
        for k in range(3):
            a = rnd.uniform(0, 6.28)
            p0 = Vector((x, y, GROUND + (1.6 + 0.4 * k) * s))
            p1 = p0 + Vector((math.cos(a), math.sin(a), 0.8)) * 0.9 * s
            add_cyl(tb, p0, p1, 0.05 * s, seg=8, r2=0.02 * s)
        for k in range(9):
            c = (x + rnd.uniform(-1.1, 1.1) * s, y + rnd.uniform(-1.1, 1.1) * s,
                 GROUND + rnd.uniform(2.4, 3.8) * s)
            add_sphere(lb, c, rnd.uniform(0.7, 1.1) * s, 2, (1, 1, 0.8), 0.18, rnd)
        trunk = mesh_obj(f"Tree_{i:02d}", tb, ["bark"], "bark", swap=True, smooth_angle=60)
        canopy = mesh_obj(f"Tree_{i:02d}_Canopy", lb, ["leaves"], "leaves", smooth_angle=80)
        canopy.parent = trunk
        out += [trunk, canopy]
        solid(f"tree_{i}", (x - 0.2 * s, y - 0.2 * s, GROUND), (x + 0.2 * s, y + 0.2 * s, 3))
    sh = bmesh.new()
    spots = [(-0.3, 10.5), (-0.4, 13.5), (5.5, 19.3), (7.5, 19.2), (9.0, 19.4), (12.3, 15.8),
             (12.4, 10.2), (-0.5, 1.5), (12.5, 1.2), (4.3, -0.6), (7.4, -0.6), (0.3, -0.5)]
    for (x, y) in spots:
        for k in range(3):
            add_sphere(sh, (x + rnd.uniform(-0.4, 0.4), y + rnd.uniform(-0.3, 0.3), GROUND + 0.35),
                       rnd.uniform(0.4, 0.65), 2, (1.2, 1, 0.8), 0.2, rnd)
    out.append(mesh_obj("Shrubs", sh, ["leaves"], "leaves", smooth_angle=80))
    # garden shed in the back-east corner (dark silhouette)
    sd = bmesh.new()
    add_box_mm(sd, (9.5, 16.8, GROUND), (12.4, 19.4, 2.1))
    extrude_profile(sd, [(16.6, 2.1), (19.6, 2.1), (18.1, 2.8)], 9.4, 12.5)
    out.append(mesh_obj("Garden_Shed", sd, ["fence_wood"], "fence_wood", swap=True, smooth_angle=10))
    solid("shed", (9.5, 16.8, GROUND), (12.4, 19.4, 2.8))
    # wheelie bins by the side of the house
    wb = bmesh.new()
    for x in (12.25, 12.75):
        add_box_mm(wb, (x - 0.24, 1.0, GROUND), (x + 0.24, 1.58, 0.85))
    out.append(mesh_obj("Bins", wb, ["plastic_black"], "plastic_black", bevel=0.02))
    return out


def build_neighbours():
    out = []
    for i, x0 in enumerate((-15.0, 18.0), 1):
        b = bmesh.new()
        add_box_mm(b, (x0, 0, GROUND), (x0 + 11, 9, 2.75))
        r = bmesh.new()
        extrude_profile(r, [(-0.5, 2.56), (4.5, 4.45), (4.5, 4.61), (-0.5, 2.72)], x0 - 0.4, x0 + 11.4)
        extrude_profile(r, [(4.5, 4.45), (9.5, 2.56), (9.5, 2.72), (4.5, 4.61)], x0 - 0.4, x0 + 11.4)
        extrude_profile(r, [(0, 2.75), (9, 2.75), (4.5, 4.45)], x0, x0 + 11)
        w = bmesh.new()
        for (a, c) in ((x0 + 1.5, x0 + 3.5), (x0 + 7.5, x0 + 9.5)):
            add_box_mm(w, (a, -0.02, 0.9), (c, 0.0, 2.1))
        out.append(mesh_obj(f"Neighbour_{i}", b, ["brick"], "brick"))
        out.append(mesh_obj(f"Neighbour_{i}_Roof", r, ["roof_tiles"], "roof_tiles", smooth_angle=10))
        out.append(mesh_obj(f"Neighbour_{i}_Windows", w, ["glass_dark"]))
        solid(f"neighbour_{i}", (x0, 0, GROUND), (x0 + 11, 9, 2.75))
    return out


# ------------------------------------------------------------------ car
def build_car():
    """Mid-size sedan, local frame: forward +Y, driver on the left (-X). Placed on the driveway."""
    root = empty("Car", (9.8, -3.6, GROUND), (0, 0, 0), size=1.0, interactive="car")
    parts = []
    # lower body: extruded side profile with wheel arches, beveled, hollow cabin
    arch = []
    for yc, sgn in ((-1.42, 1), (1.42, 1)):
        pts = []
        for k in range(9):
            a = math.pi * k / 8
            pts.append((yc - 0.38 * math.cos(a), 0.33 + 0.38 * math.sin(a) * 0.95))
        arch.append(pts)
    prof = [(-2.30, 0.30), (-1.80, 0.30)] + arch[0] + [(-1.04, 0.30), (1.04, 0.30)] + arch[1] + \
        [(1.80, 0.30), (2.25, 0.30), (2.38, 0.42), (2.41, 0.62), (2.33, 0.80), (1.95, 0.88),
         (1.30, 0.94), (-1.20, 0.97), (-2.00, 0.95), (-2.30, 0.86), (-2.38, 0.62), (-2.36, 0.42)]
    bm = bmesh.new()
    _v, sides = extrude_profile(bm, prof, -0.89, 0.89)
    caps = [f for f in bm.faces if abs(f.normal.x) > 0.99]
    edges = list({e for f in caps for e in f.edges})
    bmesh.ops.bevel(bm, geom=edges, offset=0.07, segments=3, affect="EDGES", profile=0.5, clamp_overlap=True)
    bm.normal_update()
    lid = [f for f in bm.faces if f.normal.z > 0.95 and -1.1 < f.calc_center_median().y < 1.2
           and abs(f.calc_center_median().x) < 0.7]
    bmesh.ops.delete(bm, geom=lid, context="FACES")
    body = mesh_obj("Car_Body", bm, ["car_paint", "car_interior"], "car_paint", smooth_angle=40)
    md = body.modifiers.new("Solidify", "SOLIDIFY")
    md.thickness = 0.03
    md.offset = -1
    md.material_offset = 1
    md.use_rim = True
    lib.apply_modifiers(body)
    parts.append(body)
    # cabin glass + roof
    cab = [(-1.20, 0.97), (1.30, 0.94), (0.50, 1.43), (-0.62, 1.45)]
    gb = bmesh.new()
    extrude_profile(gb, cab, -0.86, 0.86)
    for v in gb.verts:
        if v.co.z > 1.3:
            v.co.x *= 0.84
    bottom = [f for f in gb.faces if f.calc_center_median().z < 1.0 and abs(f.normal.z) > 0.9]
    bmesh.ops.delete(gb, geom=bottom, context="FACES")
    gb.normal_update()
    for f in gb.faces:
        f.material_index = 1 if f.normal.z > 0.9 else 0
    glass = mesh_obj("Car_Glass", gb, ["car_glass", "car_paint"], "car_paint", smooth_angle=20)
    parts.append(glass)
    pl = bmesh.new()
    for sx in (-1, 1):
        for a, b in (((0.86, 1.30, 0.94), (0.722, 0.50, 1.43)), ((0.86, -1.20, 0.97), (0.722, -0.62, 1.45)),
                     ((0.86, 0.02, 0.96), (0.722, 0.02, 1.44))):
            add_cyl(pl, (sx * a[0], a[1], a[2]), (sx * b[0], b[1], b[2]), 0.035, seg=8)
        add_cyl(pl, (sx * 0.722, -0.62, 1.45), (sx * 0.722, 0.5, 1.43), 0.03, seg=8)
    parts.append(mesh_obj("Car_Pillars", pl, ["car_paint"], "car_paint", smooth_angle=60))
    hl = bmesh.new()
    add_box_mm(hl, (-0.86, -0.6, 1.40), (0.86, 0.45, 1.42))
    parts.append(mesh_obj("Car_Headliner", hl, ["car_interior"], "car_interior"))
    # wheels (shared mesh)
    wb = bmesh.new()
    add_cyl(wb, (-0.11, 0, 0), (0.11, 0, 0), 0.33, seg=28)
    tire = mesh_obj("Car_Tire_Tmp", wb, ["rubber"], "rubber", smooth_angle=50)
    hb = bmesh.new()
    add_cyl(hb, (0.10, 0, 0), (0.115, 0, 0), 0.2, seg=24)
    for k in range(5):
        a = 2 * math.pi * k / 5
        add_box(hb, (0.118, 0.1 * math.cos(a), 0.1 * math.sin(a)), (0.01, 0.05, 0.16),
                Euler((a, 0, 0)).to_matrix())
    hub = mesh_obj("Car_Hub_Tmp", hb, ["steel"], "steel")
    wm = take_mesh(join([tire, hub], "Car_Wheel_Tmp"), "Car_Wheel")
    wheels = []
    for i, (x, y) in enumerate(((-0.8, 1.42), (0.8, 1.42), (-0.8, -1.42), (0.8, -1.42)), 1):
        w = instance(f"Car_Wheel_{i}", wm, (x, y, 0.33), (0, 0, math.pi if x < 0 else 0), parent=root)
        wheels.append(w)
    # lights, mirrors, plates, handles, door panels
    dt = bmesh.new()
    for sx in (-1, 1):
        add_box_mm(dt, (sx * 0.86 - 0.1 * (sx < 0), 0.85, 0.95), (sx * 0.86 + 0.1 * (sx > 0), 1.0, 1.05))
    add_box_mm(dt, (-0.26, 2.39, 0.36), (0.26, 2.42, 0.48))
    add_box_mm(dt, (-0.26, -2.41, 0.5), (0.26, -2.38, 0.62))
    parts.append(mesh_obj("Car_Trim", dt, ["plastic_black"], "plastic_black", bevel=0.005))
    lt = bmesh.new()
    for sx in (-1, 1):
        add_box_mm(lt, (sx * 0.45 - 0.17, 2.3, 0.62), (sx * 0.45 + 0.17, 2.4, 0.74))
    parts.append(mesh_obj("Car_Headlights", lt, ["headlight"]))
    tl = bmesh.new()
    for sx in (-1, 1):
        add_box_mm(tl, (sx * 0.6 - 0.22, -2.39, 0.72), (sx * 0.6 + 0.22, -2.3, 0.82))
    parts.append(mesh_obj("Car_Taillights", tl, ["taillight"]))
    # door shut-line panels (static) on the passenger side + rear left
    dp = bmesh.new()
    for sx, y0, y1 in ((1, -0.05, 1.05), (1, -1.05, -0.08), (-1, -1.05, -0.08)):
        add_box_mm(dp, (sx * 0.895 - 0.006, y0, 0.36), (sx * 0.895 + 0.006, y1, 0.93))
        add_box_mm(dp, (sx * 0.905 - 0.006, y1 - 0.25, 0.8), (sx * 0.905 + 0.006, y1 - 0.12, 0.83))
    parts.append(mesh_obj("Car_DoorPanels", dp, ["car_paint", "steel"], "car_paint", bevel=0.004))
    # interior: seats, dash, wheel, console
    it = bmesh.new()
    for sx in (-1, 1):
        add_box_mm(it, (sx * 0.37 - 0.25, -0.35, 0.33), (sx * 0.37 + 0.25, 0.2, 0.55))
        add_box(it, (sx * 0.37, -0.42, 0.88), (0.5, 0.12, 0.65), Euler((math.radians(-14), 0, 0)).to_matrix())
        add_box_mm(it, (sx * 0.37 - 0.14, -0.55, 1.18), (sx * 0.37 + 0.14, -0.45, 1.36))
    add_box_mm(it, (-0.8, -1.3, 0.33), (0.8, -0.8, 0.58))
    add_box(it, (0, -1.05, 0.9), (1.6, 0.14, 0.62), Euler((math.radians(-10), 0, 0)).to_matrix())
    add_box_mm(it, (-0.86, 0.85, 0.55), (0.86, 1.32, 0.92))
    add_box_mm(it, (-0.12, -0.3, 0.33), (0.12, 0.85, 0.62))
    parts.append(mesh_obj("Car_Interior", it, ["car_interior"], "car_interior", bevel=0.03, bevel_seg=2,
                          smooth_angle=50))
    sw = bmesh.new()
    add_torus(sw, (0, 0, 0), 0.18, 0.016, 28, 8, axis="Y")
    add_cyl(sw, (0, 0, 0), (0, 0.25, 0), 0.025)
    for a in (0, 2.2, 4.1):
        add_cyl(sw, (0, 0, 0), (0.17 * math.cos(a), 0, 0.17 * math.sin(a)), 0.012, seg=6)
    steer = mesh_obj("Car_SteeringWheel", sw, ["plastic_black"], "plastic_black", smooth_angle=60)
    steer.location = (-0.37, 0.62, 0.95)
    steer.rotation_euler = (math.radians(-24), 0, 0)
    car_body = join(parts, "Car_Body")
    car_body.parent = root
    steer.parent = root
    # driver door: separate node, origin on the front hinge, panel extends -Y
    dd = bmesh.new()
    add_box_mm(dd, (-0.012, -1.1, 0.36), (0.0, 0.0, 0.93))
    add_box_mm(dd, (-0.022, -0.35, 0.8), (-0.01, -0.22, 0.83))
    door = mesh_obj("Car_DriverDoor", dd, ["car_paint"], "car_paint", bevel=0.004)
    dg = bmesh.new()
    add_box_mm(dg, (0.005, -1.0, 0.95), (0.012, -0.05, 1.35))
    dwin = mesh_obj("Car_DriverDoor_Window", dg, ["car_glass"])
    door.parent = root
    door.location = (-0.895, 1.05, 0)
    dwin.parent = door
    door["interactive"] = "car_door"
    seat = empty("Car_DriverSeat", (-0.37, -0.12, 1.12), (math.radians(90), 0, 0), parent=root,
                 note="driver eye point; looks along the car forward axis")
    dash = empty("Car_Dashboard_Spot", (0.35, 0.95, 0.95), parent=root, note="passenger-side dash top (box placement)")
    bpy.context.view_layer.update()
    cw = root.matrix_world
    INTERACTIVES.append({"node": "Car_DriverDoor", "type": "door", "state": "closed",
                         "hinge": b2g(cw @ Vector((-0.895, 1.05, 0))), "axis": [0, 1, 0],
                         "yawClosed": 0.0, "yawOpen": round(math.radians(-65), 4),
                         "note": "child of Car; rotate local Y (glTF) to swing out"})
    ANCHORS["car_seat_world"] = cw @ Vector((-0.37, -0.12, 1.12))
    ANCHORS["car_forward_world"] = (cw.to_3x3() @ Vector((0, 1, 0))).normalized()
    solid("car", tuple(cw @ Vector((-0.95, -2.42, 0))), tuple(cw @ Vector((0.95, 2.42, 1.46))))
    return [root, car_body, door, dwin, seat, dash, steer] + wheels


# ------------------------------------------------------------------ package & note
def build_package():
    spot = empty("Package_Spot", (6.0, -0.52, 0.012), note="package rests here (morning)")
    w, d, h = 0.32, 0.24, 0.17
    bx = bmesh.new()
    add_box_mm(bx, (-w / 2, -d / 2, 0), (w / 2, d / 2, h))
    tape = bmesh.new()
    add_box_mm(tape, (-0.025, -d / 2 - 0.001, 0), (0.025, d / 2 + 0.001, h + 0.001))
    box = mesh_obj("Package_Box", bx, ["cardboard"], "cardboard", bevel=0.003)
    tp = mesh_obj("Package_Tape", tape, ["plastic_black"], "plastic_black")
    tp.parent = box
    box.location = (6.0, -0.52, 0.012)
    box.rotation_euler = (0, 0, math.radians(8))
    box["interactive"] = "package"
    lid = bmesh.new()
    add_box_mm(lid, (-w / 2 - 0.004, 0, 0), (w / 2 + 0.004, d + 0.004, 0.012))  # hinge along back edge
    li = mesh_obj("Package_Lid", lid, ["cardboard"], "cardboard", bevel=0.002)
    li.parent = box
    li.location = (0, -d / 2 - 0.002, h)
    # timer device inside the box (revealed when the lid opens)
    tm = bmesh.new()
    add_box_mm(tm, (-0.09, -0.06, 0.0), (0.09, 0.06, 0.06))
    timer = mesh_obj("Package_Timer", tm, ["plastic_black"], "plastic_black", bevel=0.004)
    timer.parent = box
    timer.location = (0, 0, h - 0.08)
    me = bpy.data.meshes.new("Package_TimerScreen")
    me.from_pydata([(-0.07, -0.04, 0.0605), (0.07, -0.04, 0.0605), (0.07, 0.04, 0.0605), (-0.07, 0.04, 0.0605)],
                   [], [(0, 1, 2, 3)])
    me.uv_layers.new(name="UVMap")
    for li_, uv in zip(range(4), [(0, 0), (1, 0), (1, 1), (0, 1)]):
        me.uv_layers[0].data[li_].uv = uv
    me.materials.append(MATS["timer_screen"])
    scr = link(bpy.data.objects.new("Package_TimerScreen", me), timer)
    scr["canvas_surface"] = True
    # note on top of the lid (A5 sheet, slightly curled), UV 0..1 over the sheet
    nb = bmesh.new()
    bmesh.ops.create_grid(nb, x_segments=4, y_segments=6, size=0.5,
                          matrix=Matrix.Diagonal((0.148, 0.21, 1, 1)))
    uv = nb.loops.layers.uv.verify()
    for f in nb.faces:
        for lp in f.loops:
            lp[uv].uv = (lp.vert.co.x / 0.148 + 0.5, lp.vert.co.y / 0.21 + 0.5)
    for v in nb.verts:
        v.co.z = 0.004 * (v.co.y / 0.105) ** 2
    note = mesh_obj("Note", nb, ["note"], keep_uv=True, smooth_angle=80)
    note.parent = li
    note.location = (0.0, d / 2 + 0.002, 0.0135)
    note.rotation_euler = (0, 0, math.radians(-6))
    note["interactive"] = "note"
    INTERACTIVES.extend([
        {"node": "Package_Box", "type": "pickup", "position": b2g((6.0, -0.52, 0.012)), "lid": "Package_Lid",
         "timerScreen": "Package_TimerScreen", "note": "carry to the car; open lid there"},
        {"node": "Package_Lid", "type": "lid", "axis": "local X (glTF)", "openAngle": round(math.radians(-110), 4)},
        {"node": "Note", "type": "readable", "attachedTo": "Package_Lid",
         "textureSlot": "M_note baseColor (replace with a CanvasTexture for the real text)"},
    ])
    return [spot, box, tp, li, timer, scr, note]


# ------------------------------------------------------------------ anchors / manifest
def build_anchors():
    out = []
    out.append(empty("Stalker_Garden", (3.25, 14.0, GROUND), (0, 0, math.pi), character="man_casual",
                     note="man stands here facing the house"))
    out.append(empty("Stalker_Porch", (6.0, -0.95, 0.0), (0, 0, 0), character="man_suit"))
    out.append(empty("Stalker_BackDoor", (10.75, 9.55, GROUND), (0, 0, math.pi), character="man_suit"))
    for nm, p in (("Spawn_Sofa", (2.65, 6.45, 1.12)), ("Spawn_Kitchen", (8.8, 6.9, 1.62)),
                  ("Spawn_Hallway", (6.0, 0.9, 1.62))):
        out.append(empty(nm, p, spawn=True))
    return out


def char_anchor(name, pos, face_dir, character):
    """yaw = rotation.y for a model whose forward is +Z (glTF), e.g. man_*.glb."""
    g = (face_dir[0], -face_dir[1])
    return {"node": name, "position": b2g(pos), "yaw": round(math.atan2(g[0], g[1]), 4), "character": character}


def spawn(pos, look):
    d = Vector(look) - Vector(pos)
    return {"position": b2g(pos), "lookAt": b2g(look), "yaw": yaw_from_dir_blender(d),
            "pitch": round(math.atan2(d.z, math.hypot(d.x, d.y)), 4)}


def write_manifest(path):
    cols = []
    for name, a, b in COLLIDERS:
        ga, gb = b2g(a), b2g(b)
        cols.append({"name": name, "min": [min(ga[i], gb[i]) for i in range(3)],
                     "max": [max(ga[i], gb[i]) for i in range(3)]})
    seat = ANCHORS["car_seat_world"]
    fwd = ANCHORS["car_forward_world"]

    def region(name, mn, mx, kind="walk"):
        ga, gb = b2g(mn), b2g(mx)
        return {"name": name, "kind": kind, "min": [min(ga[i], gb[i]) for i in range(3)],
                "max": [max(ga[i], gb[i]) for i in range(3)]}
    man = {
        "version": 1, "scene": "house", "glb": "house.glb", "glbOptimized": "house.opt.glb",
        "units": "meters",
        "coordinateSystem": "glTF / three.js, +Y up. House front faces +Z (street), garden at -Z.",
        "spawns": {
            "sofa": dict(spawn((2.65, 6.45, 1.12), (2.65, 3.36, 0.97)), seated=True,
                         lookAwayTarget=b2g((3.25, 14.0, 1.6)), note="TV ahead; turn ~180° to see the garden"),
            "kitchen": dict(spawn((8.8, 6.9, 1.62), (8.9, 8.4, 1.0))),
            "hallway_peephole": dict(spawn((6.0, 0.5, 1.6), (6.0, 0.25, 1.55)), peephole="Peephole"),
            "front_door_morning": dict(spawn((6.0, 0.9, 1.62), (6.0, -0.52, 0.1)),
                                       note="front door must be opened; package at Package_Spot"),
            "car_seat": dict(spawn(tuple(seat), tuple(seat + fwd * 5 - Vector((0, 0, 0.3)))), seated=True,
                             node="Car_DriverSeat"),
        },
        "characters": {
            "garden": char_anchor("Stalker_Garden", (3.25, 14.0, GROUND), (0, -1, 0), "man_casual.glb"),
            "porch": char_anchor("Stalker_Porch", (6.0, -0.95, 0.0), (0, 1, 0), "man_suit.glb"),
            "back_door": char_anchor("Stalker_BackDoor", (10.75, 9.55, GROUND), (0, -1, 0), "man_suit.glb"),
            "note": "characters face +Z in their own glb; set rotation.y = yaw",
        },
        "lights": LIGHTS,
        "environment": {
            "night": {"sky": [0.004, 0.006, 0.012], "moon": {"direction": b2g((-0.3, -0.5, -0.8)),
                      "color": [0.55, 0.65, 0.9], "intensity": 0.08}, "fog": {"color": [0.01, 0.012, 0.02], "density": 0.02}},
            "dawn": {"sky": [0.12, 0.14, 0.2], "sun": {"direction": b2g((0.6, 0.4, -0.15)),
                     "color": [1.0, 0.7, 0.5], "intensity": 0.6}, "fog": {"color": [0.25, 0.27, 0.32], "density": 0.015}},
        },
        "interactives": INTERACTIVES,
        "colliders": cols,
        "nav": {
            "bounds": {k: region("plot", (-1, -8.5, GROUND), (13, 20, 3))[k] for k in ("min", "max")},
            "regions": [
                region("living", (0.3, 3.1, 0), (5.0, 8.7, H)),
                region("hallway", (5.1, 0.3, 0), (6.9, 6.0, H)),
                region("kitchen", (7.0, 3.1, 0), (11.7, 8.7, H)),
                region("garden", (-0.9, 9.0, GROUND), (12.9, 19.9, 3)),
                region("front_yard", (-1, -7.3, GROUND), (13, 0, 3)),
                region("street", (-10, -16, GROUND), (22, -7.3, 3), "walk_restricted"),
            ],
            "doorways": [
                {"between": ["hallway", "living"], **region("dw1", (5.0, 3.9, 0), (5.1, 5.1, 2.1))},
                {"between": ["hallway", "kitchen"], **region("dw2", (6.9, 3.9, 0), (7.0, 5.1, 2.1))},
                {"between": ["hallway", "front_yard"], "door": "FrontDoor", **region("dw3", (5.55, 0, 0), (6.45, 0.3, 2.1))},
                {"between": ["kitchen", "garden"], "door": "BackDoor", **region("dw4", (10.3, 8.7, 0), (11.2, 9.0, 2.1))},
                {"between": ["living", "garden"], "door": "SlidingDoor_Slide", **region("dw5", (2.45, 8.7, 0), (3.95, 9.0, 2.2))},
            ],
        },
        "materials": {k: v.name for k, v in MATS.items()},
        "videoSurfaces": [{"node": "TV_Screen", "material": "M_tv_screen", "aspect": 16 / 9,
                           "note": "replace material.map and emissiveMap with a VideoTexture; UV 0..1, flipY=false"}],
        "canvasSurfaces": [{"node": "Package_TimerScreen", "material": "M_timer_screen", "aspect": 1.75},
                           {"node": "Note", "material": "M_note", "aspect": 0.705}],
    }
    with open(path, "w") as f:
        json.dump(man, f, indent=1)


# ------------------------------------------------------------------ preview
def render_preview(path, man_glb=None, time_limit=110):
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = 32
    sc.cycles.time_limit = time_limit
    sc.cycles.use_denoising = True
    sc.cycles.max_bounces = 4
    sc.cycles.transparent_max_bounces = 8
    sc.render.resolution_x, sc.render.resolution_y = 960, 540
    sc.view_settings.view_transform = "AgX"
    sc.view_settings.exposure = 0.9
    world = bpy.data.worlds.new("Night")
    sc.world = world
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.006, 0.008, 0.016, 1)
    world.node_tree.nodes["Background"].inputs["Strength"].default_value = 1.0

    def plight(name, pos, watts, color, radius=0.05, kind="POINT"):
        ld = bpy.data.lights.new(name, kind)
        ld.energy = watts
        ld.color = color
        if kind == "POINT":
            ld.shadow_soft_size = radius
        o = link(bpy.data.objects.new(name, ld))
        o.location = pos
        return o
    plight("L_pendant", (2.65, 5.6, H - 0.8), 45, (1, 0.75, 0.5), 0.1)
    plight("L_floor", (4.35, 7.35, 1.52), 30, (1, 0.75, 0.5), 0.08)
    tv = plight("L_tv", (2.65, 3.42, 0.97), 25, (0.55, 0.65, 1.0), kind="AREA")
    tv.data.shape = "RECTANGLE"; tv.data.size, tv.data.size_y = 1.2, 0.7
    tv.rotation_euler = (math.radians(-90), 0, 0)
    plight("L_kitchen", (9.35, 5.8, H - 0.15), 40, (0.9, 0.95, 1), 0.15)
    plight("L_porch", (5.17, -0.35, 1.85), 25, (1, 0.75, 0.5))
    plight("L_street", (2.0, -9.35, 5.7), 600, (1, 0.62, 0.35), 0.15)
    sun = bpy.data.lights.new("Moon", "SUN"); sun.energy = 0.06; sun.color = (0.6, 0.7, 1.0); sun.angle = 0.02
    so = link(bpy.data.objects.new("Moon", sun)); so.rotation_euler = (math.radians(55), 0, math.radians(200))
    if man_glb and os.path.exists(man_glb):
        g = bpy.data.node_groups.get("glTF Material Output")
        if g:  # the importer would reuse our minimal group and miss its extra sockets
            g.name = "glTF Material Output (exported)"
        before = set(bpy.data.objects)
        bpy.ops.import_scene.gltf(filepath=man_glb)
        new = [o for o in bpy.data.objects if o not in before]
        roots = [o for o in new if o.parent is None]
        for r in roots:
            r.location = (3.25, 14.0, GROUND)
            r.rotation_euler = (0, 0, 0)  # man faces Blender -Y (towards the house)
    cam_d = bpy.data.cameras.new("Cam"); cam_d.lens = 20
    cam = link(bpy.data.objects.new("PreviewCam", cam_d))
    cam.location = (2.65, 6.45, 1.12)
    cam.rotation_euler = (math.radians(90), 0, 0)  # look +Y (towards the garden)
    sc.camera = cam
    sc.render.filepath = path
    sc.render.image_settings.file_format = "PNG"
    bpy.ops.render.render(write_still=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-textures-regen", action="store_true")
    ap.add_argument("--preview", action="store_true")
    ap.add_argument("--man", default=os.path.join(lib.ASSET_DIR, "man_casual.glb"))
    ap.add_argument("--blend", action="store_true")
    ap.add_argument("--out", default=os.path.join(lib.ASSET_DIR, "house.glb"))
    a = ap.parse_args()
    t0 = time.time()
    if not a.no_textures_regen or not os.path.exists(os.path.join(lib.TEX_DIR, "doormat_orm.png")):
        subprocess.check_call([sys.executable, os.path.join(lib.PIPE, "textures", "house_textures.py")])
    lib.reset_scene()
    build_materials()
    build_shell()
    build_windows()
    build_doors()
    build_living()
    build_kitchen()
    build_hall()
    build_lights()
    build_grounds()
    build_garden()
    build_neighbours()
    build_car()
    build_package()
    build_anchors()
    lib.export_glb(a.out)
    write_manifest(os.path.splitext(a.out)[0] + ".json")
    print(f"exported {a.out} ({os.path.getsize(a.out) / 1e6:.1f} MB) in {time.time() - t0:.1f}s, "
          f"{len(bpy.data.objects)} objects")
    if a.blend:
        bpy.ops.wm.save_as_mainfile(filepath=os.path.join(lib.HERE, "house.blend"))
    if a.preview:
        t1 = time.time()
        render_preview(os.path.join(lib.PIPE, "preview_house.png"), a.man)
        print(f"preview rendered in {time.time() - t1:.1f}s")


if __name__ == "__main__":
    main()
