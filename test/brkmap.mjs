// Breaking-frequency + max-elevation map over a long run (where does the reef actually make the wave?)
import { DOMAIN, cellX, cellZ } from '../src/sim/config.js';
import { buildDepthGrid, REEF } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { writePNG } from './png.mjs';
const { NX, NZ } = DOMAIN; const T = +(process.argv[2] || 120), out = process.argv[3] || 'test/brkmap.png';
const depth = buildDepthGrid(); const sim = new SWE(depth, new Swell(JSON.parse(process.env.SWELL || '{}')));
const maxE = new Float32Array(NX * NZ), brkN = new Float32Array(NX * NZ), first = [];
const t0 = performance.now();
const DT = 1 / +(process.env.HZ || 60); for (let n = 0; n < T / DT; n++) { sim.step(DT);
  if (n % 3) continue;
  for (let k = 0; k < NX * NZ; k++) { const e = sim.eta[k]; if (e > maxE[k]) maxE[k] = e; if (sim.brk[k] > 0.5 && sim.foam[k] < 0.25 && e > 2) { brkN[k]++; } } }
console.log("ms/step", ((performance.now() - t0) / (T / DT)).toFixed(1));
const rgb = new Uint8Array(NX * NZ * 3);
for (let y = 0; y < NZ; y++) for (let x = 0; x < NX; x++) { const j = NZ - 1 - y, k = x + j * NX; const e = Math.min(1, maxE[k] / 14), b = Math.min(1, brkN[k] / 25);
  let c = [40 + 200 * e, 60 + 60 * e, 120 - 60 * e]; if (b > 0) c = [255, 255 * (1 - b), 255 * (1 - b)];
  const d = depth[k]; if (Math.abs(d / 5 - Math.round(d / 5)) < 0.05) c = c.map((q) => q * 0.55);
  if (Math.hypot(cellX(x) - REEF.peak.x, cellZ(j) - REEF.peak.z) < 8) c = [0, 255, 0];
  rgb.set(c.map(Math.round), (x + y * NX) * 3); }
writePNG(out, NX, NZ, rgb);
const cand = [...brkN.keys()].filter((k) => brkN[k] > 0).sort((a, b) => maxE[b] - maxE[a]);
const seen = []; for (const k of cand) { const x = cellX(k % NX), z = cellZ((k / NX) | 0); if (seen.some((s) => Math.hypot(s.x - x, s.z - z) < 60)) continue; seen.push({ x, z }); console.log('break spot', x.toFixed(0), z.toFixed(0), 'maxEta', maxE[k].toFixed(1), 'depth', depth[k].toFixed(1), 'n', brkN[k]); if (seen.length > 8) break; }
// most seaward fresh breaks
const sea = [...brkN.keys()].filter((k) => brkN[k] > 2).sort((a, b) => ((b / NX) | 0) - ((a / NX) | 0)).slice(0, 5).map((k) => `(${cellX(k % NX).toFixed(0)},${cellZ((k / NX) | 0).toFixed(0)} η${maxE[k].toFixed(1)})`);
console.log('most seaward:', sea.join(' '));
