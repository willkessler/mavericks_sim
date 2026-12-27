// Surfboard with point-sampled hydrodynamics, ridden by an articulated body.
//
// Board local frame: +x nose, +y deck normal, +z right rail.
// Each sample point on the bottom gets: buoyancy, planing lift (∝ |Vt|·sinα, flat-plate
// style), skin friction, rail side-force, plus fins at the tail.
//
// The rider (rider.js) is a body standing on it: his COM moves over the deck as an
// inverted pendulum in the apparent gravity, his legs hold a crouch and can only push,
// and a jointed skeleton (skeleton.js) has to be able to put its COM there with the feet
// planted. He holds the board's attitude through his feet, but only as hard as the weight
// on them allows, and every torque he puts into the board pushes his own COM the other
// way. Board and rider move together as one body through the water (they share momentum);
// what moves between them is the rider's weight. After a fall they are two bodies on a
// leash.
import * as THREE from 'three';
import { G, RHO, DOMAIN, clamp, smoothstep } from './config.js';
import { SKI } from './ski.js';
import { RiderBody, RIDER } from './rider.js';

const V3 = THREE.Vector3;
const UP = new V3(0, 1, 0);

export const BOARD = {
  length: 3.2, maxHalfWidth: 0.28,
  massBoard: 9, massRider: 80,
  finArea: 0.035, finCoef: 5.0, finX: -1.42,
  liftCoef: 3.2, normDrag: 1.0, skinCf: 0.004, railCoef: 0.6,
  buoyDepth: 0.14,
  carve: 400,
  leash: 2.13,     // m: a 7 ft big-wave leash, tail plug to back ankle
  leashK: 350, leashK2: 500, leashC: 60, // N/m, N/m², N·s/m: urethane, stiffening as it stretches
  inertiaLoose: [0.35, 8.5, 8.2],        // the board on its own (kg·m²), after a fall
};
export const LEASH_PLUG = [-1.5, 0.06, 0];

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
    this.input = { paddle: 0, back: 0, steer: 0, pump: 0, popup: false, duck: false, tow: false };
    this.lean = 0;
    // the loose board (after a fall): a few stations along each rail
    this.loosePts = [];
    for (const x of [-1.4, -0.7, 0, 0.7, 1.35]) { const hw = halfWidth(x); for (const zf of [-0.55, 0.55]) this.loosePts.push({ local: new V3(x, rocker(x) + 0.01, zf * hw), area: hw * 0.7 }); }
    this.body = new RiderBody((x) => rocker(x) + 0.055);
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
    this.trim = 0; this.lean = 0; this._wasAir = 0; this.strapped = false;
    this.accF = new V3(0, G, 0); this.accFast = new V3(0, G, 0); this.riderUp = new V3(0, 1, 0); this.balance = { roll: 0, pitch: 0 };
    this.body.reset('prone'); this.comLocal = new V3(BOARD.massRider * this.body.weightX() / this.m, 0.1, 0);
    this.Tapplied = new V3(); this.ropeLocal = new V3(); this.ropeDropped = false;
  }

  forward(out = new V3()) { return out.set(1, 0, 0).applyQuaternion(this.q); }
  up(out = new V3()) { return out.set(0, 1, 0).applyQuaternion(this.q); }
  right(out = new V3()) { return out.set(0, 0, 1).applyQuaternion(this.q); }
  speed() { return this.vel.length(); }

  setState(s, msg = '') {
    const prev = this.state;
    this.state = s; this.stateT = 0; if (msg) this.message = msg;
    const b = this.body;
    if (s === 'popping') b.startPop(this.input.tow);
    else if (s === 'standing' && prev !== 'popping') b.reset('stand');
    else if (s === 'prone' && b.mode !== 'prone' && b.mode !== 'sit') { b.reset('prone'); this.strapped = false; }
  }

  // dt: physics step; simDt: wave solver step (for dη/dt)
  step(dt, simDt) {
    this.stateT += dt;
    this._simDt = simDt;
    if (this.attach) return this.followSki(dt);
    if (this.state === 'wiped') return this._stepWiped(dt);
    const inp = this.input, sim = this.sim, s = this._s;
    const standing = this.state === 'standing' || this.state === 'popping';
    // smooth lean input
    this.lean += (inp.steer - this.lean) * Math.min(1, dt * 7);
    this.trim += ((inp.paddle - inp.back) - this.trim) * Math.min(1, dt * 5);
    const body = this.body;
    // the pop-up ends when his feet are planted and he's caught his weight
    if (this.state === 'popping' && body.mode === 'stand') { this.state = 'standing'; this.stateT = 0; }

    // mass properties: the rider's weight bears where his feet put it (stance and the weight
    // shift he's chosen; his chest lying down; the pop-up moving it from one to the other);
    // kept low for the rigid-body part: above the deck his weight acts through his legs,
    // which the body model carries, along with the torque of moving that load around.
    const mR = BOARD.massRider, m = this.m;
    const com = new V3(body.weightX() * mR / m, 0.1, 0);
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
    // the surface frame the rider's body balances in: heading over the water, surface normal
    {
      const xs = fwd.clone().addScaledVector(Ns, -fwd.dot(Ns)); if (xs.lengthSq() < 1e-6) xs.set(1, 0, 0); xs.normalize();
      const zs = new V3().crossVectors(xs, Ns).normalize(), ys = new V3().crossVectors(zs, xs);
      this._qS = (this._qS || new THREE.Quaternion()).setFromRotationMatrix(new THREE.Matrix4().makeBasis(xs, ys, zs));
    }

    // ---- rider control ----
    const Tctl = new V3(); // torque from the feet (local: x roll, y yaw, z pitch)
    if (standing) {
      const lim = body.limits();
      // what he's trying to do with the board: the surface normal, rolled onto a rail by the
      // lean and pitched by the trim...
      let nd = Ns.clone().applyAxisAngle(fwd, this.lean * 0.75).applyAxisAngle(rz, 0.07 - this.trim * 0.07);
      // ...but the board can only tilt so far from the line of his body: ankles and knees
      // set an edge about 11° past the line from his feet to his COM, and pitch it about 17°.
      // To put it on a rail he leans first; the board follows his body into the turn.
      {
        const sd = body.mode === 'stand' ? body.L.clone().normalize().applyQuaternion(this._qS || this.q) : nb.clone();
        const ax = new V3().crossVectors(sd, nd);
        const rl = Math.asin(clamp(ax.dot(fwd), -0.2, 0.2)), pt = Math.asin(clamp(ax.dot(rz), -0.3, 0.3));
        nd = sd.applyAxisAngle(fwd, rl).applyAxisAngle(rz, pt);
      }
      const err = new V3().crossVectors(nb, nd);
      const ex = err.dot(fwd), ez = err.dot(rz);
      const wx = this.w.dot(fwd), wz = this.w.dot(rz), wy = this.w.dot(nb);
      // through his feet: only as hard as the weight on them, and his balance, allow
      const Tf = body.feetTorque({ x: clamp(2600 * ex - 320 * wx, -1500, 1500), z: clamp(4000 * ez - 350 * wz, -2500, 2500) });
      Tctl.x = Tf.x; Tctl.z = Tf.z;
      // yaw pivot (twisting the board through the feet) + damping, limited by grip
      Tctl.y = clamp((wet ? 1 : 0.5) * (-260 * this.lean - 90 * wy), -lim.yaw, lim.yaw);
      T.addScaledVector(fwd, Tctl.x).addScaledVector(nb, Tctl.y).addScaledVector(rz, Tctl.z);
      // pumping: rhythmic weighting and unweighting through the legs, rail to rail, works the
      // board up and down the face and wrings a little speed out of a soft section. Modest:
      // a few hundred watts of legs, so a few tens of newtons at speed, and only in bursts.
      if (wet && inp.pump > 0 && body.mode === 'stand') {
        this.pumpPh = (this.pumpPh || 0) + dt * 2 * Math.PI * 1.1;
        F.addScaledVector(hv, inp.pump * Math.min(110, 1000 / Math.max(spd, 5)) * 1.6 * Math.max(0, Math.sin(this.pumpPh)));
      } else this.pumpPh = 0;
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
    if (this.ropeDropped && this.state !== 'standing') this.ropeDropped = this.ropeOvertook = false;
    if (inp.tow && !this.ropeDropped) {
      if (this.state === 'prone') { this.strapped = true; this.setState('popping', 'Towing'); } // water start on the rope
      const ski = this.ski;
      if (ski) {
        const hp = ski.point(SKI.hitchBack), dx = hp.x - this.pos.x, dz = hp.z - this.pos.z, d = Math.hypot(dx, dz) || 1;
        const ux = dx / d, uz = dz / d, stretch = d - SKI.rope;
        // running up on the ski (he's faster than it, the rope's gone slack): let go. Holding on
        // means overtaking it, and then the rope pulls him backwards off the board.
        const closing = (this.vel.x - ski.vx) * ux + (this.vel.z - ski.vz) * uz;
        if (this.state === 'standing' && stretch < -5 && closing > 2.5 && this.vel.length() > 9) {
          this.ropeDropped = true; this.ropeOvertook = true; this.message = 'Faster than the ski — lets go of the rope';
        } else if (stretch > 0) {
          const vrel = (ski.vx - this.vel.x) * ux + (ski.vz - this.vel.z) * uz;
          const mag = clamp(900 * stretch + 350 * vrel, 0, 900); // what a man can hold on a handle
          F.x += ux * mag; F.z += uz * mag; towF.set(ux * mag, 0, uz * mag);
          // the pull comes through his hands and front foot, ahead of the fins: a sideways pull
          // swings the board toward the rope, like a weathervane
          T.add(new V3().crossVectors(fwd.clone().multiplyScalar(0.6), towF));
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
    // specific force the board feels (gravity's reaction: what the rider stands against)
    const a = F.clone().sub(towF).multiplyScalar(1 / m); a.y += G;
    this.accF.lerp(a, Math.min(1, dt / 0.12));   // as he perceives it
    this.accFast.lerp(a, Math.min(1, dt / 0.08)); // as it reaches his COM through knees and ankles
    this.ropeLocal.copy(towF).applyQuaternion(this._qi || (this._qi = new THREE.Quaternion()).copy(this.q).invert());
    this.Tapplied.copy(Tctl);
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
    if (this.ski && this._skiContact(dt)) return;

    // ---- state transitions ----
    if (inp.popup && this.state === 'prone') {
      if (spd > 2.8 || inp.tow) this.setState('popping', 'Pop-up');
      else this.message = 'Too slow to pop up — paddle into it';
      inp.popup = false;
    }
    const roll = Math.acos(clamp(this.up().dot(Ns), -1, 1));
    // chatter: sub-grid boils and ledges over the shallow rock jolt the board at speed — the
    // faster and steeper the drop, the harder each bump hits (a slowly wandering disturbance)
    sim.sample(this.pos.x, this.pos.z, s);
    const bumpy = standing && wet ? smoothstep(18, 9, s.depth) * (0.4 + Math.min(1.2, Math.hypot(s.gx, s.gz) * 1.5)) + 0.25 * s.foam : 0;
    const sig = 0.00022 * spd * spd * bumpy;
    this.chat = this.chat || { r: 0, p: 0 };
    const kk = Math.min(1, dt * 9);
    this.chat.r += (sig * (Math.random() * 2 - 1) * 2.2 - this.chat.r) * kk;
    this.chat.p += (sig * (Math.random() * 2 - 1) * 2.2 - this.chat.p) * kk;

    // ---- the rider's body: balance dynamics, then (60 Hz) the whole-body pose ----
    const qi = this._qi;
    const qSi = this._qS.clone().invert();
    const sF = this.accFast.clone().applyQuaternion(qSi), sC = this.accF.clone().applyQuaternion(qSi);
    // his arms and shoulders take up the rope's jerk: the pull reaches his body over ~0.3 s
    this.ropeArms = (this.ropeArms || new V3()).lerp(towF, inp.tow ? Math.min(1, dt / 0.3) : 1);
    const ropeS = this.ropeArms.clone().applyQuaternion(qSi);
    const vl = this.vel.clone().applyQuaternion(qi); vl.y = 0; if (vl.lengthSq() < 1) vl.set(1, 0, 0); vl.normalize(); vl.y = -0.15; vl.normalize();
    const upL = UP.clone().applyQuaternion(qi);
    // waiting in the lineup he sits up, legs in the water; otherwise he lies on it and paddles
    if (this.state === 'prone') body.mode = spd < 1.2 && !inp.paddle && !inp.duck && this.duckT <= 0 && this.stateT > 0.5 ? 'sit' : 'prone';
    body.step(dt, { sF, sC, rope: ropeS, tow: inp.tow, qS: this._qS, qB: this.q, lean: this.lean, trim: this.trim, strapped: this.strapped, chat: this.chat, spd, pump: standing && inp.pump > 0 ? Math.sin(this.pumpPh || 0) : 0 });
    body.pose(dt, { lean: this.lean, gaze: vl, up: upL, tow: inp.tow, rope: this.ropeLocal, paddle: inp.paddle > 0 && wet, paddlePh: this.stateT * 7.5, duck: this.duckT > 0 });
    // body axis (CoP -> COM) in the world: where the rider's eyes ride, for the POV camera
    // he lets go of the handle rather than be pulled over: the rope is loading him and his
    // reflexes have been maxed out for a moment
    if (inp.tow && !this.ropeDropped && body.mode === 'stand') {
      const sat = Math.max(Math.abs(body.aHip.x), Math.abs(body.aHip.z)) > 0.95 * RIDER.aMax * body.quality;
      this.gripT = sat && this.ropeArms.length() > 300 ? (this.gripT || 0) + dt : 0;
      if (this.gripT > 0.3) { this.ropeDropped = true; this.gripT = 0; this.message = 'Lets go of the rope — it was pulling him over'; }
    }
    if (body.mode === 'stand') this.riderUp.copy(body.L).normalize().applyQuaternion(this._qS);
    else this.riderUp.copy(this.up());
    // how far he's leaning over his feet, toward a rail / the nose (±1.15 ≈ at the limit)
    this.balance = { roll: 1.15 * clamp(body.c.z / RIDER.reach.z, -1.3, 1.3), pitch: 1.15 * clamp((body.c.x - body.mid) / RIDER.reach.xf, -1.3, 1.3), chatter: Math.hypot(this.chat.r, this.chat.p) };
    if (standing) {
      if (body.fault) return this._wipeout(this.balance.chatter > 0.3 && /balance|nose|back/.test(body.fault) ? 'Hit a boil at speed — bucked off' : body.fault);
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

  // The ski is solid: the board can't pass through its hull. Hitting it on his feet at speed
  // knocks him off; slower (or lying on the board) he just bumps off it.
  _skiContact(dt) {
    const k = this.ski, f = k.fwd(), px = this.pos.x - k.x, pz = this.pos.z - k.z;
    const along = clamp(px * f.x + pz * f.z, -2.2, 1.3), cx = px - f.x * along, cz = pz - f.z * along; // off the hull's centreline
    const d = Math.hypot(cx, cz), R = 1.25; // half the hull's beam plus half the board's
    if (d >= R || Math.abs(this.pos.y - k.y) > 2.5) return false;
    const nx = d > 1e-3 ? cx / d : -f.z, nz = d > 1e-3 ? cz / d : f.x;
    const vn = (this.vel.x - k.vx) * nx + (this.vel.z - k.vz) * nz;
    if (this.state === 'standing' && vn < -4) { this._wipeout('Ran into the ski'); return true; }
    this.pos.x += nx * (R - d); this.pos.z += nz * (R - d);
    if (vn < 0) { this.vel.x -= nx * vn * 1.3; this.vel.z -= nz * vn * 1.3; }
    void dt; return false;
  }

  _wipeout(reason) {
    // estimate local face height for hold-down
    let hi = -1e9, lo = 1e9; const t = {};
    for (let a = -30; a <= 30; a += 6) { this.sim.sample(this.pos.x, this.pos.z + a, t); hi = Math.max(hi, t.eta); lo = Math.min(lo, t.eta); }
    const face = Math.max(1, hi - lo);
    // from here on rider and board are two bodies: the rider leaves from where his COM was,
    // with its velocity; the board goes on from its own centre, tied to his ankle
    const origin = this.pos.clone().sub(this.comLocal.clone().applyQuaternion(this.q));
    const rc = this.body.c.clone().applyQuaternion(this.q);
    const rider = origin.clone().add(rc);
    const riderV = this.vel.clone().add(new V3().crossVectors(this.w, rc.clone().sub(this.comLocal.clone().applyQuaternion(this.q)))).add(this.body.cv.clone().applyQuaternion(this.q));
    this.pos.copy(origin); this.comLocal = new V3();
    this.w.multiplyScalar(0.5);
    this.wipe = {
      reason, face, hold: clamp(1.5 + face * 0.28, 2, 9), rider, riderV,
      rq: this.q.clone(), spin: new V3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(8),
      surfaced: false, count: 1, surfacedAt: 0, reel: 1, reeling: false, reelT: 0, tension: 0,
    };
    this.body.reset('wipe'); this.strapped = false;
    this.setState('wiped', `${reason}! (~${Math.round(face * 3.28)} ft face)`);
  }

  // where the leash meets the rider (his back ankle) and the board (the plug at the tail)
  leashEnds() {
    const W = this.wipe, a = new V3(...this.body.sk.pt('ankleR'));
    const ankle = W ? a.applyQuaternion(W.rq).add(W.rider) : a.applyQuaternion(this.q).add(this.pos).sub(this.comLocal.clone().applyQuaternion(this.q));
    const plug = new V3(...LEASH_PLUG).applyQuaternion(this.q).add(this.pos).sub(this.comLocal.clone().applyQuaternion(this.q));
    return { ankle, plug };
  }

  _stepWiped(dt) {
    const W = this.wipe, s = this._s, simDt = this._simDt || 1 / 40;
    this.sim.sample(W.rider.x, W.rider.z, s);
    const under = this.stateT < W.hold;
    // rider tumbles with the turbulent water, pushed down then floating up (the vest)
    const turb = under ? 1.4 : 0.6;
    W.riderV.x += (s.su * turb - W.riderV.x) * Math.min(1, dt * 2.5);
    W.riderV.z += (s.sv * turb - W.riderV.z) * Math.min(1, dt * 2.5);
    const targetY = under ? s.eta - Math.min(2 + W.face * 0.25, 6) * Math.sin(Math.min(1, this.stateT / W.hold) * Math.PI) - 0.3 : s.eta - 0.3;
    // held down he's pushed around slowly; up, his vest keeps him at the surface as it moves
    const kY = under ? 6 : 30, cY = under ? 3 : 10;
    W.riderV.y += ((targetY - W.rider.y) * kY - W.riderV.y * cY) * dt;
    if (under) W.rq.premultiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(W.spin.x * dt, W.spin.y * dt, W.spin.z * dt))).normalize();
    else { // floating upright in his vest, facing where he's drifting
      const h = Math.atan2(W.riderV.x, W.riderV.z) || 0;
      W.rq.slerp(new THREE.Quaternion().setFromAxisAngle(UP, h), Math.min(1, dt * 2));
    }
    this.body.t += dt; this.body.pose(dt, {});

    // the leash: slack until it's run out, then an elastic pull on his ankle and the tail
    const { ankle, plug } = this.leashEnds();
    const d = ankle.clone().sub(plug), L = d.length(), L0 = BOARD.leash * W.reel;
    const rTail = plug.clone().sub(this.pos), vTail = new V3().crossVectors(this.w, rTail).add(this.vel);
    let Fm = 0;
    if (L > L0 && L > 1e-3) {
      d.multiplyScalar(1 / L);
      const x = L - L0, rate = d.dot(W.riderV.clone().sub(vTail));
      Fm = clamp(BOARD.leashK * x + BOARD.leashK2 * x * x + BOARD.leashC * Math.max(0, rate), 0, 3000);
    }
    W.tension = Fm;
    const Fl = d.clone().multiplyScalar(Fm); // on the board, toward his ankle
    W.riderV.addScaledVector(Fl, -dt / 110); // 80 kg + the water he drags along
    // reeling the board in by the leash once he's up, and swimming to it
    if (W.reeling) {
      W.reelT += dt; W.reel = Math.max(0.25, W.reel - dt * 0.6);
      const to = this.pos.clone().sub(W.rider); to.y = 0; const dist = to.length();
      if (dist > 0.3) W.riderV.addScaledVector(to.normalize(), dt * 1.5);
      if (dist < 1.2 || W.reelT > 6) return this._climbOn();
    }
    W.rider.addScaledVector(W.riderV, dt);

    // the board on its own: floats, drags, gets thrown by the whitewater and yanked by the leash
    const mB = BOARD.massBoard, F = new V3(0, -mB * G, 0).add(Fl), T = new V3().crossVectors(rTail, Fl);
    const nb = this.up(), r = new V3(), P = new V3(), Vp = new V3(), Vw = new V3(), Vr = new V3(), f = new V3(), tmp = new V3();
    const np = this.loosePts.length;
    let foamAt = 0;
    for (const p of this.loosePts) {
      r.copy(p.local).applyQuaternion(this.q); P.copy(this.pos).add(r); Vp.copy(this.w).cross(r).add(this.vel);
      this.sim.sample(P.x, P.z, s);
      const dep = s.eta - P.y; if (dep < -0.05) continue;
      foamAt = Math.max(foamAt, s.foam * s.brk);
      const wet = smoothstep(-0.03, 0.05, dep);
      Vw.set(s.su, clamp((s.eta - s.deta) / simDt, -3, 4), s.sv); Vr.copy(Vp).sub(Vw);
      const vn = Vr.dot(nb); tmp.copy(Vr).addScaledVector(nb, -vn);
      f.set(0, RHO * G * p.area * clamp(dep + 0.04, 0, 0.09), 0);
      const drag = new V3().addScaledVector(nb, -0.5 * RHO * p.area * 1.1 * Math.abs(vn) * vn * wet).addScaledVector(tmp, -0.5 * RHO * p.area * 0.03 * tmp.length() * wet);
      const dmax = (mB / np) * Vr.length() / dt * 0.4; if (drag.length() > dmax) drag.setLength(dmax);
      f.add(drag);
      const ww = s.brk * smoothstep(0.35, 0.9, s.foam);
      if (ww > 0.02 && dep < 1.0) { tmp.set(Vw.x * 1.3 - Vp.x, 0, Vw.z * 1.3 - Vp.z); f.addScaledVector(tmp, 0.5 * RHO * p.area * 0.6 * ww * tmp.length()); }
      const fl = f.length(); if (fl > 1500) f.multiplyScalar(1500 / fl);
      F.add(f); T.add(tmp.copy(r).cross(f));
    }
    if (foamAt > 0.1) T.add(new V3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(120 * foamAt)); // churn
    this.vel.addScaledVector(F, dt / mB);
    const Ib = BOARD.inertiaLoose, qi = this.q.clone().invert();
    const tl = T.applyQuaternion(qi); tl.set(tl.x / Ib[0], tl.y / Ib[1], tl.z / Ib[2]).applyQuaternion(this.q);
    this.w.addScaledVector(tl, dt); if (this.w.length() > 20) this.w.setLength(20);
    this.pos.addScaledVector(this.vel, dt);
    const wq = new THREE.Quaternion(this.w.x * dt * 0.5, this.w.y * dt * 0.5, this.w.z * dt * 0.5, 0).multiply(this.q);
    this.q.set(this.q.x + wq.x, this.q.y + wq.y, this.q.z + wq.z, this.q.w + wq.w).normalize();

    this.sim.sample(W.rider.x, W.rider.z, s);
    if (!under && !W.surfaced) { W.surfaced = true; W.surfacedAt = this.stateT; this.message = W.count > 1 ? `Surfaces after ${W.count} waves — ${this.stateT.toFixed(0)} s under` : 'Surfaces'; }
    // the next wave of the set arrives before he can get out of the impact zone
    if (W.surfaced && this.stateT - W.surfacedAt > 0.4 && this.stateT - (W.hitAt || 0) > 10 && s.brk > 0.5 && s.foam > 0.5) {
      W.hitAt = this.stateT; // the next real wave of the set, not the same churning whitewater
      W.surfaced = false; W.count = (W.count || 1) + 1; W.reeling = false; W.reel = 1;
      W.hold = this.stateT + 2.5 + W.face * 0.12;
      W.spin.multiplyScalar(1.3);
      this.message = W.count === 2 ? 'Caught inside — second wave lands on him' : `Wave ${W.count} — still held down`;
      if (W.count === 2) this.message += ' (pulls his inflation vest)';
    }
    const inp = this.input;
    if (W.surfaced && !W.reeling && (this.stateT > W.hold + 2.5 || inp.paddle || inp.steer || inp.popup)) { W.reeling = true; W.reelT = 0; inp.popup = false; }
    Object.assign(this.info, { speed: this.vel.length(), wet: true, airT: 0 });
  }

  // he's pulled the board to him: climbs on and turns it back out to sea
  _climbOn() {
    const W = this.wipe, s = this._s;
    this.sim.sample(this.pos.x, this.pos.z, s);
    this.q.setFromAxisAngle(UP, -Math.PI / 2); // nose toward +z (out to sea)
    this.w.set(0, 0, 0); this.vel.set(s.u, 0, s.v);
    this.wipe = null; this.duckT = 0;
    this.body.reset('prone');
    this.comLocal = new V3(BOARD.massRider * this.body.weightX() / this.m, 0.1, 0);
    this.pos.set(this.pos.x, s.eta + 0.05, this.pos.z).add(this.comLocal.clone().applyQuaternion(this.q));
    void W;
    this.setState('prone', 'Back on the board — paddle out (the channel is to the right)');
    Object.assign(this.info, { speed: this.vel.length(), wet: true, airT: 0 });
  }

  heading() { const f = this.forward(); return Math.atan2(f.x, f.z); }

  // On the ski: 'sled' = lying on the rescue sled (board under him); 'seat' = climbed up behind
  // the driver, board left on the sled. Kinematic: the ski carries everything.
  attachTo(ski, mode) {
    this.ski = ski; this.attach = mode || null; this.carried = !!mode;
    if (mode) { this.state = 'prone'; this.stateT = 0; this.wipe = null; this.input.tow = false; this.strapped = false; this.body.reset(mode === 'seat' ? 'seat' : 'sled'); this.followSki(); }
    else if (this.body.mode === 'seat' || this.body.mode === 'sled') this.body.reset('prone');
  }
  followSki(dt = 0) {
    const k = this.ski, p = k.point(SKI.sledBack);
    this.comLocal = new V3(BOARD.massRider * this.body.weightX() / this.m, 0.1, 0);
    this.pos.set(p.x, k.y + 0.26, p.z); this.vel.set(k.vx, 0, k.vz); this.w.set(0, 0, 0);
    this.q.setFromAxisAngle(UP, k.h - Math.PI / 2);
    if (dt) { this.body.t += dt; this.body.pose(dt, { gaze: new V3(1, 0, 0), up: new V3(0, 1, 0) }); }
    Object.assign(this.info, { speed: k.v, wet: true, airT: 0 });
  }

  // kick out / sit down: drop back to prone (only sensible when slow or over the back)
  sitDown() { if (this.state === 'standing' || this.state === 'popping') this.setState('prone'); }
}
