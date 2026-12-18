"""Shared bpy helpers for the procedural level builders.

Import order matters with the pip `bpy` module: bpy first, then bmesh/mathutils.
Scripts register materials with `pbr(name, texture_prefix, tile_m)` and then build
meshes with `mesh_obj(name, bm, [mat names], uv_mat)`.
"""
import math
import os

import bpy  # noqa: F401
import bmesh
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
PIPE = os.path.dirname(HERE)
ROOT = os.path.dirname(PIPE)
TEX_DIR = os.path.join(PIPE, "textures", "out")
ASSET_DIR = os.path.join(ROOT, "web", "public", "assets")

MATS = {}   # name -> bpy material
TILE = {}   # name -> metres per texture repeat (box-projected UVs)


# ------------------------------------------------------------------ scene
def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.unit_settings.system = "METRIC"
    sc.unit_settings.scale_length = 1.0
    MATS.clear()
    TILE.clear()


def b2g(v):
    """Blender Z-up -> glTF Y-up, rounded."""
    return [round(v[0], 4), round(v[2], 4), round(-v[1], 4)]


def yaw_from_dir_blender(d):
    """three.js camera yaw (rotation.y, radians) that looks along Blender direction d.
    yaw 0 looks toward glTF -Z == Blender +Y."""
    gx, gz = d[0], -d[1]
    return round(math.atan2(-gx, -gz), 4)


def link(obj, parent=None):
    bpy.context.scene.collection.objects.link(obj)
    if parent is not None:
        obj.parent = parent
    return obj


def empty(name, loc, rot=(0, 0, 0), parent=None, size=0.2, **props):
    e = link(bpy.data.objects.new(name, None), parent)
    e.empty_display_type = "PLAIN_AXES"
    e.empty_display_size = size
    e.location = loc
    e.rotation_euler = rot
    for k, v in props.items():
        e[k] = v
    return e


# ------------------------------------------------------------------ geometry
def box_uv(bm, tile, swap=False, offset=(0.0, 0.0)):
    """Box projection in object space, metres per repeat. swap rotates 90°."""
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
            lp[uv].uv = (u / tile + offset[0], v / tile + offset[1])


def add_box(bm, center, size, rot=None):
    m = Matrix.Translation(Vector(center))
    if rot is not None:
        m = m @ (rot.to_4x4() if hasattr(rot, "to_4x4") else rot)
    m = m @ Matrix.Diagonal(Vector((size[0], size[1], size[2], 1.0)))
    return bmesh.ops.create_cube(bm, size=1.0, matrix=m)["verts"]


def add_box_mm(bm, mn, mx):
    """Axis-aligned box from min/max corners."""
    c = [(a + b) / 2 for a, b in zip(mn, mx)]
    s = [abs(b - a) for a, b in zip(mn, mx)]
    return add_box(bm, c, s)


def add_cyl(bm, p0, p1, r, seg=12, caps=True, r2=None):
    p0, p1 = Vector(p0), Vector(p1)
    d = p1 - p0
    rot = d.to_track_quat("Z", "Y").to_matrix().to_4x4()
    m = Matrix.Translation((p0 + p1) / 2) @ rot
    return bmesh.ops.create_cone(bm, cap_ends=caps, cap_tris=False, segments=seg,
                                 radius1=r, radius2=r if r2 is None else r2,
                                 depth=d.length, matrix=m)["verts"]


def add_sphere(bm, center, radius, subdiv=2, scale=(1, 1, 1), jitter=0.0, rng=None):
    m = Matrix.Translation(Vector(center)) @ Matrix.Diagonal(Vector((*scale, 1)))
    vs = bmesh.ops.create_icosphere(bm, subdivisions=subdiv, radius=radius, matrix=m)["verts"]
    if jitter and rng is not None:
        c = Vector(center)
        for v in vs:
            v.co = c + (v.co - c) * (1 + rng.uniform(-jitter, jitter))
    return vs


def add_torus(bm, center, R, r, seg=24, rseg=8, axis="Y"):
    """Torus around `axis` built from quads."""
    verts = []
    for i in range(seg):
        a = 2 * math.pi * i / seg
        ring = []
        for j in range(rseg):
            b = 2 * math.pi * j / rseg
            x = (R + r * math.cos(b)) * math.cos(a)
            y = (R + r * math.cos(b)) * math.sin(a)
            z = r * math.sin(b)
            p = {"Z": (x, y, z), "Y": (x, z, y), "X": (z, x, y)}[axis]
            ring.append(bm.verts.new(Vector(center) + Vector(p)))
        verts.append(ring)
    for i in range(seg):
        for j in range(rseg):
            a, b = verts[i][j], verts[(i + 1) % seg][j]
            c, d = verts[(i + 1) % seg][(j + 1) % rseg], verts[i][(j + 1) % rseg]
            bm.faces.new((a, b, c, d))
    return [v for ring in verts for v in ring]


def extrude_profile(bm, pts_yz, x0, x1):
    """Polygon in the YZ plane (list of (y,z), CCW seen from +X) extruded from x0 to x1."""
    a = [bm.verts.new((x0, y, z)) for y, z in pts_yz]
    b = [bm.verts.new((x1, y, z)) for y, z in pts_yz]
    n = len(pts_yz)
    bm.faces.new(list(reversed(a)))
    bm.faces.new(b)
    sides = []
    for i in range(n):
        j = (i + 1) % n
        sides.append(bm.faces.new((a[i], a[j], b[j], b[i])))
    return a + b, sides


def mesh_obj(name, bm, mat_names, uv_mat=None, swap=False, bevel=0.0, bevel_seg=2,
             smooth_angle=35, uv_tile=None, keep_uv=False):
    """bmesh -> linked object. N-gons are triangulated (needed for tangents).
    Bevel uses a real modifier, applied immediately (no live modifiers at export)."""
    ngons = [f for f in bm.faces if len(f.verts) > 4]
    if ngons:
        bmesh.ops.triangulate(bm, faces=ngons)
    if not keep_uv and (uv_mat or uv_tile):
        box_uv(bm, uv_tile or TILE[uv_mat], swap)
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
        apply_modifiers(ob)
    ob.data.shade_smooth()
    ob.data.set_sharp_from_angle(angle=math.radians(smooth_angle))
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
    # bevel can create n-gons again -> triangulate for tangent export
    bm = bmesh.new()
    bm.from_mesh(new)
    ng = [f for f in bm.faces if len(f.verts) > 4]
    if ng:
        bmesh.ops.triangulate(bm, faces=ng)
        bm.to_mesh(new)
    bm.free()


def join(objs, name):
    objs = [o for o in objs if o]
    with bpy.context.temp_override(active_object=objs[0], object=objs[0],
                                   selected_objects=objs, selected_editable_objects=objs):
        bpy.ops.object.join()
    objs[0].name = name
    objs[0].data.name = name
    return objs[0]


def take_mesh(ob, name):
    """Detach an object's mesh for re-use (instancing) and delete the object."""
    me = ob.data
    me.name = name
    bpy.data.objects.remove(ob)
    return me


def instance(name, mesh, loc, rot=(0, 0, 0), scale=(1, 1, 1), parent=None, **props):
    o = link(bpy.data.objects.new(name, mesh), parent)
    o.location = loc
    o.rotation_euler = rot
    o.scale = scale
    for k, v in props.items():
        o[k] = v
    return o


# ------------------------------------------------------------------ materials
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


def pbr(name, tex, tile=1.0, *, alpha=None, emissive=None, emissive_strength=1.0,
        normal_strength=1.0, double_sided=False, tex_dir=None):
    """Image-texture PBR material: <tex>_albedo / _normal / _orm (R=AO,G=rough,B=metal).
    alpha: float -> blended. emissive: 'albedo' to drive emission with the base map."""
    d = tex_dir or TEX_DIR
    m = bpy.data.materials.new("M_" + name)
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial"); out.location = (600, 0)
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled"); bsdf.location = (250, 0)
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    base = nt.nodes.new("ShaderNodeTexImage"); base.location = (-400, 300)
    base.image = load_img(os.path.join(d, f"{tex}_albedo.png"), False)
    nt.links.new(base.outputs["Color"], bsdf.inputs["Base Color"])
    orm = nt.nodes.new("ShaderNodeTexImage"); orm.location = (-400, 0)
    orm.image = load_img(os.path.join(d, f"{tex}_orm.png"), True)
    sep = nt.nodes.new("ShaderNodeSeparateColor"); sep.location = (-100, 0)
    nt.links.new(orm.outputs["Color"], sep.inputs["Color"])
    nt.links.new(sep.outputs["Green"], bsdf.inputs["Roughness"])
    nt.links.new(sep.outputs["Blue"], bsdf.inputs["Metallic"])
    grp = nt.nodes.new("ShaderNodeGroup"); grp.node_tree = gltf_output_group()
    grp.location = (250, -400)
    nt.links.new(sep.outputs["Red"], grp.inputs["Occlusion"])
    nrm = nt.nodes.new("ShaderNodeTexImage"); nrm.location = (-400, -300)
    nrm.image = load_img(os.path.join(d, f"{tex}_normal.png"), True)
    nmap = nt.nodes.new("ShaderNodeNormalMap"); nmap.location = (-100, -300)
    nmap.inputs["Strength"].default_value = normal_strength
    nt.links.new(nrm.outputs["Color"], nmap.inputs["Color"])
    nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])
    if alpha is not None:
        bsdf.inputs["Alpha"].default_value = alpha
        m.surface_render_method = "BLENDED"
    if emissive == "albedo":
        nt.links.new(base.outputs["Color"], bsdf.inputs["Emission Color"])
        bsdf.inputs["Emission Strength"].default_value = emissive_strength
    m.use_backface_culling = not double_sided
    MATS[name] = m
    TILE[name] = tile
    return m


def flat(name, color, *, rough=0.5, metal=0.0, emission=None, strength=0.0, alpha=None,
         double_sided=False):
    """Factor-only material (exports as glTF factors). Use for glass, lamp emitters, etc."""
    m = bpy.data.materials.new("M_" + name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    if emission is not None:
        b.inputs["Emission Color"].default_value = (*emission, 1)
        b.inputs["Emission Strength"].default_value = strength
    if alpha is not None:
        b.inputs["Alpha"].default_value = alpha
        m.surface_render_method = "BLENDED"
    m.use_backface_culling = not double_sided
    MATS[name] = m
    TILE[name] = 1.0
    return m


# ------------------------------------------------------------------ export
def export_glb(path, selection=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if selection is not None:
        for o in bpy.context.scene.objects:
            o.select_set(o in selection)
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", export_extras=True, export_yup=True,
        export_apply=True, export_lights=False, export_cameras=False,
        export_image_format="AUTO", export_tangents=True, export_materials="EXPORT",
        use_selection=selection is not None)
