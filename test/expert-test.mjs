// Run the expert for N minutes of sim time; report waves, rides, wipeouts.
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board } from '../src/sim/board.js';
import { Expert } from '../src/sim/expert.js';
import { Ski } from '../src/sim/ski.js';
const mins = +(process.argv[2] || 5), seed = +(process.argv[3] || 3), verbose = process.argv.includes('-v');
const depth = buildDepthGrid(); if (process.env.TIDE) for (let k = 0; k < depth.length; k++) depth[k] += +process.env.TIDE; // still-water level above the DEM datum
const sim = new SWE(depth, new Swell({ seed, ...JSON.parse(process.env.SWELL || '{}') }));
while (sim.t < +(process.env.START || 0)) sim.step(1 / 60);
const b = new Board(sim); const ski = new Ski(sim); const ex = new Expert(b, sim, { ski }); b.ski = ski; if (process.env.MODE) ex.o.mode = process.env.MODE;
const L0 = ex.o.mode === 'tow' ? ex.towSpot : ex.paddleSpot; b.respawn(L0.x, L0.z, 0); Object.assign(ski, { x: L0.x, z: L0.z + 3 }); if (ex.o.mode === 'tow') b.attachTo(ski, 'seat');
let lastPhase = '', lastState = '';
const DT = 1 / +(process.env.HZ || 40), NB = Math.round(DT * 480); // solver step (the page runs 1/40 s, 1/20 s when fast-forwarding)
for (let n = 0; n < mins * 60 / DT; n++) {
  sim.step(DT);
  if (ex.ride && ['drop', 'bottomTurn', 'trim'].includes(ex.phase) && !b.attach) { const d = Math.hypot(ski.x - b.pos.x, ski.z - b.pos.z); ex.ride.skiMin = Math.min(ex.ride.skiMin ?? 1e9, d); }
  if (ex.ride && ex.phase === 'trim' && b.state === 'standing') { const ff = ex.faceFrame(b.pos.x, b.pos.z), r = ex.ride, hv = Math.hypot(b.vel.x, b.vel.z) || 1;
    const A = Math.acos(Math.max(-1, Math.min(1, (b.vel.x * ff.dx + b.vel.z * ff.dz) / hv))) * 57.3;
    r.mT = (r.mT || 0) + DT; r.mF = (r.mF || 0) + ff.frac * DT; r.mHi = (r.mHi || 0) + (ff.frac > 0.65 ? DT : 0); r.mA = (r.mA || 0) + A * DT; r.mPar = (r.mPar || 0) + (A > 75 ? DT : 0); const ok = ff.H > 4 && ff.slope > 0.15; r.okT = (r.okT || 0) + (ok ? DT : 0); r.okHi = (r.okHi || 0) + (ok && ff.frac > 0.65 ? DT : 0); if (r.mT > 2) { r.fMax = Math.max(r.fMax ?? 0, ff.frac); r.fMin = Math.min(r.fMin ?? 1, ff.frac); } }
  ex.update(DT); ski.update(DT);
  for (let k = 0; k < NB; k++) b.step(DT / NB, DT);
  for (const e of ex.events.splice(0)) console.log(`${sim.t.toFixed(1).padStart(6)}  [${e.kind}] ${e.text}`);
  if (b.message) { console.log(`${sim.t.toFixed(1).padStart(6)}  (board) ${b.message}`); b.message = ''; }
  const dbg = process.env.DBG && sim.t > +process.env.DBG.split(',')[0] && sim.t < +process.env.DBG.split(',')[1];
  if (dbg && n % 4 === 0) { const ff = ex.faceFrame(b.pos.x, b.pos.z), inc = ex.incoming(b.pos.x, b.pos.z); const sm = sim.sample(b.pos.x, b.pos.z);
    console.log(`${sim.t.toFixed(2)} ${ex.phase}/${b.state}/${ex.skiMode} ski=(${ski.x.toFixed(0)},${ski.z.toFixed(0)} v${ski.v.toFixed(1)}) pos=(${b.pos.x.toFixed(1)},${b.pos.z.toFixed(1)}) spd=${b.speed().toFixed(1)} hdg=${(ex.heading()*57.3).toFixed(0)} D=${inc?inc.D:'-'} h=${inc?inc.h.toFixed(1):'-'} eta=${sm.eta.toFixed(1)} frac=${ff.frac.toFixed(2)} slope=${ff.slope.toFixed(2)} brk=${sm.brk.toFixed(2)} behind=${ff.behind} fy=${b.forward().y.toFixed(2)} bal=${b.balance.roll.toFixed(2)}/${b.balance.pitch.toFixed(2)} acc=${b.accF.toArray().map(v=>v.toFixed(0))} steer=${b.input.steer.toFixed(2)} tow=${b.input.tow} cdep=${(b.info.centerDep||0).toFixed(2)} ndep=${(b.info.noseDep||0).toFixed(2)} cq=${ex.crestOffset(b.pos.x,b.pos.z).q} dz=${ff.dz.toFixed(2)} dir=${ex.ride?.dir} td=${(ex.towDist||0).toFixed(0)} pk=${ex.peak?ex.peak.x.toFixed(0)+","+ex.peak.z.toFixed(0):"-"} H=${ff.H?ff.H.toFixed(1):"-"}`); }
  const tr = process.env.TR && sim.t > +process.env.TR.split(',')[0] && sim.t < +process.env.TR.split(',')[1];
  if (tr && n % 8 === 0 && ex.ride) { const ff = ex.faceFrame(b.pos.x, b.pos.z), r = ex.ride;
    console.log(`${sim.t.toFixed(1)} ${ex.phase}/${b.state} x=${b.pos.x.toFixed(0)} z=${b.pos.z.toFixed(0)} spd=${b.speed().toFixed(1)} hdg=${(ex.heading()*57.3).toFixed(0)} frac=${ff.frac.toFixed(2)} H=${ff.H.toFixed(1)} sl=${ff.slope.toFixed(2)} beh=${ff.behind} ahd=${ff.ahead} A=${((r.A||0)*57.3).toFixed(0)} ${r.cut||r.carve||''} A0=${(r.A0||0).toFixed(0)} pump=${b.input.pump} pad=${b.input.paddle} dz=${ff.dz.toFixed(2)} bal=${b.balance.roll.toFixed(2)}/${b.balance.pitch.toFixed(2)}`); }
  if (tr && process.env.PROF && n % 40 === 0 && ex.ride) { const ff = ex.faceFrame(b.pos.x, b.pos.z); const row = [];
    for (let q = -60; q <= 60; q += 6) row.push(ex.eta(b.pos.x + ff.dx * q, b.pos.z + ff.dz * q).toFixed(1));
    console.log(`   prof(-60 up-face .. +60 shoreward) ${row.join(' ')}  board y=${b.pos.y.toFixed(1)}`); }
  if (verbose && (ex.phase !== lastPhase || b.state !== lastState || n % Math.round(2 / DT) === 0)) {
    console.log(`${sim.t.toFixed(1).padStart(6)}    ${ex.phase}/${b.state} pos=(${b.pos.x.toFixed(0)},${b.pos.z.toFixed(0)}) spd=${b.speed().toFixed(1)}`);
    lastPhase = ex.phase; lastState = b.state;
  }
}
const r = ex.stats.rides;
for (const x of r) if (x.mT) console.log(`  ride ${x.dur.toFixed(1)}s ${x.how}: trim ${x.mT.toFixed(1)}s, mean frac ${(x.mF / x.mT).toFixed(2)}, near lip ${(100 * x.mHi / x.mT).toFixed(0)}%, healthy ${(x.okT || 0).toFixed(1)}s lip ${(100 * (x.okHi || 0) / Math.max(0.1, x.okT || 0)).toFixed(0)}%, mean angle off fall line ${(x.mA / x.mT).toFixed(0)}°, >75° ${(100 * x.mPar / x.mT).toFixed(0)}%, ski closest ${(x.skiMin ?? 0).toFixed(1)} m, carves ${x.carves || 0}, cutbacks ${x.cuts || 0}, frac swing ${x.fMax != null ? (x.fMax - x.fMin).toFixed(2) : '-'}`);
console.log(`\nwaves gone for ${ex.stats.waves}, rides ${r.length} (${r.map(x => `${x.dur.toFixed(1)}s/${x.how}`).join(', ')}), wipeouts ${ex.stats.wipeouts}, missed ${ex.stats.missed}, max ${ex.stats.maxSpeed.toFixed(1)} m/s`);
