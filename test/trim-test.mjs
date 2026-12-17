// "Trim bot": spawns on a steepening face moving at wave speed and steers to hold mid-face
// while going right. Validates that the board+wave physics admits a sustained ride.
import { DOMAIN, cellX, cellZ } from '../src/sim/config.js';
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board } from '../src/sim/board.js';
const sim = new SWE(buildDepthGrid(), new Swell({ seed: +(process.argv[3] || 3) }));
const b = new Board(sim); const { NX, NZ } = DOMAIN;
const minSteep = +(process.argv[2] || 0.3);
let found = null;
for (let n = 0; n < 60 * 120 && !found; n++) { sim.step(1 / 60);
  for (let j = 1; j < NZ - 1 && !found; j++) for (let i = 1; i < NX - 1; i++) { const k = i + j * NX, x = cellX(i), z = cellZ(j);
    if (x > -50 && x < 60 && z > -20 && z < 110 && sim.steep[k] > minSteep && sim.steep[k] < 0.6 && sim.brk[k] < 0.05 && sim.eta[k] > 1.0) {
      // shoulder: breaking water 8-30 m to the left (toward the peak)
      let ok = false; for (let a = 4; a <= 15 && !ok; a++) for (let bz = -5; bz <= 5; bz++) { const q = k - a + bz * NX; if (q > 0 && sim.brk[q] > 0.5) { ok = true; break; } }
      if (ok) { found = { x, z, t: sim.t }; break; } } } }
console.log('FOUND', JSON.stringify(found));
const s = {}; const face = (x, z) => { let hi = -1e9, lo = 1e9; for (let a = -24; a <= 24; a += 3) { sim.sample(x, z + a, s); hi = Math.max(hi, s.eta); lo = Math.min(lo, s.eta); } sim.sample(x, z, s); return { frac: (s.eta - lo) / Math.max(0.5, hi - lo), h: hi - lo }; };
sim.sample(found.x, found.z, s); const c = Math.sqrt(9.81 * (s.depth + s.eta));
b.respawn(found.x, found.z, Math.PI * 0.85); b.setState('standing'); b.vel.set(Math.sin(Math.PI * 0.85) * c, 0, Math.cos(Math.PI * 0.85) * c);
let rideT = 0, maxSpd = 0, xs = found.x;
for (let n = 0; n < 60 * 20; n++) { sim.step(1 / 60);
  sim.sample(b.pos.x, b.pos.z, s); let dx = -s.gx, dz = -s.gz; const L = Math.hypot(dx, dz) || 1; dx /= L; dz /= L; let ax = -dz, az = dx; if (ax < 0) { ax = -ax; az = -az; }
  const F = face(b.pos.x, b.pos.z); const A = Math.max(15, Math.min(110, 60 + (F.frac - 0.55) * -140)) * Math.PI / 180;
  const hx = dx * Math.cos(A) + ax * Math.sin(A), hz = dz * Math.cos(A) + az * Math.sin(A); const tgt = Math.atan2(hx, hz) * 57.3;
  const f = b.forward(), hdg = Math.atan2(f.x, f.z) * 57.3; const e = ((tgt - hdg + 540) % 360) - 180;
  if (b.state !== 'wiped') { b.input.steer = Math.max(-1, Math.min(1, -e * 0.05)); }
  for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60);
  if (b.state === 'standing') { rideT += 1 / 60; maxSpd = Math.max(maxSpd, b.speed()); }
  if (n % 30 === 0 || b.message) { console.log(`t=${(n / 60).toFixed(1)} ${b.state.padEnd(8)} x=${b.pos.x.toFixed(0)} z=${b.pos.z.toFixed(0)} spd=${b.speed().toFixed(1)} frac=${F.frac.toFixed(2)} face=${F.h.toFixed(1)}m slope=${L.toFixed(2)} A=${(A * 57.3).toFixed(0)} brk=${s.brk.toFixed(2)} ${b.message}`); b.message = ''; }
  if (b.state !== 'standing' && b.state !== 'popping') break;
}
console.log(`RIDE ${rideT.toFixed(1)}s, max ${maxSpd.toFixed(1)} m/s, distance along x ${(b.pos.x - xs).toFixed(0)} m`);
