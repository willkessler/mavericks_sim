import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
const [T, x, z] = [+(process.argv[2] || 41.5), +(process.argv[3] || -98), +(process.argv[4] || 98)];
const sim = new SWE(buildDepthGrid(), new Swell({ seed: 3 }));
while (sim.t < T) sim.step(1 / 60);
for (const dt of [0, 0.5, 1.0, 1.5]) {
  while (sim.t < T + dt) sim.step(1 / 60);
  let line = `t=${sim.t.toFixed(1)} `;
  for (let q = 40; q >= -40; q -= 4) { const s = sim.sample(x, z + q); line += `${s.eta.toFixed(1).padStart(5)}${s.brk > 0.4 ? '*' : ' '}`; }
  console.log(line);
}
console.log('columns: z+40 ... z-40 (offshore -> shore), 4 m apart; * breaking');
const s = sim.sample(x, z); console.log('depth', s.depth.toFixed(1));
