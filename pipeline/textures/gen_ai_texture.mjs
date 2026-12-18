#!/usr/bin/env node
// Generate a seamless PBR albedo with an AI image model, then derive normal/ORM.
//
// ⚠ UNTESTED AGAINST THE LIVE APIs: written in an offline sandbox. Request/response
//   shapes follow the published docs (Vercel AI Gateway chat-completions image output;
//   Gemini generateContent with responseModalities IMAGE). Use --dry-run to inspect
//   the exact request, and expect to adjust if a provider changes its schema.
//
// Usage:
//   node gen_ai_texture.mjs "<material description>" --name rotten_carpet [options]
//
// Options:
//   --name <id>            output basename (required)                 e.g. bloody_tiles
//   --out <dir>            output dir (default: ./out next to this file)
//   --provider <p>         gateway | gemini  (default: $TEXTURE_PROVIDER or gateway)
//   --model <id>           override model id
//   --size <px>            final texture size (default 1024)
//   --no-seamless          skip the offset-crossfade seam fix (if the model already tiles well)
//   --normal-strength <n>  passed to make_pbr_from_albedo.py (default 4)
//   --metal <0..1>         constant metallic (default 0)
//   --rough-base <0..1>    base roughness (default 0.75)
//   --no-pbr               only save the albedo
//   --dry-run              print the HTTP request (API key redacted) and exit
//
// Env:
//   provider gateway: AI_GATEWAY_API_KEY (required), AI_GATEWAY_MODEL
//                     (default google/gemini-3-pro-image = Nano Banana Pro),
//                     AI_GATEWAY_URL (default https://ai-gateway.vercel.sh/v1)
//   provider gemini : GEMINI_API_KEY (required), GEMINI_MODEL
//                     (default gemini-3-pro-image-preview; set this to the Nano Banana 3
//                     model id once Google publishes/confirms it), GEMINI_URL
//                     (default https://generativelanguage.googleapis.com/v1beta)
//   PYTHON           python executable for the PBR step (default python3)

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = { _: [], seamless: true, pbr: true, size: 1024, normalStrength: 4, metal: 0, roughBase: 0.75 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) die(`missing value for ${k}`);
      return argv[++i];
    };
    switch (k) {
      case "--name": a.name = next(); break;
      case "--out": a.out = next(); break;
      case "--provider": a.provider = next(); break;
      case "--model": a.model = next(); break;
      case "--size": a.size = parseInt(next(), 10); break;
      case "--normal-strength": a.normalStrength = parseFloat(next()); break;
      case "--metal": a.metal = parseFloat(next()); break;
      case "--rough-base": a.roughBase = parseFloat(next()); break;
      case "--no-seamless": a.seamless = false; break;
      case "--no-pbr": a.pbr = false; break;
      case "--dry-run": a.dryRun = true; break;
      case "-h": case "--help": a.help = true; break;
      default:
        if (k.startsWith("--")) die(`unknown option ${k}`);
        a._.push(k);
    }
  }
  return a;
}

function die(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

// Prompt tuned for usable PBR albedo: no baked lighting, orthographic, tileable.
export function buildPrompt(description) {
  return [
    `Seamless tileable texture of ${description}.`,
    "Flat, perfectly evenly lit albedo / base color map for a PBR material.",
    "Orthographic top-down view, camera exactly perpendicular to the surface, no perspective, no vanishing point.",
    "No shadows, no highlights, no specular reflections, no ambient occlusion, no vignette, no lighting gradient.",
    "The pattern must wrap seamlessly on all four edges (left-right and top-bottom) with no visible seams or borders.",
    "Fills the entire square frame edge to edge; no objects, no text, no watermark, no frame, no people.",
    "Photorealistic real-world material detail, physically plausible colors, grimy, aged and worn, suitable for an abandoned building in a realistic horror game.",
    "Square 1:1 image.",
  ].join(" ");
}

function providerConfig(a) {
  const provider = a.provider || process.env.TEXTURE_PROVIDER || "gateway";
  if (provider === "gateway") {
    const base = (process.env.AI_GATEWAY_URL || "https://ai-gateway.vercel.sh/v1").replace(/\/$/, "");
    return {
      provider,
      key: process.env.AI_GATEWAY_API_KEY,
      keyName: "AI_GATEWAY_API_KEY",
      model: a.model || process.env.AI_GATEWAY_MODEL || "google/gemini-3-pro-image",
      build(prompt, key) {
        return {
          url: `${base}/chat/completions`,
          init: {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
            body: JSON.stringify({
              model: this.model,
              messages: [{ role: "user", content: prompt }],
              modalities: ["text", "image"],
              stream: false,
            }),
          },
        };
      },
      extract(json) {
        // documented: choices[0].message.images[].image_url.url = "data:image/png;base64,..."
        const msg = json?.choices?.[0]?.message ?? {};
        const urls = [];
        for (const im of msg.images ?? []) urls.push(im?.image_url?.url ?? im?.url);
        // tolerate content-part style responses too
        if (Array.isArray(msg.content)) {
          for (const p of msg.content) if (p?.type === "image_url") urls.push(p.image_url?.url);
        }
        for (const u of urls) {
          const m = typeof u === "string" && u.match(/^data:([^;]+);base64,(.+)$/s);
          if (m) return { mime: m[1], b64: m[2] };
        }
        return null;
      },
      text(json) { return json?.choices?.[0]?.message?.content; },
    };
  }
  if (provider === "gemini") {
    const base = (process.env.GEMINI_URL || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
    return {
      provider,
      key: process.env.GEMINI_API_KEY,
      keyName: "GEMINI_API_KEY",
      model: a.model || process.env.GEMINI_MODEL || "gemini-3-pro-image-preview",
      build(prompt, key) {
        return {
          url: `${base}/models/${encodeURIComponent(this.model)}:generateContent`,
          init: {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: prompt }] }],
              generationConfig: {
                responseModalities: ["TEXT", "IMAGE"],
                imageConfig: { aspectRatio: "1:1" },
              },
            }),
          },
        };
      },
      extract(json) {
        for (const c of json?.candidates ?? []) {
          for (const p of c?.content?.parts ?? []) {
            const d = p.inlineData || p.inline_data;
            if (d?.data) return { mime: d.mimeType || d.mime_type || "image/png", b64: d.data };
          }
        }
        return null;
      },
      text(json) {
        return (json?.candidates?.[0]?.content?.parts ?? []).map((p) => p.text).filter(Boolean).join("\n");
      },
    };
  }
  die(`unknown provider "${provider}" (use gateway | gemini)`);
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help || !a._.length) {
    console.log("usage: node gen_ai_texture.mjs \"<material description>\" --name <id> [--provider gateway|gemini] [--dry-run] ...");
    console.log("see header of this file for all options");
    process.exit(a.help ? 0 : 1);
  }
  if (!a.name || !/^[\w-]+$/.test(a.name)) die("--name <id> required ([A-Za-z0-9_-])");
  const description = a._.join(" ");
  const prompt = buildPrompt(description);
  const cfg = providerConfig(a);
  const outDir = path.resolve(a.out || path.join(HERE, "out"));

  if (a.dryRun) {
    const req = cfg.build(prompt, "<REDACTED>");
    console.log(JSON.stringify({
      provider: cfg.provider, model: cfg.model, url: req.url, method: req.init.method,
      headers: req.init.headers, body: JSON.parse(req.init.body),
      then: a.pbr ? `python3 make_pbr_from_albedo.py <raw> --out ${path.join(outDir, a.name)} --size ${a.size}${a.seamless ? " --seamless" : ""}` : "(no pbr)",
    }, null, 2));
    return;
  }
  if (!cfg.key) die(`${cfg.keyName} is not set`);

  const { url, init } = cfg.build(prompt, cfg.key);
  console.error(`→ ${cfg.provider} ${cfg.model}: generating "${description}" ...`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180_000);
  let res;
  try {
    res = await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    die(`request failed: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
  const raw = await res.text();
  if (!res.ok) die(`HTTP ${res.status}: ${raw.slice(0, 800)}`);
  let json;
  try { json = JSON.parse(raw); } catch { die(`non-JSON response: ${raw.slice(0, 400)}`); }
  const img = cfg.extract(json);
  if (!img) {
    const t = cfg.text(json);
    die(`no image in response.${t ? ` Model said: ${String(t).slice(0, 400)}` : ""}\n${raw.slice(0, 600)}`);
  }

  mkdirSync(outDir, { recursive: true });
  const ext = img.mime.includes("jpeg") ? "jpg" : img.mime.includes("webp") ? "webp" : "png";
  const rawPath = path.join(outDir, `${a.name}_raw.${ext}`);
  writeFileSync(rawPath, Buffer.from(img.b64, "base64"));
  writeFileSync(path.join(outDir, `${a.name}_prompt.txt`), `${cfg.provider} ${cfg.model}\n${prompt}\n`);
  console.error(`✓ saved ${rawPath}`);

  if (!a.pbr) return;
  const py = process.env.PYTHON || "python3";
  const args = [path.join(HERE, "make_pbr_from_albedo.py"), rawPath, "--out", path.join(outDir, a.name),
    "--size", String(a.size), "--normal-strength", String(a.normalStrength),
    "--metal", String(a.metal), "--rough-base", String(a.roughBase)];
  if (a.seamless) args.push("--seamless");
  const r = spawnSync(py, args, { stdio: "inherit" });
  if (r.status !== 0) die("make_pbr_from_albedo.py failed");
}

main();
