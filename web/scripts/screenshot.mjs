// Headless smoke test: loads the preview build, captures the start screen,
// clicks to enter, waits and captures an in-game frame. Logs console errors.
// usage: node scripts/screenshot.mjs [url] [waitSeconds]
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const url = process.argv[2] ?? 'http://localhost:4173/';
const wait = Number(process.argv[3] ?? 12);
const tag = process.argv[4] ?? '';
fs.mkdirSync('screenshots', { recursive: true });

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: [
    '--no-sandbox',
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1280,720',
  ],
  defaultViewport: { width: 1280, height: 720 },
  protocolTimeout: 600000,
});
const page = await browser.newPage();
const errors = [];
page.on('console', (m) => {
  const t = m.type();
  const text = m.text();
  if (t === 'error' || t === 'warning' || t === 'warn') errors.push(`[${t}] ${text}`);
  else console.log(`[${t}] ${text}`);
});
page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));

await page.goto(url, { waitUntil: 'load', timeout: 120000 });
// wait until init reports ready (or an error)
await page.waitForFunction(() => /ready|error/.test(document.querySelector('.start .status')?.textContent ?? ''), { timeout: 300000, polling: 500 });
const status = await page.$eval('.start .status', (e) => e.textContent);
console.log('status:', status);
const hasGPU = await page.evaluate(() => !!navigator.gpu);
console.log('navigator.gpu:', hasGPU);
await page.screenshot({ path: `screenshots/01-start${tag}.png` });

await page.mouse.click(640, 360);
await new Promise((r) => setTimeout(r, wait * 1000));
const info = await page.evaluate(() => {
  const g = window.__game;
  return { backend: g?.backend, source: g?.level?.source, pos: g?.camera?.position?.toArray?.(), fps: document.querySelector('.hud-fps')?.textContent };
});
console.log('game:', JSON.stringify(info));
await page.screenshot({ path: `screenshots/02-ingame${tag}.png` });
console.log('--- console errors/warnings ---');
for (const e of errors) console.log(e);
await browser.close();
