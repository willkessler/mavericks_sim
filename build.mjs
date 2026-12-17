// Builds dist/index.html: one self-contained file (Three.js + worker inlined).
import * as esbuild from 'esbuild';
import fs from 'fs';
const minify = !process.argv.includes('--dev');
const worker = await esbuild.build({ entryPoints: ['src/sim/worker.js'], bundle: true, format: 'iife', minify, write: false, target: 'es2020' });
const workerSrc = worker.outputFiles[0].text;
const main = await esbuild.build({
  entryPoints: ['src/main.js'], bundle: true, format: 'iife', minify, write: false, target: 'es2020',
  define: { WORKER_SRC: JSON.stringify(workerSrc) },
});
const html = fs.readFileSync('src/index.html', 'utf8').replace('/*__BUNDLE__*/', () => main.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/index.html', html);
console.log(`dist/index.html ${(html.length / 1024).toFixed(0)} KB (worker ${(workerSrc.length / 1024).toFixed(0)} KB)`);
