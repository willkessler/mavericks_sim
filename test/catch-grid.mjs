// Where can a paddler catch the set wave? Clone solver state at T0, drop a paddler at each grid
// point heading for shore (angled right), paddle flat out, pop when moving with the wave, then
// hold a simple line. Reports outcome per spot.
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board } from '../src/sim/board.js';
const T0 = +(process.argv[2] || 37), seed = +(process.argv[3] || 3);
const SO = JSON.parse(process.env.SWE || '{}'), SW = Object.assign({ seed }, JSON.parse(process.env.SWELL || '{}'));
const base = new SWE(buildDepthGrid(), new Swell(SW), SO);
while (base.t < T0) base.step(1 / 60);
const KEYS = ['h', 'eta', 'etaPrev', 'u', 'v', 'foam', 'brk', 'steep', 'uc', 'vc'];
const snap = Object.fromEntries(KEYS.map((k) => [k, base[k].slice()])); const tSnap = base.t;
const sim = new SWE(buildDepthGrid(), new Swell(SW), SO);
const restore = () => { for (const k of KEYS) sim[k].set(snap[k]); sim.t = tSnap; };
const xs = (process.env.XS || '-160,-130,-100,-70,-40,-10,20').split(',').map(Number);
const zs = (process.env.ZS || '140,120,100,80,60,40').split(',').map(Number);
const HD = (180 - +(process.env.ANG || 18)) * Math.PI / 180;
console.log('rows z, cols x =', xs.join(' '));
for (const z0 of zs) {
  let row = '';
  for (const x0 of xs) {
    restore(); const b = new Board(sim); b.respawn(x0, z0, HD);
    let res = '.', popped = false, rideT = 0, vmax = 0;
    for (let n = 0; n < 60 * 12; n++) {
      sim.step(1 / 60);
      const hs = Math.hypot(b.vel.x, b.vel.z), f = b.forward();
      if (b.state === 'prone') { b.input.paddle = 1; if (!popped && hs > 4.2 && f.y < -0.05) { b.input.popup = true; popped = true; } }
      else { b.input.paddle = 0; b.input.steer = 0.15; }
      for (let k = 0; k < 8; k++) b.step(1 / 480, 1 / 60);
      if (b.state === 'standing') { rideT += 1 / 60; vmax = Math.max(vmax, hs); }
      if (b.state === 'wiped') { res = popped ? 'W' : 'x'; break; }
    }
    if (res === '.' && rideT > 0) res = rideT > 4 ? (vmax > 9 ? '#' : '+') : '-';
    row += ` ${res}${rideT.toFixed(0).padStart(2)}`;
  }
  console.log(String(z0).padStart(4), row);
}
console.log('legend: # ride>4s & >9 m/s, + ride>4s, - short ride, W wiped after pop, x washed while paddling, . missed');
