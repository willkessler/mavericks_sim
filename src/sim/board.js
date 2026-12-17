// Surfboard + rider as one rigid body with point-sampled hydrodynamics.
//
// Board local frame: +x nose, +y deck normal, +z right rail.
// Each sample point on the bottom gets: buoyancy, planing lift (∝ |Vt|·sinα, flat-plate
// style), skin friction, rail side-force, plus fins at the tail. The rider is not yet
// a physical body: they're a mass + an active balance controller (roll/pitch PD toward
// a lean target relative to the local water surface) + a yaw "pivot" torque. That's the
// seam where an articulated / RL-controlled body plugs in later.
import * as THREE from 'three';
import { G, RHO, DOMAIN, clamp, smoothstep } from './config.js';
import { SKI } from './ski.js';

const V3 = THREE.Vector3;
const UP = new V3(0, 1, 0);

export const BOARD = {
  length: 3.2, maxHalfWidth: 0.28,
  massBoard: 9, massRider: 80,
  finArea: 0.035, finCoef: 5.0, finX: -1.42,
  liftCoef: 3.2, normDrag: 1.0, skinCf: 0.004, railCoef: 0.6,
  buoyDepth: 0.14,
  carve: 400,
};

function halfWidth(x) {
  const L = BOARD.length / 2;
  const t = (x - 0.15) / (x > 0.15 ? L - 0.15 : L + 0.15);
  return BOARD.maxHalfWidth * Math.pow(Math.max(0, 1 - t * t), x > 0.15 ? 0.7 : 0.45);
}
function rocker(x) {
  const L = BOARD.length / 2;
  return x > 0 ? 0.26 * Math.pow(x / L, 2.4) : 0.07 * Math.pow(-x / L, 2);
}
export { halfWidth, rocker };

export class Board {
  constructor(sim) {
    this.sim = sim;
    this.m = BOARD.massBoard + BOARD.massRider;
    this.pos = new V3(); this.vel = new V3(); this.q = new THREE.Quaternion(); this.w = new V3();
    this.points = [];
    const xs = [-1.45, -1.05, -0.6, -0.15, 0.3, 0.75, 1.15, 1.45];
    for (let a = 0; a < xs.length; a++) {
      const x = xs[a], hw = halfWidth(x);
      const dxSeg = a === 0 ? (xs[1] - xs[0]) : a === xs.length - 1 ? (xs[a] - xs[a - 1]) : (xs[a + 1] - xs[a - 1]) / 2;
      for (const zf of [-0.75, 0, 0.75]) {
        this.points.push({ local: new V3(x, rocker(x) - 0.03, zf * hw), area: (2 * hw * dxSeg) / 3, rail: zf !== 0, nose: x > 1.1 });
      }
    }
    this.input = { paddle: 0, back: 0, steer: 0, popup: false, duck: false, tow: false };
    this.lean = 0;
    this.info = {}; this._s = {}; this._tmp = {};
    this.respawn();
  }

  respawn(x = -40, z = 55, heading = Math.PI) {
    // heading: yaw angle of the nose; PI => nose toward -z (shore)
    const s = this.sim.sample(x, z);
    this.pos.set(x, s.eta + 0.05, z);
    this.vel.set(s.u, 0, s.v);
    this.q.setFromAxisAngle(UP, heading - Math.PI / 2); // nose -> (sin h, 0, cos h)
    this.w.set(0, 0, 0);
    this.state = 'prone'; this.stateT = 0; this.airT = 0;
    this.wipe = null; this.duckT = 0; this.message = ''; this.carried = false; this.attach = null;
    this.riderH = 0.18; this.trim = 0; this.lean = 0; this._wasAir = 0;
    this.accF = new V3(0, G, 0); this.riderUp = new V3(0, 1, 0); this.balance = { roll: 0, pitch: 0 };
  }

  forward(out = new V3()) { return out.set(1, 0, 0).applyQuaternion(this.q); }
  up(out = new V3()) { return out.set(0, 1, 0).applyQuaternion(this.q); }
  right(out = new V3()) { return out.set(0, 0, 1).applyQuaternion(this.q); }
  speed() { return this.vel.length(); }

  setState(s, msg = '') { this.state = s; this.stateT = 0; if (msg) this.message = msg; }

  // dt: physics step; simDt: wave solver step (for dη/dt)
  step(dt, simDt) {
    this.stateT += dt;
    if (this.attach) return this.followSki();
    if (this.state === 'wiped') return this._stepWiped(dt);
    const inp = this.input, sim = this.sim, s = this._s;
    const standing = this.state === 'standing' || this.state === 'popping';
    // smooth lean input
    this.lean += (inp.steer - this.lean) * Math.min(1, dt * 7);
    this.trim += ((inp.paddle - inp.back) - this.trim) * Math.min(1, dt * 5);
    // rider height (pop-up animation)
    const targetH = standing ? (this.state === 'popping' ? 0.18 + 0.72 * smoothstep(0, 0.45, this.stateT) : 0.9) : 0.18;
    this.riderH = targetH;
    if (this.state === 'popping' && this.stateT > 0.45) this.setState('standing');

    // mass properties; COM offset (local) from rider position
    const mR = BOARD.massRider, m = this.m;
    // The rider balances actively, so their weight acts through the feet: COM stays low
    // for the rigid-body dynamics, and balance is judged separately (see below).
    const riderX = standing ? -0.32 + 0.22 * this.trim : 0.1;
    const com = new V3(riderX * mR / m, 0.1, 0);
    this.comLocal = com;
    const I = standing ? new V3(20, 60, 65) : new V3(8, 55, 55);

    const fwd = this.forward(), nb = this.up(), rz = this.right();
    const F = new V3(0, -m * G, 0), T = new V3();
    const r = new V3(), P = new V3(), Vp = new V3(), Vw = new V3(), Vr = new V3(), Vt = new V3(), tmp = new V3();
    let wetCount = 0, noseDep = -1, centerDep = 0, maxBrk = 0, maxFoam = 0, nAvg = new V3(), wwMax = 0, wwRel = 0;
    const hydro = (local, area, rail, nose) => {
      r.copy(local).sub(com).applyQuaternion(this.q);
      P.copy(this.pos).add(r);
      Vp.copy(this.w).cross(r).add(this.vel);
      sim.sample(P.x, P.z, s);
      const dep = s.eta - P.y;
      if (nose) noseDep = Math.max(noseDep, dep);
      if (s.brk > maxBrk) maxBrk = s.brk;
      if (s.foam > maxFoam) maxFoam = s.foam;
      if (dep < -0.05) return dep;
      const wet = smoothstep(-0.02, 0.06, dep);
      wetCount += wet;
      const wv = clamp((s.eta - s.deta) / simDt + s.u * s.gx + s.v * s.gz, -3, 4);
      Vw.set(s.su, wv, s.sv);
      nAvg.x += -s.gx; nAvg.y += 1; nAvg.z += -s.gz;
      Vr.copy(Vp).sub(Vw);
      const vn = Vr.dot(nb);
      Vt.copy(Vr).addScaledVector(nb, -vn);
      const vt = Vt.length();
      const f = new V3();
      // buoyancy (vertical)
      f.y += RHO * G * area * Math.min(Math.max(dep, 0), BOARD.buoyDepth);
      // planing / impact pressure on the bottom
      if (vn < 0) f.addScaledVector(nb, 0.5 * RHO * area * wet * (BOARD.liftCoef * vt * -vn + BOARD.normDrag * vn * vn));
      // skin friction
      f.addScaledVector(Vt, -0.5 * RHO * area * wet * BOARD.skinCf * vt);
      // rail side force against sideslip
      const vl = Vt.dot(rz);
      f.addScaledVector(rz, -0.5 * RHO * area * wet * BOARD.railCoef * (rail ? 1 : 0.35) * vt * vl);
      // deeply submerged: bluff-body drag
      const deep = smoothstep(0.25, 0.9, dep);
      if (deep > 0) f.addScaledVector(Vr, -0.5 * RHO * area * 1.2 * deep * Vr.length());
      // whitewater push (aerated bore shoves anything near the surface)
      // Only aerated water (foam that has built up) carries a real roller; a freshly
      // steepening face is still rideable.
      const ww = s.brk * smoothstep(0.35, 0.9, s.foam);
      if (ww > wwMax) { wwMax = ww; wwRel = Math.hypot(Vw.x - Vp.x, Vw.z - Vp.z); }
      if (ww > 0.02 && dep < 1.0) {
        const push = 0.5 * RHO * area * 0.6 * ww * (1 - smoothstep(0.3, 1.0, dep));
        tmp.set(Vw.x * 1.3 - Vp.x, 0, Vw.z * 1.3 - Vp.z);
        f.addScaledVector(tmp, push * tmp.length());
      }
      const fl = f.length(); if (fl > 6000) f.multiplyScalar(6000 / fl);
      F.add(f); T.add(tmp.copy(r).cross(f));
      return dep;
    };
    let depSum = 0;
    for (const p of this.points) { const d = hydro(p.local, p.area, p.rail, p.nose); if (!p.rail && Math.abs(p.local.x + 0.15) < 0.01) centerDep = d; depSum += d; }
    // fins
    {
      r.set(BOARD.finX, rocker(BOARD.finX) - 0.15, 0).sub(com).applyQuaternion(this.q);
      P.copy(this.pos).add(r); Vp.copy(this.w).cross(r).add(this.vel);
      sim.sample(P.x, P.z, s);
      if (s.eta - P.y > 0) {
        Vr.set(Vp.x - s.su, Vp.y, Vp.z - s.sv);
        const vn = Vr.dot(nb); Vt.copy(Vr).addScaledVector(nb, -vn);
        const vl = Vt.dot(rz), f = rz.clone().multiplyScalar(-0.5 * RHO * BOARD.finArea * BOARD.finCoef * Vt.length() * vl);
        F.add(f); T.add(tmp.copy(r).cross(f));
      }
    }
    const wet = wetCount > 0.5;
    this.airT = wet ? 0 : this.airT + dt;

    // surface normal under the board (or world up in the air)
    const Ns = wet && nAvg.y > 0 ? nAvg.normalize() : UP.clone();
    const spd = this.vel.length();
    const hv = new V3(fwd.x, 0, fwd.z); const hl = hv.length(); if (hl > 1e-3) hv.multiplyScalar(1 / hl);

    // ---- rider control ----
    if (standing) {
      const k = this.airT > 0 ? 0.3 : 1;
      // desired deck normal: surface normal, rolled by lean about the nose axis, pitched by trim
      const nd = Ns.clone().applyAxisAngle(fwd, this.lean * 0.75).applyAxisAngle(rz, 0.07 - this.trim * 0.07);
      const err = new V3().crossVectors(nb, nd);
      const ex = err.dot(fwd), ez = err.dot(rz);
      const wx = this.w.dot(fwd), wz = this.w.dot(rz), wy = this.w.dot(nb);
      T.addScaledVector(fwd, k * clamp(2600 * ex - 320 * wx, -1500, 1500));
      T.addScaledVector(rz, k * clamp(4000 * ez - 350 * wz, -2500, 2500));
      // yaw pivot (rider twisting through the feet) + damping
      T.addScaledVector(nb, (wet ? 1 : 0.5) * (-260 * this.lean - 90 * wy));
      // rail carve: a banked board follows its rocker/outline curve -> turns toward the low rail
      if (wet) {
        const side = new V3().crossVectors(fwd, Ns).normalize();
        const bank = Math.asin(clamp(nb.dot(side), -1, 1));
        T.addScaledVector(nb, -BOARD.carve * bank * Math.min(spd, 12));
      }
    } else {
      // prone: gentle self-righting, paddling, steering
      const err = new V3().crossVectors(nb, Ns);
      T.addScaledVector(fwd, 700 * err.dot(fwd) - 120 * this.w.dot(fwd));
      T.addScaledVector(rz, 600 * err.dot(rz) - 150 * this.w.dot(rz));
      // sitting up and spinning the board (eggbeater kick) is fast when slow; steering at speed is not
      T.addScaledVector(nb, -(spd < 1.8 ? 520 : 240) * this.lean - 140 * this.w.dot(nb));
      if (wet) {
        // paddler hull drag (relative to the moving water, not the ground)
        sim.sample(this.pos.x, this.pos.z, s);
        const vh = new V3(this.vel.x - s.su, 0, this.vel.z - s.sv);
        F.addScaledVector(vh, -28 * vh.length());
        if (inp.paddle > 0 && !inp.tow) {
          const stroke = 0.6 + 0.4 * Math.sin(this.stateT * 7.5);
          F.addScaledVector(hv, 300 * stroke * inp.paddle);
        }
      }
      // duck dive: shove the nose and board under for a moment
      if (inp.duck && this.duckT <= 0 && wet) this.duckT = 1.1;
    }
    if (this.duckT > 0) {
      this.duckT -= dt;
      const push = this.duckT > 0.35 ? 2600 : 0;
      F.y -= push;
      T.addScaledVector(rz, this.duckT > 0.7 ? -250 : 120);
    }
    // tow-in: the ski pulls him by the rope from its stern (the load goes through his hands)
    const towF = new V3();
    this.ropeTaut = false;
    if (inp.tow) {
      if (this.state === 'prone') this.setState('standing', 'Towing');
      const ski = this.ski;
      if (ski) {
        const hp = ski.point(SKI.hitchBack), dx = hp.x - this.pos.x, dz = hp.z - this.pos.z, d = Math.hypot(dx, dz) || 1;
        const ux = dx / d, uz = dz / d, stretch = d - SKI.rope;
        if (stretch > 0) {
          const vrel = (ski.vx - this.vel.x) * ux + (ski.vz - this.vel.z) * uz;
          const mag = clamp(900 * stretch + 350 * vrel, 0, 2200);
          F.x += ux * mag; F.z += uz * mag; towF.set(ux * mag, 0, uz * mag);
        }
        this.ropeTaut = stretch > -0.6;
      } else {
        const vh = this.vel.dot(hv);
        if (vh < 18) { F.addScaledVector(hv, 650); towF.copy(hv).multiplyScalar(650); }
        this.ropeTaut = true;
      }
    }

    // ---- integrate ----
    this.vel.addScaledVector(F, dt / m);
    // apparent gravity felt by the rider (for balance + body lean)
    const a = F.clone().sub(towF).multiplyScalar(1 / m); a.y += G; // non-gravitational specific force
    this.accF.lerp(a, Math.min(1, dt / 0.12));
    // world inverse inertia: R diag(1/I) R^T
    const tl = T.clone().applyQuaternion(this.q.clone().invert());
    tl.set(tl.x / I.x, tl.y / I.y, tl.z / I.z).applyQuaternion(this.q);
    this.w.addScaledVector(tl, dt);
    if (this.w.length() > 14) this.w.setLength(14);
    this.pos.addScaledVector(this.vel, dt);
    const wq = new THREE.Quaternion(this.w.x * dt * 0.5, this.w.y * dt * 0.5, this.w.z * dt * 0.5, 0).multiply(this.q);
    this.q.set(this.q.x + wq.x, this.q.y + wq.y, this.q.z + wq.z, this.q.w + wq.w).normalize();
    // soft walls at domain edges
    const lim = { x: DOMAIN.W / 2 - 25, z: DOMAIN.LZ / 2 - 25 };
    for (const ax of ['x', 'z']) {
      const pen = Math.abs(this.pos[ax]) - lim[ax];
      if (pen > 0) {
        const sg = Math.sign(this.pos[ax]);
        if (this.vel[ax] * sg > 0) this.vel[ax] *= 1 - Math.min(1, dt * 4); // bleed outward speed
        this.vel[ax] -= sg * Math.min(pen, 10) * 0.8 * dt;
        if (pen > 20) this.pos[ax] = sg * (lim[ax] + 20);
      }
    }

    // ---- state transitions ----
    if (inp.popup && this.state === 'prone') {
      if (spd > 2.8 || inp.tow) this.setState('popping', 'Pop-up');
      else this.message = 'Too slow to pop up — paddle into it';
      inp.popup = false;
    }
    const roll = Math.acos(clamp(this.up().dot(Ns), -1, 1));
    // Rider balance: a skilled rider keeps their body along the apparent gravity
    // (support force) direction. Falls happen when that direction leaves what the
    // ankles/knees can reach relative to the deck.
    const nbn = this.up(), fw2 = this.forward(), rz2 = this.right();
    const sf = this.accF.length() > 2 && this.airT === 0 ? this.accF.clone().normalize() : nbn.clone();
    this.riderUp.lerp(sf, Math.min(1, dt / 0.1)).normalize();
    const rollBal = Math.atan2(this.riderUp.dot(rz2), this.riderUp.dot(nbn));
    const pitchBal = Math.atan2(this.riderUp.dot(fw2), this.riderUp.dot(nbn));
    // chatter: sub-grid boils and ledges over the shallow rock jolt the board at speed — the
    // faster and steeper the drop, the harder each bump hits (a slowly wandering disturbance)
    sim.sample(this.pos.x, this.pos.z, s);
    const bumpy = standing && wet ? smoothstep(18, 9, s.depth) * (0.4 + Math.min(1.2, Math.hypot(s.gx, s.gz) * 1.5)) + 0.25 * s.foam : 0;
    const sig = 0.00022 * spd * spd * bumpy;
    this.chat = this.chat || { r: 0, p: 0 };
    const kk = Math.min(1, dt * 9);
    this.chat.r += (sig * (Math.random() * 2 - 1) * 2.2 - this.chat.r) * kk;
    this.chat.p += (sig * (Math.random() * 2 - 1) * 2.2 - this.chat.p) * kk;
    const rollB = rollBal + this.chat.r, pitchB = pitchBal + this.chat.p;
    this.balance = { roll: rollB, pitch: pitchB, chatter: Math.hypot(this.chat.r, this.chat.p) };
    // the drop: on a near-vertical face the feet unweight — hold that too long and the board leaves him
    const faceSl = Math.hypot(s.gx, s.gz), load = this.accF.dot(nbn) / G;
    this.freeT = standing && faceSl > 0.55 && spd > 6 && (load < 0.3 || this.airT > 0.05) && !inp.tow ? (this.freeT || 0) + dt : 0;
    if (standing && this.freeT > 0.35) { this.freeT = 0; return this._wipeout('Free-fell down the face — feet came off the board'); }
    if (standing) {
      this.balT = (Math.abs(rollB) > 1.15 || Math.abs(pitchB) > 0.95) && this.stateT > 0.3 ? (this.balT || 0) + dt : 0;
      if (this.balT > 0.2) return this._wipeout(this.balance.chatter > 0.3 ? 'Hit a boil at speed — bucked off' : Math.abs(pitchB) > 0.95 ? (pitchB > 0 ? 'Thrown off the back' : 'Pitched over the nose') : 'Lost balance');
      if (this.airT === 0 && this._wasAir > 0.3 && roll > 1.25) return this._wipeout('Bad landing');
      if (this.up().y < 0.05) return this._wipeout('Flipped');
      if (wet && roll > 1.45) return this._wipeout('Caught a rail');
      this.pearlT = noseDep > 0.6 && spd > 4 && !inp.tow && this.stateT > 0.4 ? (this.pearlT || 0) + dt : 0;
      if (this.pearlT > 0.25) return this._wipeout('Pearled');
      if (maxBrk > 0.55 && centerDep > 0.7) return this._wipeout('Buried by the lip');
      // the whitewater avalanche runs him down: a wall of foam moving faster than he is
      this.wwT = wwMax > 0.4 && wwRel > 3 ? (this.wwT || 0) + dt : 0;
      if (this.wwT > 0.25) return this._wipeout('Swallowed by the whitewater');
      this.slowT = wet && spd < 2.2 && !inp.tow ? (this.slowT || 0) + dt : 0;
      if (this.slowT > 1.5) { this.slowT = 0; this.setState('prone', 'Lost speed — back to paddling'); }
      // off the wave: a big-wave gun won't carry a standing rider across flat water
      const flat = Math.hypot(Ns.x, Ns.z) < 0.07 && !inp.tow;
      this.flatT = wet && flat && spd < 8 && this.stateT > 1 ? (this.flatT || 0) + dt : 0;
      if (this.flatT > 0.9) { this.flatT = 0; this.setState('prone', 'Off the wave — drops to his belly and paddles'); }
    } else {
      if (maxBrk > 0.6 && (centerDep > 0.9 || this.vel.y > 4) && this.duckT <= 0) return this._wipeout('Washed off the board');
      if (this.up().y < -0.3) { this.q.setFromAxisAngle(UP, Math.atan2(fwd.x, fwd.z) - Math.PI / 2); this.message = 'Rolled — righted the board'; }
    }
    this._wasAir = this.airT > 0 ? this.airT : (this._wasAir > 0 ? this._wasAir - dt * 10 : 0);

    Object.assign(this.info, { speed: spd, wet, airT: this.airT, noseDep, centerDep, brk: maxBrk, foam: maxFoam, roll });
  }

  _wipeout(reason) {
    const s = this.sim.sample(this.pos.x, this.pos.z);
    // estimate local face height for hold-down
    let hi = -1e9, lo = 1e9; const t = {};
    for (let a = -30; a <= 30; a += 6) { this.sim.sample(this.pos.x, this.pos.z + a, t); hi = Math.max(hi, t.eta); lo = Math.min(lo, t.eta); }
    const face = Math.max(1, hi - lo);
    this.wipe = {
      reason, face, hold: clamp(1.5 + face * 0.28, 2, 9), rider: this.pos.clone(), riderV: this.vel.clone(),
      spin: new V3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(8),
      surfaced: false, count: 1, surfacedAt: 0,
    };
    this.setState('wiped', `${reason}! (~${Math.round(face * 3.28)} ft face)`);
    void s;
  }

  _stepWiped(dt) {
    const W = this.wipe, s = this._s;
    this.sim.sample(W.rider.x, W.rider.z, s);
    const under = this.stateT < W.hold;
    // rider tumbles with the turbulent water, pushed down then floating up
    const turb = under ? 1.4 : 0.6;
    W.riderV.x += (s.su * turb - W.riderV.x) * Math.min(1, dt * 2.5);
    W.riderV.z += (s.sv * turb - W.riderV.z) * Math.min(1, dt * 2.5);
    const targetY = under ? s.eta - Math.min(2 + W.face * 0.25, 6) * Math.sin(Math.min(1, this.stateT / W.hold) * Math.PI) - 0.3 : s.eta - 0.3;
    W.riderV.y += (targetY - W.rider.y) * dt * 6 - W.riderV.y * dt * 3;
    W.rider.addScaledVector(W.riderV, dt);
    // board: dragged by the water, tethered by the leash
    this.vel.x += (s.su * 1.2 - this.vel.x) * Math.min(1, dt * 3);
    this.vel.z += (s.sv * 1.2 - this.vel.z) * Math.min(1, dt * 3);
    this.sim.sample(this.pos.x, this.pos.z, s);
    this.vel.y += (s.eta - this.pos.y) * dt * 20 - this.vel.y * dt * 4;
    this.pos.addScaledVector(this.vel, dt);
    const leash = this.pos.clone().sub(W.rider); const L = leash.length();
    if (L > 3.5) this.pos.copy(W.rider).addScaledVector(leash, 3.5 / L);
    if (under) {
      const sp = W.spin.clone().multiplyScalar(dt);
      this.q.premultiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(sp.x, sp.y, sp.z))).normalize();
    } else {
      // once he's up, the board flops flat on the surface (keeps its heading)
      const f = this.forward(); const h = Math.atan2(f.x, f.z);
      const flat = new THREE.Quaternion().setFromAxisAngle(UP, h - Math.PI / 2);
      this.q.slerp(flat, Math.min(1, dt * 3));
    }
    if (!under && !W.surfaced) { W.surfaced = true; W.surfacedAt = this.stateT; this.message = W.count > 1 ? `Surfaces after ${W.count} waves — ${this.stateT.toFixed(0)} s under` : 'Surfaces'; }
    // the next wave of the set arrives before he can get out of the impact zone
    if (W.surfaced && this.stateT - W.surfacedAt > 0.4 && this.stateT - (W.hitAt || 0) > 10 && s.brk > 0.5 && s.foam > 0.5) {
      W.hitAt = this.stateT; // the next real wave of the set, not the same churning whitewater
      W.surfaced = false; W.count = (W.count || 1) + 1;
      W.hold = this.stateT + 2.5 + W.face * 0.12;
      W.spin.multiplyScalar(1.3);
      this.message = W.count === 2 ? 'Caught inside — second wave lands on him' : `Wave ${W.count} — still held down`;
      if (W.count === 2) this.message += ' (pulls his inflation vest)';
    }
    const inp = this.input;
    if (W.surfaced && (this.stateT > W.hold + 2.5 || inp.paddle || inp.steer || inp.popup)) {
      // recover board: climb on, pointed back out to sea
      this.sim.sample(W.rider.x, W.rider.z, s);
      this.pos.set(W.rider.x, s.eta + 0.05, W.rider.z); this.vel.set(s.u, 0, s.v);
      this.q.setFromAxisAngle(UP, -Math.PI / 2 + 0); // nose toward +z (out to sea)
      this.w.set(0, 0, 0); this.wipe = null; this.duckT = 0; inp.popup = false;
      this.setState('prone', 'Back on the board — paddle out (the channel is to the right)');
    }
    Object.assign(this.info, { speed: this.vel.length(), wet: true, airT: 0 });
  }

  heading() { const f = this.forward(); return Math.atan2(f.x, f.z); }

  // On the ski: 'sled' = lying on the rescue sled (board under him); 'seat' = climbed up behind
  // the driver, board left on the sled. Kinematic: the ski carries everything.
  attachTo(ski, mode) {
    this.ski = ski; this.attach = mode || null; this.carried = !!mode;
    if (mode) { this.state = 'prone'; this.stateT = 0; this.wipe = null; this.input.tow = false; this.followSki(); }
  }
  followSki() {
    const k = this.ski, p = k.point(SKI.sledBack);
    this.pos.set(p.x, k.y + 0.26, p.z); this.vel.set(k.vx, 0, k.vz); this.w.set(0, 0, 0);
    this.q.setFromAxisAngle(UP, k.h - Math.PI / 2);
    Object.assign(this.info, { speed: k.v, wet: true, airT: 0 });
  }

  // kick out / sit down: drop back to prone (only sensible when slow or over the back)
  sitDown() { if (this.state === 'standing' || this.state === 'popping') this.setState('prone'); }
}
