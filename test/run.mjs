// Smoke tests: `npm test`. Headless (node only) checks of solver + board physics.
import assert from 'assert';
import { DOMAIN, cellX, cellZ } from '../src/sim/config.js';
import { buildDepthGrid, REEF } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board } from '../src/sim/board.js';
const { NX, NZ } = DOMAIN;
const ok = (m) => console.log('  ✓', m);

console.log('solver');
const sim = new SWE(buildDepthGrid(), new Swell());
let firstBreak = null, maxEta = 0, nearPeak = 0;
const t0 = performance.now();
const TS = 140, HZ = 40; // production step (main.js SIM_DT)
for (let n = 0; n < HZ * TS; n++) {
  sim.step(1 / HZ);
  for (let k = 0; k < NX * NZ; k++) {
    assert(Number.isFinite(sim.eta[k]), `NaN at step ${n}`);
    if (!firstBreak && sim.brk[k] > 0.5) firstBreak = { x: cellX(k % NX), z: cellZ((k / NX) | 0), t: sim.t };
    if (sim.brk[k] > 0.5 && Math.hypot(cellX(k % NX) - REEF.peak.x, cellZ((k / NX) | 0) - REEF.peak.z) < 90) nearPeak++;
    if (sim.eta[k] > maxEta) maxEta = sim.eta[k];
  }
}
const ms = (performance.now() - t0) / (HZ * TS);
ok(`${TS} s stable, ${ms.toFixed(1)} ms/step, max η ${maxEta.toFixed(1)} m`);
assert(firstBreak, 'no breaking'); 
const dPeak = Math.hypot(firstBreak.x - REEF.peak.x, firstBreak.z - REEF.peak.z);
assert(nearPeak > 20, `no breaking at the reef peak (${nearPeak})`);
ok(`reef (${REEF.source}) breaks at the peak; ${nearPeak} breaking cell-samples within 90 m; first break (${firstBreak.x.toFixed(0)}, ${firstBreak.z.toFixed(0)}) ${dPeak.toFixed(0)} m from it, t=${firstBreak.t.toFixed(1)} s`);
assert(maxEta > 3 && maxEta < 22, 'unreasonable max η'); // bores saturate at ~0.75 x depth

console.log('board');
{
  const s2 = new SWE(buildDepthGrid(), new Swell({ setAmp: 0.0001 }));
  const b = new Board(s2); b.respawn(0, 100, Math.PI);
  for (let n = 0; n < 180; n++) { s2.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); }
  assert(Math.abs(b.pos.y) < 0.2 && b.up().y > 0.98, 'does not float level');
  ok(`floats level on flat water (y=${b.pos.y.toFixed(2)})`);
  b.setState('standing'); b.vel.set(0, 0, -10);
  for (let n = 0; n < 120; n++) { s2.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); }
  const v = b.speed(); assert(v > 5 && v < 9.5, `glide decel off: ${v}`);
  ok(`planing glide 10 → ${v.toFixed(1)} m/s after 2 s`);
  b.input.steer = 1; const h0 = b.heading();
  for (let n = 0; n < 60; n++) { s2.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); }
  let dh = b.heading() - h0; dh = Math.atan2(Math.sin(dh), Math.cos(dh));
  assert(dh < -0.4, `right turn expected, got ${dh}`);
  ok(`steer right turns right (${(dh * 57.3).toFixed(0)}° in 1 s)`);
}
{
  const s3 = new SWE(buildDepthGrid(), new Swell());
  const b = new Board(s3); b.respawn(-60, 110, Math.PI); b.input.tow = true;
  for (let n = 0; n < 240; n++) { s3.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); }
  assert(b.state === 'standing' && b.speed() > 10, 'tow failed');
  ok(`tow-in reaches ${b.speed().toFixed(1)} m/s standing`);
}
console.log('all good');
