// Headless Chrome can't screenshot WebGPU canvases, so this asks the game to
// render one frame (with post chain) offscreen and saves the readback as PNG.
// usage: node scripts/webgpu-readback.mjs [url] [out.png]
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const url = process.argv[2] ?? 'http://localhost:4173/';
const out = process.argv[3] ?? 'screenshots/03-ingame-webgpu.png';
const snippet = process.argv[4] ?? ''; // optional JS run with `g` = game before capture (tuning)
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', protocolTimeout: 600000,
  args: ['--no-sandbox', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--enable-unsafe-webgpu', '--enable-features=Vulkan'],
  defaultViewport: { width: 1280, height: 720 } });
const page = await browser.newPage();
page.on('console', (m) => { if (['error', 'warn'].includes(m.type())) console.log(m.type(), m.text()); });
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(url);
await page.waitForFunction(() => /ready|error/.test(document.querySelector('.start .status')?.textContent ?? ''), { timeout: 300000, polling: 500 });
await page.mouse.click(640, 360);
await new Promise((r) => setTimeout(r, 8000));
const res = await page.evaluate(async (snippet) => {
  const g = window.__game;
  if (snippet) { new Function('g', snippet)(g); await new Promise((r) => setTimeout(r, 1500)); }
  g.renderer.setAnimationLoop(null);
  return { backend: g.backend, png: await g.debugReadback() };
}, snippet);
fs.writeFileSync(out, Buffer.from(res.png.split(',')[1], 'base64'));
console.log('backend', res.backend, '→', out);
await browser.close();
