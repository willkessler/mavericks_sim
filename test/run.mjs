// Smoke tests: `npm test`. Headless (node only) checks of solver + board physics.
import assert from 'assert';
import { DOMAIN, cellX, cellZ } from '../src/sim/config.js';
import { buildDepthGrid, REEF } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board, BOARD } from '../src/sim/board.js';
import { NODE, LO, HI, NV } from '../src/sim/skeleton.js';
const { NX, NZ } = DOMAIN;
const ok = (m) => console.log('  ✓', m);
const _log = (b) => { if (b.message) { console.log('    (board)', b.message); b.message = ''; } };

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
  for (let n = 0; n < 180; n++) { s2.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); _log(b); }
  assert(Math.abs(b.pos.y) < 0.2 && b.up().y > 0.98, 'does not float level');
  ok(`floats level on flat water (y=${b.pos.y.toFixed(2)})`);
  b.setState('standing'); b.vel.set(0, 0, -10);
  for (let n = 0; n < 120; n++) { s2.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); _log(b); }
  const v = b.speed(); assert(v > 5 && v < 9.5, `glide decel off: ${v}`);
  ok(`planing glide 10 → ${v.toFixed(1)} m/s after 2 s`);
  // back up to speed before the turn (dropping him onto a decelerating board costs some)
  b.vel.setLength(10);
  b.input.steer = 1; const h0 = b.heading();
  for (let n = 0; n < 60; n++) { s2.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); _log(b); }
  let dh = b.heading() - h0; dh = Math.atan2(Math.sin(dh), Math.cos(dh));
  assert(dh < -0.4, `right turn expected, got ${dh}`);
  ok(`steer right turns right (${(dh * 57.3).toFixed(0)}° in 1 s)`);
}
{
  const s3 = new SWE(buildDepthGrid(), new Swell());
  const b = new Board(s3); b.respawn(-60, 110, Math.PI); b.input.tow = true;
  for (let n = 0; n < 240; n++) { s3.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); _log(b); }
  assert(b.state === 'standing' && b.speed() > 10, 'tow failed');
  ok(`tow-in reaches ${b.speed().toFixed(1)} m/s standing`);
}
console.log('rider');
{
  const s4 = new SWE(buildDepthGrid(), new Swell({ setAmp: 0.0001 }));
  const b = new Board(s4); b.respawn(0, 100, Math.PI);
  for (let n = 0; n < 60; n++) { s4.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); }
  // pop-up from his chest to his feet while gliding
  b.vel.set(0, 0, -6); b.input.popup = true;
  let stoodAt = null;
  for (let n = 0; n < 90; n++) { s4.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); _log(b); if (!stoodAt && b.state === 'standing') stoodAt = n / 60; }
  assert(stoodAt && b.state === 'standing' && b.body.mode === 'stand', `pop-up failed (${b.state}/${b.body.mode})`);
  ok(`pops up: lying down to standing in ${stoodAt.toFixed(2)} s`);
  // the skeleton: every joint inside its range; knees bend forward over the toes (hinges)
  const sk = b.body.sk, th = sk.th;
  for (let j = 6; j < NV; j++) assert(th[j] >= LO[j] - 1e-9 && th[j] <= HI[j] + 1e-9, `joint ${j} out of range`);
  const P = (i) => [sk.P[i * 3], sk.P[i * 3 + 1], sk.P[i * 3 + 2]];
  for (const [hip, knee, ankle] of [[NODE.hipL, NODE.kneeL, NODE.ankleL], [NODE.hipR, NODE.kneeR, NODE.ankleR]]) {
    const H = P(hip), K = P(knee), A = P(ankle);
    assert(K[2] > (H[2] + A[2]) / 2, 'a knee bends backward');
  }
  const com = b.body.com(), e = b.body.ikErr;
  assert(e.com < 0.03 && e.feet < 0.03, `stance pose off (${e.com}, ${e.feet})`);
  ok(`stance: joints in range, knees over the toes, COM ${(com.y - 0.06).toFixed(2)} m over the deck`);
}
{
  // a fall: rider and board on the leash; it stays slack, stretches, never runs away; he gets back on
  const s5 = new SWE(buildDepthGrid(), new Swell({ setAmp: 0.0001 }));
  const b = new Board(s5); b.respawn(0, 100, Math.PI);
  for (let n = 0; n < 30; n++) { s5.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60); }
  b.setState('standing'); b.vel.set(0, 0, -12); b._wipeout('Test fall'); b.message = '';
  let maxL = 0, back = null;
  for (let n = 0; n < 60 * 20 && !back; n++) {
    s5.step(1 / 60); for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60);
    if (b.wipe) { const { ankle, plug } = b.leashEnds(); maxL = Math.max(maxL, ankle.distanceTo(plug)); assert(Number.isFinite(b.pos.x + b.wipe.rider.y), 'NaN in the wipeout'); }
    else back = n / 60;
  }
  assert(maxL < BOARD.leash * 1.9, `leash ran out to ${maxL.toFixed(2)} m`);
  assert(back && b.state === 'prone', 'never got back on the board');
  ok(`wipeout on the leash: stretched to ${maxL.toFixed(2)} m (rest ${BOARD.leash} m), back on the board after ${back.toFixed(1)} s`);
}
console.log('all good');
