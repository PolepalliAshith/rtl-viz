import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const stubNodeBuiltins = {
  name: 'stub-node-builtins',
  setup(build) {
    build.onResolve({ filter: /^node:/ }, (args) => ({ path: args.path, namespace: 'node-stub' }));
    build.onLoad({ filter: /.*/, namespace: 'node-stub' }, () => ({
      contents: 'export const readFile = () => { throw new Error("node:fs unavailable in browser"); };',
      loader: 'js',
    }));
  },
};

fs.mkdirSync('dist', { recursive: true });

await esbuild.build({
  entryPoints: ['web/pages-entry.js'],
  bundle: true,
  format: 'esm',
  minify: true,
  outfile: 'dist/app.js',
  target: 'es2020',
  platform: 'browser',
  legalComments: 'none',
  plugins: [stubNodeBuiltins],
});

await esbuild.build({
  entryPoints: ['web/synth-worker.js'],
  bundle: true,
  format: 'esm',
  minify: true,
  outfile: 'dist/synth-worker.js',
  target: 'es2020',
  platform: 'browser',
  legalComments: 'none',
  plugins: [stubNodeBuiltins],
});

const yosysGen = path.resolve('node_modules/@yowasp/yosys/gen');
for (const f of fs.readdirSync(yosysGen)) {
  if (f.endsWith('.wasm') || f.endsWith('.tar')) {
    fs.copyFileSync(path.join(yosysGen, f), path.join('dist', f));
  }
}

const ver = Date.now().toString(36);
const htmlPath = 'index.html';
const html = fs.readFileSync(htmlPath, 'utf8').replace(/src="dist\/app\.js(?:\?v=[^"]*)?"/, `src="dist/app.js?v=${ver}"`);
fs.writeFileSync(htmlPath, html);

const appSz = (fs.statSync('dist/app.js').size / 1024).toFixed(0);
const wrkSz = (fs.statSync('dist/synth-worker.js').size / 1024).toFixed(0);
console.log(`Built dist/app.js (${appSz} KiB) + dist/synth-worker.js (${wrkSz} KiB) (v=${ver})`);
