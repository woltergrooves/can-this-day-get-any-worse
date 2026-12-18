#!/usr/bin/env bash
# Optimize glTF/GLB files for the web with glTF-Transform.
#
#   pipeline/optimize.sh path/to/scene.glb [more.glb ...]
#   pipeline/optimize.sh                      # defaults to web/public/assets/*.glb (not *.opt.glb)
#
# Steps: dedup -> prune -> weld -> instance (>=8 copies, EXT_mesh_gpu_instancing)
#        -> resize (max 2048) -> textures: KTX2 if `toktx` is on PATH, else WebP
#        -> meshopt (EXT_meshopt_compression).
# Writes <name>.opt.glb next to the source and prints size before/after.
#
# Runtime requirements in three.js for the output:
#   loader.setMeshoptDecoder(MeshoptDecoder)   // three/examples/jsm/libs/meshopt_decoder.module.js
#   KTX2 output only: loader.setKTX2Loader(new KTX2Loader().setTranscoderPath(...).detectSupport(renderer))
#   WebP: supported natively by GLTFLoader (EXT_texture_webp).
#
# Env knobs: MAX_TEX=2048  WEBP_Q=82  WEBP_Q_NORMAL=88  INSTANCE_MIN=8  NO_INSTANCE=1
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"
GT="$HERE/node_modules/.bin/gltf-transform"
MAX_TEX="${MAX_TEX:-2048}"
WEBP_Q="${WEBP_Q:-82}"
WEBP_Q_NORMAL="${WEBP_Q_NORMAL:-88}"
INSTANCE_MIN="${INSTANCE_MIN:-8}"

if [[ ! -x "$GT" ]]; then
  echo "installing @gltf-transform/cli locally in $HERE ..."
  (cd "$HERE" && npm install --no-audit --no-fund)
fi

if [[ $# -eq 0 ]]; then
  shopt -s nullglob
  set -- $(ls "$ROOT"/web/public/assets/*.glb 2>/dev/null | grep -v '\.opt\.glb$' || true)
  [[ $# -eq 0 ]] && { echo "no input .glb files"; exit 1; }
fi

human() { numfmt --to=iec --suffix=B "$1" 2>/dev/null || echo "$1 B"; }

if command -v toktx >/dev/null 2>&1; then
  TEX_MODE=ktx2
else
  TEX_MODE=webp
fi
echo "texture compression: $TEX_MODE $( [[ $TEX_MODE == webp ]] && echo '(toktx not found -> KTX2 unavailable)')"

for SRC in "$@"; do
  [[ "$SRC" == *.opt.glb ]] && continue
  OUT="${SRC%.glb}.opt.glb"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  echo "== $SRC"
  "$GT" dedup  "$SRC"        "$TMP/1.glb"  >/dev/null
  "$GT" prune  "$TMP/1.glb"  "$TMP/2.glb" --keep-leaves true --keep-solid-textures true >/dev/null
  "$GT" weld   "$TMP/2.glb"  "$TMP/3.glb"  >/dev/null
  if [[ -z "${NO_INSTANCE:-}" ]]; then
    "$GT" instance "$TMP/3.glb" "$TMP/4.glb" --min "$INSTANCE_MIN" >/dev/null
  else
    cp "$TMP/3.glb" "$TMP/4.glb"
  fi
  "$GT" resize "$TMP/4.glb"  "$TMP/5.glb" --width "$MAX_TEX" --height "$MAX_TEX" >/dev/null
  if [[ $TEX_MODE == ktx2 ]]; then
    # UASTC for normal maps (quality), ETC1S for everything else (size)
    "$GT" uastc "$TMP/5.glb" "$TMP/6a.glb" --slots "normalTexture" --level 2 --zstd 18 >/dev/null
    "$GT" etc1s "$TMP/6a.glb" "$TMP/6.glb" --quality 200 >/dev/null
  else
    # normal maps at higher quality first, then the rest (still PNG) at default quality
    "$GT" webp "$TMP/5.glb"  "$TMP/6a.glb" --slots "normalTexture" --quality "$WEBP_Q_NORMAL" >/dev/null
    "$GT" webp "$TMP/6a.glb" "$TMP/6.glb"  --formats png --quality "$WEBP_Q" >/dev/null
  fi
  "$GT" meshopt "$TMP/6.glb" "$OUT" --level medium >/dev/null
  B=$(stat -c %s "$SRC"); A=$(stat -c %s "$OUT")
  printf "   before: %s\n   after:  %s  (%s%%)\n   -> %s\n" "$(human "$B")" "$(human "$A")" "$(( A * 100 / B ))" "$OUT"
  rm -rf "$TMP"; trap - EXIT
done
