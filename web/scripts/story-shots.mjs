// Captures key story steps. Page screenshots need the WebGL2 backend (headless
// Chrome can't capture WebGPU canvases); pass --webgpu to use the offscreen
// readback instead (no HTML overlays then).
// usage: node scripts/story-shots.mjs [baseUrl] [--webgpu] [only=name1,name2]
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const base = process.argv[2]?.startsWith('http') ? process.argv[2] : 'http://localhost:4173/';
const webgpu = process.argv.includes('--webgpu');
const only = (process.argv.find((a) => a.startsWith('only=')) ?? '').slice(5).split(',').filter(Boolean);
fs.mkdirSync('screenshots', { recursive: true });

const face = (expr) => `const h=window.__house; const p=${expr}; const c=g.camera.position; g.controller.yaw=Math.atan2(-(p.x-c.x), -(p.z-c.z)); g.controller.pitch=Math.atan2(p.y-c.y, Math.hypot(p.x-c.x,p.z-c.z));`;
const SHOTS = [
  { name: 'story-01-tv', q: 'step=tv', wait: 6 },
  { name: 'story-02-stalker', q: 'step=stalkerSeen', wait: 5, snippet: face("h.point('actor:casual')") },
  { name: 'story-03-peephole', q: 'step=peephole', wait: 5 },
  { name: 'story-04-note', q: 'step=note', wait: 9 },
  { name: 'story-05-package-porch', q: 'step=packageSeen', wait: 5, snippet: face("h.point('Package_Box')") },
  { name: 'story-06-timer', q: 'step=openBox', wait: 30, snippet: face("h.point('Package_Box')") },
];

const errors = [];
for (const s of SHOTS) {
  if (only.length && !only.includes(s.name)) continue;
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome', headless: 'new', protocolTimeout: 600000,
    args: ['--no-sandbox', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--autoplay-policy=no-user-gesture-required'],
    defaultViewport: { width: 1280, height: 720 },
  });
  const page = await browser.newPage();
  page.on('console', (m) => {
    const t = m.type();
    if (t === 'error' || t === 'warn') errors.push(`[${s.name}] [${t}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`[${s.name}] [pageerror] ${e.message}`));
  const url = `${base}?${s.q}${webgpu ? '' : '&webgl'}&timescale=1`;
  await page.goto(url, { timeout: 120000 });
  await page.waitForFunction(() => /ready|error/.test(document.querySelector('.start .status')?.textContent ?? ''), { timeout: 400000, polling: 500 });
  await page.mouse.click(640, 360);
  await new Promise((r) => setTimeout(r, s.wait * 1000));
  if (s.snippet) {
    await page.evaluate((code) => new Function('g', code)(window.__game), s.snippet);
    await new Promise((r) => setTimeout(r, 2500));
  }
  const out = `screenshots/${s.name}${webgpu ? '-webgpu' : ''}.png`;
  if (webgpu) {
    const png = await page.evaluate(async () => { const g = window.__game; g.renderer.setAnimationLoop(null); return g.debugReadback(); });
    fs.writeFileSync(out, Buffer.from(png.split(',')[1], 'base64'));
  } else await page.screenshot({ path: out });
  const info = await page.evaluate((probe) => ({ step: window.__house?.seq?.current?.id, backend: window.__game?.backend, level: window.__game?.level?.source, probe: probe ? new Function('h', 'g', probe)(window.__house, window.__game) : undefined }), process.env.PROBE ?? '');
  console.log(s.name, JSON.stringify(info), '→', out);
  await browser.close();
}
console.log('--- console errors/warnings ---');
for (const e of [...new Set(errors)]) if (!/apple-mobile-web-app-capable/.test(e)) console.log(e);
