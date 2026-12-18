import { defineConfig, type Plugin } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Only ship optimized assets: drop raw *.glb (keep *.opt.glb, *.json, textures…)
 * from public/assets in the build output. Raw GLBs stay in public/ for local dev.
 */
function excludeRawGlb(): Plugin {
  let outDir = 'dist';
  return {
    name: 'exclude-raw-glb',
    apply: 'build',
    configResolved(c) {
      outDir = path.resolve(c.root, c.build.outDir);
    },
    closeBundle() {
      const dir = path.join(outDir, 'assets');
      if (!fs.existsSync(dir)) return;
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.glb') && !f.endsWith('.opt.glb')) {
          fs.rmSync(path.join(dir, f));
          console.log(`[exclude-raw-glb] removed assets/${f}`);
        }
      }
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [excludeRawGlb()],
  build: {
    target: 'es2022',
    outDir: 'dist',
    chunkSizeWarningLimit: 2000,
  },
  server: { host: true },
});
