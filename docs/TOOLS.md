# Toolchain — horror game

## Hoe het werkt (kort)

```
Blender (bpy, headless in Claude's werkruimte)  ──►  .glb  ──►  gltf-transform (meshopt + WebP)  ──►  three.js WebGPU in de browser
          ▲                                                                                          (WebGL2-fallback, iPad/iPhone/Mac)
AI-texturen (Nano Banana Pro nu, Nano Banana 3 zodra beschikbaar)  ──►  albedo → normal/roughness/AO (OpenCV)
```

## 1. Blender
- **In de cloud-werkruimte:** Blender 5.3.1 als Python-module (`pip install bpy`). Claude bouwt, materialiseert en exporteert modellen hier zelf, zonder dat jouw Mac nodig is.
- **Op je MacBook Air 2019 (Intel):** Blender 5.x draait niet officieel op Intel-Macs. De laatste versie die het ondersteunt is **Blender 4.5 LTS** (ondersteund tot juli 2027). Die werkt prima voor bekijken/kleine edits, maar de Intel-GPU is traag voor zware scènes.

## 2. Blender MCP (Blender live besturen vanuit Claude Desktop)
| Optie | Blender-versie | Geschikt voor jouw Mac? |
|---|---|---|
| Officiële Blender Lab MCP-server | 5.1+ | Nee (Intel) |
| MCP for Blender (community, ahujasid) | 3.0+ | Ja, met Blender 4.5 LTS |

Op de Intel-Mac:
1. Installeer Blender 4.5 LTS (blender.org → Download → Previous versions → 4.5 LTS, macOS Intel).
2. `brew install uv`
3. `uvx mcp-for-blender install-addon` → in Blender: Edit → Preferences → Add-ons → zet **MCP for Blender** aan.
4. Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json`):
   ```json
   { "mcpServers": { "blender": { "command": "uvx", "args": ["blender-mcp"] } } }
   ```
5. Claude Desktop helemaal herstarten. Blender moet open staan.

Krijg je later een Apple Silicon Mac: gebruik dan de officiële Blender Lab-connector (Blender 5.1+), die is via de connectors-lijst in Claude Desktop toe te voegen.

## 3. Texturen met AI
- `pipeline/textures/gen_ai_texture.mjs` → seamless albedo → automatisch normal/roughness/AO.
- **Nu:** via Vercel AI Gateway, model `google/gemini-3-pro-image` (Nano Banana Pro). Zet zelf `AI_GATEWAY_API_KEY` als env-variabele.
- **Nano Banana 3** (uitgekomen 8 dec 2026) staat nog niet in de Vercel AI Gateway. Zodra het er staat, of met een eigen `GEMINI_API_KEY`, is het één env-variabele wisselen.
- Sleutels typ je altijd zelf in (Vercel dashboard of je terminal), nooit in de chat.
- Zonder sleutel: `procedural_textures.py` maakt offline goede basistexturen.

## 4. Browser-renderer
three.js r187 `WebGPURenderer` (valt automatisch terug op WebGL2) + TSL-postprocessing: GTAO, bloom, AgX/ACES-tonemapping, filmkorrel, vignet, chromatische aberratie. Zaklamp met schaduwen en gobo, flikkerende lampen, mist en stofdeeltjes.
Hosting: GitHub (`woltergrooves/<repo>`) + Vercel, zoals je andere games.
