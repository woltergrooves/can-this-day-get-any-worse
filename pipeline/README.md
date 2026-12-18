# Asset pipeline

Blender (bpy) + OpenCV + glTF-Transform. Produces web-ready `.glb` + a JSON manifest in
`web/public/assets/`. Everything runs headless on a laptop or CI box with no GPU.

```
pipeline/
  blender/build_test_scene.py     procedural test level (hospital corridor) -> corridor.glb + corridor.json
  textures/procedural_textures.py offline tileable PBR sets (OpenCV noise), 1024 px
  textures/make_pbr_from_albedo.py  albedo -> normal + ORM (+ height), optional seamless fix
  textures/gen_ai_texture.mjs     AI albedo (Vercel AI Gateway / Gemini) -> make_pbr_from_albedo.py
  optimize.sh                     dedup/prune/weld/instance/resize/WebP|KTX2/meshopt -> *.opt.glb
  preview.png                     low-sample Cycles CPU preview of the test scene
```

## Level 1: house + the man ("Can This Day Get Any Worse")

```bash
python3 pipeline/blender/build_house.py [--preview]     # house.glb + house.json (~15 s; preview ~75 s CPU)
python3 pipeline/blender/build_man.py   [--preview]     # man_casual.glb + man_suit.glb (~30 s)
pipeline/optimize.sh                                     # -> *.opt.glb  (house 7.6 MB, men ~2 MB each)
```

- `blender/lib.py` contains the shared helpers: box UVs, primitives, PBR material factory and export.
  New level builders should import it.
- `textures/house_textures.py` (26 sets) and `textures/character_textures.py` (skin, fabrics,
  hair, suit chest decal). Fine-grained materials are generated at 512 px to keep the house small.
- **The man** (`build_man.py`) is built from the MakeHuman hm08 CC0 base mesh plus CC0 macro,
  measure and expression targets from a sparse clone of `makehumancommunity/mpfb2` into `vendor/`.
  - Body: 1.95 m and thin. Upper arms, forearms and fingers are lengthened, so his fingertips hang
    past mid-thigh. The neck is long and thin.
  - Face: the head has its own material and a cylindrical UV. The face texture is baked per texel
    with waxy pale skin, darkened eye sockets, painted brows and bloodless lips. The eyes are set
    deeper, with near-black irises and a clear-coat "cornea".
  - Hair: a slicked, side-parted shell with a feathered hairline.
  - Clothes: separate garments (shirt, jacket, trousers or sweater) with real thickness. The suit
    has geometry for the lapels, tie, knot, buttons and collar band, white cuffs, and pressed
    trouser creases.
  - Morph targets: `smile`, `smile_teeth`, `mouth_open_slight`, `eyes_wide`. They are on
    `Man_Body` (only the `M_skin_face` primitive moves), `Man_Teeth` and `Man_Tongue`.
  - Clips (hand-keyed): `idle_breathe` and `wave`. There is no walk cycle.
  - Skeleton: `mixamorig:*` (52 bones), rest pose arms down, facing +Z.
- In `house.json`, `spawns`, `characters` (anchor plus `yaw` for a +Z-facing model), `lights`
  (each with a `night` and `day` state), `environment` (night/dawn), `interactives`,
  `colliders` (AABBs), `nav.regions` / `nav.doorways`, `videoSurfaces` (`TV_Screen`) and
  `canvasSurfaces` (`Package_TimerScreen`, `Note`) are all in glTF coordinates.

## Setup

```bash
pip install bpy opencv-python numpy          # add --break-system-packages on Debian-style systems
cd pipeline && npm install                   # installs @gltf-transform/cli locally
```

## Run

```bash
# 1. whole test scene: regenerates textures, builds, exports glb + manifest (~5 s)
python3 pipeline/blender/build_test_scene.py            # --preview  renders pipeline/preview.png (~35 s CPU)
                                                         # --blend    saves pipeline/blender/corridor.blend
                                                         # --no-textures-regen  reuse textures/out
# 2. optimize for the web (corridor 20.8 MB -> 1.8 MB)
pipeline/optimize.sh                                     # or: pipeline/optimize.sh path/to/any.glb
```

Textures only:

```bash
python3 pipeline/textures/procedural_textures.py --size 1024 [--only concrete,old_wood]
python3 pipeline/textures/make_pbr_from_albedo.py photo.jpg --out textures/out/brick --seamless --size 1024
#   --normal-strength 4  --rough-base 0.75  --metal 0..1 | --metal-mask m.png  --height h.png  --invert-height
```

AI textures (**untested against the live APIs**: written offline; shapes follow the
published docs and were checked against a local mock server):

```bash
export AI_GATEWAY_API_KEY=...                            # provider "gateway" (default)
node pipeline/textures/gen_ai_texture.mjs "blood-stained cracked hospital floor tiles" --name bloody_tiles
node pipeline/textures/gen_ai_texture.mjs "..." --name x --dry-run     # prints the request, no network
export GEMINI_API_KEY=... GEMINI_MODEL=<nano-banana-3-model-id>        # provider "gemini"
node pipeline/textures/gen_ai_texture.mjs "rusted riveted steel plate" --name steel --provider gemini --metal 1
```

Default models: gateway `google/gemini-3-pro-image` (Nano Banana Pro). Gemini direct:
`gemini-3-pro-image-preview` until the Nano Banana 3 id is confirmed (set `GEMINI_MODEL`).
Output: `textures/out/<name>_{raw,albedo,normal,orm,height}.png` + `<name>_prompt.txt`.
To use one in the scene, add the name to `MAT_TILE_M` in `build_test_scene.py`.

## Conventions (the contract with the renderer)

- Units are metres. glTF is +Y up; the corridor runs from z=0 to z=-20, spawn near z=-1 looking -Z.
- Materials: Principled BSDF fed only by image textures: baseColor (sRGB), normal (OpenGL / +Y),
  ORM (R=AO, G=roughness, B=metal). AO goes through a `glTF Material Output` node group so it
  exports as `occlusionTexture`. Tangents are exported.
- UVs are box-projected at real-world scale (`MAT_TILE_M` = metres per texture repeat).
- Repeated props share one mesh (doors, frames, lamps, debris). `optimize.sh` turns groups of ≥8
  sibling copies into `EXT_mesh_gpu_instancing`, so named nodes (doors, lamps) stay separate.
- Node extras: doors `{interactive:"door", state}`, lamp roots `{light_anchor:true, light_state}`,
  tube meshes `{emissive}`, `Spawn` `{spawn:true}`.
- No punctual lights are exported. The renderer creates them from `corridor.json`:

```jsonc
{
  "version": 1, "units": "meters", "glb": "corridor.glb", "glbOptimized": "corridor.opt.glb",
  "spawn": { "node": "Spawn", "position": [0,1.65,-1], "eyeHeight": 1.65, "yaw": 0, "lookAt": [0,1.6,-10] },
  "bounds": { "min": [...], "max": [...] },
  "lights": [ { "id": "lamp_01", "node": "Lamp_01", "tubeNode": "Lamp_01_Tubes", "type": "fluorescent",
               "position": [x,y,z], "color": [r,g,b], "intensity": 6, "range": 7,
               "state": "steady|flicker|off|broken_flicker", "flicker": bool, "castShadow": bool } ],
  "interactives": [ { "node": "Door_02", "type": "door", "state": "closed|half_open|locked",
                     "hinge": [x,y,z], "axis": [0,1,0], "yawClosed": r, "yawOpen": r, "yaw": r } ],
  "colliders": [ { "name": "wall_-1_0.0", "min": [x,y,z], "max": [x,y,z] } ],   // world AABBs
  "materials": { "floor_tiles": "M_floor_tiles", ... }
}
```

three.js loading of the optimized file:

```js
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);   // WebP + GPU instancing work out of the box
// if optimize.sh produced KTX2: loader.setKTX2Loader(new KTX2Loader().setTranscoderPath('/basis/').detectSupport(renderer))
```

`optimize.sh` uses KTX2 (UASTC normals + ETC1S others) automatically when `toktx`
(KTX-Software) is on PATH (`brew install ktx-software` on a Mac). Without it, it falls back
to WebP. KTX2 uses about 4-8× less VRAM, so switch to it before shipping.

## Hand-made assets: Blender + MCP on a Mac

1. Install Blender (4.x/5.x) and `uv` (`brew install uv`). Install the
   [blender-mcp](https://github.com/ahujasid/blender-mcp) add-on (`addon.py` → Edit ▸ Preferences ▸ Add-ons ▸ Install),
   then in the N-panel ▸ BlenderMCP click *Connect*.
2. Register the server with Claude: `claude mcp add blender -- uvx blender-mcp`
   (or the `mcpServers` entry `{"command":"uvx","args":["blender-mcp"]}` in Claude Desktop).
   Claude can then create and edit objects and materials live, and pull Poly Haven / Sketchfab assets
   if those options are on in the add-on panel.
3. You design and kit-bash. Keep to these rules: real scale (metres), apply transforms (Ctrl+A),
   use Principled BSDF with image textures only (bake procedural nodes first), clean names,
   linked duplicates (Alt+D) for repeated props. You can run `build_test_scene.py` functions
   from Blender's Text Editor to reuse the materials and UV helpers.
4. File ▸ Export ▸ glTF 2.0: format *glTF Binary*, *+Y Up*, *Apply Modifiers*, *Tangents*,
   *Custom Properties* (extras) on, *Punctual Lights* off. Save to `web/public/assets/<name>.glb`.
5. `pipeline/optimize.sh web/public/assets/<name>.glb`. Gameplay data (spawn, lights, triggers)
   goes either in custom properties on empties (exported as extras) or in a `<name>.json` like the one above.
