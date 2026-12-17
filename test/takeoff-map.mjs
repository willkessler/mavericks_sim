import { DOMAIN, cellX, cellZ } from '../src/sim/config.js';
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
const { NX, NZ } = DOMAIN; const sim = new SWE(buildDepthGrid(), new Swell());
const cnt = new Float32Array(NX * NZ);
for (let n = 0; n < 60 * 200; n++) { sim.step(1 / 60); if (n % 6) continue;
  for (let k = 0; k < NX * NZ; k++) if (sim.steep[k] > 0.32 && sim.brk[k] < 0.25 && sim.eta[k] > 2.0) cnt[k]++; }
// print top cells clustered
const idx = [...cnt.keys()].sort((a, b) => cnt[b] - cnt[a]).slice(0, 25);
for (const k of idx) console.log(cellX(k % NX), cellZ((k / NX) | 0), cnt[k]);
// coarse ascii map 20m cells
let out = ''; for (let J = NZ - 10; J >= 0; J -= 10) { let row = ''; for (let I = 0; I < NX; I += 10) { let s = 0; for (let j = J; j < J + 10; j++) for (let i = I; i < I + 10; i++) s += cnt[i + j * NX]; row += s > 400 ? '#' : s > 150 ? '+' : s > 40 ? '.' : ' '; } out += `${cellZ(J).toFixed(0).padStart(5)} ${row}\n`; }
console.log(out);
