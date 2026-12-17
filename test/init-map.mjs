import { DOMAIN, cellX, cellZ } from '../src/sim/config.js';
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
const { NX, NZ } = DOMAIN; const sim = new SWE(buildDepthGrid(), new Swell(JSON.parse(process.env.SWELL || '{}')));
const cnt = new Float32Array(NX * NZ); const ev = [];
for (let n = 0; n < 60 * +(process.env.T || 240); n++) { sim.step(1 / 60); if (n % 3) continue;
  for (let j = 30; j < NZ - 30; j++) for (let i = 20; i < NX - 20; i++) { const k = i + j * NX;
    if (sim.brk[k] > 0.5 && sim.foam[k] < 0.25 && sim.foam[k + 5 * NX] < 0.12 && sim.foam[k + 5] < 0.3 && sim.foam[k - 5] < 0.3) { cnt[k]++; if (ev.length === 0 || sim.t - ev[ev.length - 1].t > 6) ev.push({ t: sim.t, x: cellX(i), z: cellZ(j), e: sim.eta[k] }); } } }
let out = ''; for (let J = NZ - 10; J >= 0; J -= 10) { let row = ''; for (let I = 0; I < NX; I += 10) { let s = 0; for (let j = J; j < J + 10; j++) for (let i = I; i < I + 10; i++) s += cnt[i + j * NX]; row += s > 60 ? '#' : s > 20 ? '+' : s > 4 ? '.' : ' '; } out += `${cellZ(J).toFixed(0).padStart(5)} ${row}\n`; }
console.log('x from -240 (left) to +240, 20 m per char\n' + out);
console.log(ev.map((e) => `t=${e.t.toFixed(0)} (${e.x.toFixed(0)},${e.z.toFixed(0)}) eta=${e.e.toFixed(1)}`).join('\n'));
