import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board } from '../src/sim/board.js';
const [T0, x0, z0] = [37, +(process.argv[2] || -70), +(process.argv[3] || 60)];
const sim = new SWE(buildDepthGrid(), new Swell({ seed: 3 }));
while (sim.t < T0) sim.step(1 / 60);
const b = new Board(sim); b.respawn(x0, z0, (180 - 18) * Math.PI / 180);
const s = {};
for (let n = 0; n < 60 * 9; n++) {
  sim.step(1 / 60); b.input.paddle = 1;
  for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60);
  if (n % 9 === 0) { sim.sample(b.pos.x, b.pos.z, s); const sl = Math.hypot(s.gx, s.gz);
    console.log(`t=${(n / 60).toFixed(2)} pos=(${b.pos.x.toFixed(1)},${b.pos.z.toFixed(1)}) hs=${Math.hypot(b.vel.x, b.vel.z).toFixed(2)} vy=${b.vel.y.toFixed(2)} eta=${s.eta.toFixed(2)} slope=${sl.toFixed(2)} gz=${s.gz.toFixed(2)} u=(${s.u.toFixed(2)},${s.v.toFixed(2)}) brk=${s.brk.toFixed(2)} fy=${b.forward().y.toFixed(2)} wet=${b.info.wet} cdep=${(b.info.centerDep||0).toFixed(2)} ${b.state}`); }
}
