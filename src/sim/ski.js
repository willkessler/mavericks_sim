// Tow / rescue jet ski as a vehicle: it has to get places. Thrust and braking limits, a turn
// rate that depends on speed (no pivoting in place), drift with the water, and whitewater that
// shoves it shoreward and kills its speed. The tow surfer is pulled by a rope from its stern;
// on pickups he rides the rescue sled, then climbs up behind the driver.
import { clamp } from './config.js';

const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

export const SKI = {
  maxV: 22,          // m/s (~50 mph) flat out
  accel: 4.2,        // m/s² thrust-limited
  brake: 5.5,        // m/s² (reverse thrust + drag)
  sledBack: 2.55,    // m behind the ski origin: sled centre
  seatBack: 0.95,    // passenger seat
  hitchBack: 1.6,    // tow rope attachment
  rope: 13,          // tow rope length (m)
};

export class Ski {
  constructor(sim, x = 0, z = 0, h = 0) {
    this.sim = sim; this.s = {};
    this.x = x; this.z = z; this.y = 0; this.h = h; this.v = 0; this.yawRate = 0;
    this.vx = 0; this.vz = 0; this.gx = 0; this.gz = 0; this.bank = 0; this.pitch = 0;
    this.cmd = { h, v: 0 };
    this.hit = 0; // whitewater impact (seconds of being in the soup)
  }

  fwd() { return { x: Math.sin(this.h), z: Math.cos(this.h) }; }
  point(back) { const f = this.fwd(); return { x: this.x - f.x * back, z: this.z - f.z * back }; }

  update(dt) {
    const s = this.sim.sample(this.x, this.z, this.s), c = this.cmd;
    // speed: thrust-limited up, brake-limited down
    const dv = c.v - this.v;
    this.v += clamp(dv, -SKI.brake * dt, SKI.accel * dt);
    // steering: a PWC needs thrust and speed to turn — slow turns at idle, tight at planing speed
    const maxYaw = clamp(0.3 + this.v / 11, 0.3, 1.1);
    const want = clamp(wrap(c.h - this.h) * 2.4, -maxYaw, maxYaw);
    this.yawRate += (want - this.yawRate) * Math.min(1, dt * 5);
    this.h = wrap(this.h + this.yawRate * dt);
    // whitewater: the bore shoves it toward shore and bogs it down
    const soup = s.foam > 0.55 && s.brk > 0.25 ? 1 : s.brk > 0.6 ? 0.7 : 0;
    this.hit = soup ? this.hit + dt : Math.max(0, this.hit - dt);
    if (soup) this.v *= Math.max(0, 1 - dt * 1.8 * soup);
    const f = this.fwd();
    // slip: a planing hull carves, a slow one drifts with the water
    const carry = clamp(1 - this.v / 8, 0.15, 1);
    const pushX = soup ? (s.su ?? s.u) * 0.6 : 0, pushZ = soup ? (s.sv ?? s.v) * 0.6 : 0;
    this.vx = f.x * this.v + (s.u * carry + pushX);
    this.vz = f.z * this.v + (s.v * carry + pushZ);
    this.x += this.vx * dt; this.z += this.vz * dt;
    this.y = s.eta; this.gx = s.gx; this.gz = s.gz;
    this.bank += (clamp(-this.yawRate * this.v * 0.05, -0.45, 0.45) - this.bank) * Math.min(1, dt * 4);
    this.pitch += (clamp(0.03 + 0.012 * this.v - Math.max(0, dv) * 0.01, 0, 0.12) - this.pitch) * Math.min(1, dt * 3);
  }

  // drive toward a point, arriving at arriveV; slows for sharp turns
  goTo(tx, tz, arriveV = 0, maxV = SKI.maxV) {
    const dx = tx - this.x, dz = tz - this.z, dist = Math.hypot(dx, dz);
    const hd = Math.atan2(dx, dz), err = Math.abs(wrap(hd - this.h));
    let v = Math.min(maxV, arriveV + Math.sqrt(2 * SKI.brake * 0.8 * Math.max(0, dist - 2)));
    v *= clamp(Math.cos(err) * 0.85 + 0.25, 0.3, 1);
    this.cmd.h = dist > 1.5 ? hd : this.cmd.h; this.cmd.v = dist > 1.5 ? v : arriveV;
    return dist;
  }

  // pure pursuit along a polyline; pops points as they're passed. returns remaining distance
  follow(path, maxV = SKI.maxV, arriveV = 0) {
    while (path.length > 1 && Math.hypot(path[0].x - this.x, path[0].z - this.z) < Math.max(14, this.v * 1.2)) path.shift();
    const look = Math.max(12, this.v * 1.4);
    let tgt = path[0];
    if (path.length > 1) {
      // aim at a point `look` along the leg toward the next waypoint (rounds the corners)
      const a = path[0], b = path[1], d0 = Math.hypot(a.x - this.x, a.z - this.z);
      if (d0 < look) { const L = Math.hypot(b.x - a.x, b.z - a.z) || 1, t = Math.min(1, (look - d0) / L); tgt = { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t }; }
    }
    let rem = 0; for (let i = 0; i < path.length; i++) rem += Math.hypot(path[i].x - (i ? path[i - 1].x : this.x), path[i].z - (i ? path[i - 1].z : this.z));
    this.goTo(tgt.x, tgt.z, path.length > 1 ? Math.min(maxV, 12) : arriveV, maxV);
    if (path.length > 1) this.cmd.v = Math.max(this.cmd.v, Math.min(maxV, Math.sqrt(2 * SKI.brake * 0.8 * rem) + arriveV));
    return rem;
  }

  // idle on station: hold position into the swell with little blips of throttle
  hold(tx, tz, faceH) {
    // a driver on station sits pointed into the swell and lets it drift a little: no pirouettes
    const d = Math.hypot(tx - this.x, tz - this.z);
    if (d > 25) return this.goTo(tx, tz, 2, 10);
    if (d > 10 && !this._reposition) this._reposition = true;
    if (d < 5) this._reposition = false;
    if (this._reposition) { this.cmd.h = Math.atan2(tx - this.x, tz - this.z); this.cmd.v = Math.min(2.5, d * 0.25); }
    else { this.cmd.h = faceH; this.cmd.v = 0.5; }
    return d;
  }
}
