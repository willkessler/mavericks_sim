// The rider as a body, not a mass bolted to the board.
//
// Two layers:
//  1. Balance dynamics (every physics substep). The rider's centre of mass (COM) moves
//     relative to the board, as an inverted pendulum standing on the deck:
//       - the legs push along the line from the centre of pressure (CoP) on the deck to the
//         COM, and can only push (wax), or pull a little (foot straps, tow boards only);
//         crouch height is held by the legs like a damped spring;
//       - the apparent gravity the board feels (gravity plus the water's accelerations: a
//         bottom turn loads him to 2 g, the lip unloads him) tips the body; the rider
//         answers by moving the COM to where that support force passes through the feet;
//       - the torque the rider puts into the board through the feet (to roll it onto a rail
//         or hold the nose down) moves the CoP, and pushes his own COM the other way;
//       - the rope pulls on his hands; boils and chop jolt the board under him;
//       - what reflexes can add (hips, arms, knees) is limited and lags.
//     How much torque he can put into the board is limited by how much weight is on his
//     feet: in the air, or unweighted over the ledge, he has almost no control.
//  2. Whole-body pose (60 Hz). The jointed skeleton (skeleton.js) is posed so its COM is
//     where the balance dynamics put it, feet planted, gaze level and ahead. Each joint
//     has an anatomical axis and range. When the COM goes where no pose
//     within those limits can put it, the rider falls; the geometry decides, not a
//     hand-picked angle.
//
// The board frame: x nose, y deck normal, z right rail. Regular stance: left foot forward,
// chest toward +z.
import * as THREE from 'three';
import { Skeleton, NODE, NV, v } from './skeleton.js';

const V3 = THREE.Vector3;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

export const RIDER = {
  mass: 80,
  front: 0.14, back: -0.78,  // foot (ankle) stations on the deck, m from board centre
  footZ: -0.05,              // ankles a little to the heel side: toes reach the toe rail
  crouch: 0.8,               // COM height over the deck, riding
  Kh: 140, Ch: 17,           // legs: crouch spring (1/s²) and damping (1/s)
  fmaxG: 4.2,                // the most the legs can push, in body weights
  strapPull: 220,            // N: foot straps let him pull up on the board a little
  Kb: 12, Cb: 6.5,           // balance: how hard he moves his COM back to equilibrium
  aMax: 5.5,                 // m/s²: what hips, arms and knees can add to that
  reflex: 0.08,              // s: reflex lag
  copX: [-0.1, 0.12], copZ: [-0.12, 0.16], // CoP reach beyond the feet: heel/toe, back/front
  leverRoll: 0.9, leverPitch: 1.6, leverMin: 60, // torque into the board per newton on the feet
  kq: 0.25,                  // share of that torque that reacts on his COM (the rest turns his body with the board)
  reach: { z: 0.36, xf: 0.22, xb: 0.2, hMin: 0.48, hMax: 0.92 }, // where the skeleton can put its COM, feet planted
  popT: 0.6, towPopT: 1.0,
};

export class RiderBody {
  constructor(deck) {
    this.deck = deck;   // deck(x) -> deck height at station x (board frame)
    this.sk = new Skeleton();
    this.pref = new Float64Array(NV); this.mu = new Float64Array(NV);
    this.c = new V3(); this.cv = new V3(); this.L = new V3(0, RIDER.crouch, 0); this.Lv = new V3();
    this.cop = { x: 0, z: 0 }; this.q = { x: 0, z: 0 }; this.aHip = { x: 0, z: 0 };
    this.fn = RIDER.mass * 9.81; this.quality = 1;
    this.xb = RIDER.back; this.xf = RIDER.front;
    this.poseAcc = 1; this.fault = null; this.badT = 0; this.highT = 0;
    this.reset('prone');
  }

  get mid() { return (this.xb + this.xf) / 2; }
  // where his weight bears on the board, along it: through the feet, at the stance (and the
  // weight shift he's chosen) when standing; under his chest lying down; along the pop-up path
  weightX() { return this.mode === 'stand' ? this.mid + 0.12 * (this.trim || 0) : this.c.x; }

  reset(mode) {
    this._visMode = null;
    this.mode = mode; this.t = 0; this.fault = null; this.badT = 0; this.highT = 0;
    this.cv.set(0, 0, 0); this.aHip.x = this.aHip.z = 0; this._want = null; this.cop.x = this.mid; this.cop.z = 0;
    if (mode === 'prone') this.c.set(0.1, this.deck(0.1) + 0.13, 0);
    if (mode === 'stand') {
      this.xb = RIDER.back; this.xf = RIDER.front;
      this.c.set(this.mid, this.deck(this.mid) + RIDER.crouch, 0); this.fn = RIDER.mass * 9.81; this.landed = 1;
      this.L.set(0, RIDER.crouch, 0); this.Lv.set(0, 0, 0);
      for (let i = 0; i < 6; i++) this._standPose({ lean: 0, gaze: new V3(1, 0, 0), up: new V3(0, 1, 0) }, 4);
    }
    this.poseAcc = 1;
  }

  startPop(tow) {
    this.mode = 'pop'; this.t = 0; this.popDur = tow ? RIDER.towPopT : RIDER.popT; this.tow = !!tow;
    this.c0 = this.c.clone(); this.xb = RIDER.back; this.xf = RIDER.front; this.fault = null;
  }

  // ---- balance dynamics: one physics substep ----
  // ctx: sF (fast specific force, board-local), sC (controller-filtered), rope (N, local),
  //      T (torque the board actually got from the feet, local), lean, trim, strapped, chat {r,p}, spd
  // The standing body lives in the surface frame S: x along his heading over the water,
  // y the surface normal, z across; origin at the centre of his stance on the deck. It
  // turns with the board's heading (his feet grip it) but not with its roll and pitch:
  // when the board banks under him his body stays where its momentum has it. L is his COM
  // in S (L.y = height), Lv its velocity. ctx.qS: S->world, ctx.qB: board->world; the
  // forces in ctx are in S.
  step(dt, ctx) {
    this.t += dt; this.trim = ctx.trim;
    const R = RIDER, m = R.mass, sF = ctx.sF, rope = ctx.rope;
    if (this.mode === 'pop') return this._stepPop(dt, ctx);
    if (this.mode !== 'stand') return;
    // stepping: shuffle the feet forward/back to trim (not with feet in straps, not unweighted)
    if (!ctx.strapped && this.fn > 0.6 * m * 9.81) {
      const want = 0.12 * ctx.trim, cur = this.mid - (R.back + R.front) / 2, d = clamp(want - cur, -0.5 * dt, 0.5 * dt);
      this.xb += d; this.xf += d;
    }
    const L = this.L, Lv = this.Lv;
    // the deck under him, as seen from the surface frame (it banks and pitches under him)
    const qrel = (this._qrel || (this._qrel = new THREE.Quaternion())).copy(ctx.qS).invert().multiply(ctx.qB);
    const qreli = (this._qreli || (this._qreli = new THREE.Quaternion())).copy(qrel).invert();
    // legs: hold his crouch, the distance from his feet to his COM, like a damped spring;
    // they push only (pull a little in straps), up to ~4 body weights
    const ell = Math.max(0.3, L.length()), u = L.clone().multiplyScalar(1 / ell);
    const hT = clamp(R.crouch - 0.08 * Math.min(1, ctx.spd / 15) - 0.06 * Math.abs(ctx.lean) - (this.t < 0.4 && !this.landed ? 0.12 * (1 - this.t / 0.4) : 0) - 0.07 * (1 - (ctx.pump || 0)) * (ctx.pump ? 1 : 0), R.reach.hMin, R.reach.hMax);
    let f = m * (sF.dot(u) + R.Kh * (hT - ell) - R.Ch * Lv.dot(u)) - rope.dot(u);
    f = clamp(f, ctx.strapped ? -R.strapPull : 0, R.fmaxG * m * 9.81);
    this.fn = f; this.ell = ell;
    const h = ell;
    // where he wants his COM. Fore and aft: on the line of the support force through where he
    // means his weight to be (leaning against the board's acceleration and the rope).
    // Across: the lean he chooses for the turn he wants. The board banks with him and its rail
    // carves the turn, so the pull of the turn comes to match his lean; if it pulls harder he's
    // pushed back out over the board, it flattens, and the turn eases. Plus leaning against the
    // rope. (On a slack rope he braces, sitting back for the pull he knows is coming.)
    const p0x = 0.12 * ctx.trim, p0z = 0;
    const sC = ctx.sC, sn2 = Math.max(sC.y, 3);
    const brace = ctx.tow && rope.lengthSq() < 1e4 ? -0.06 : 0;
    const tx = clamp(p0x + brace + h * (sC.x - rope.x / m) / sn2, -R.reach.xb, R.reach.xf);
    // (only as far as his speed can carry a turn: nearly stopped, he twists the board under
    // his feet instead of leaning)
    const lean = 0.75 * ctx.lean * sstep(2.5, 8, ctx.spd);
    const tz = clamp(p0z + h * Math.tan(clamp(lean, -0.9, 0.9)) - h * rope.z / (m * sn2), -0.9, 0.9);
    this.target = { x: this.mid + tx, z: tz };
    // ankle strategy: he puts his centre of pressure where the leg force gives the COM the
    // acceleration he wants (toes/heels, front/back foot), as far as his feet reach; the
    // sudden part of the torque he's putting into the board shoves it off that spot
    const w2 = Math.max(f, 0) / (m * h), q = this.quality;
    const jx = ctx.chat ? ctx.chat.p * 30 : 0, jz = ctx.chat ? ctx.chat.r * 30 : 0;
    const dxs = R.Kb * q * (tx - L.x) - R.Cb * Lv.x, dzs = R.Kb * q * (tz - L.z) - R.Cb * Lv.z; // wanted COM accel
    this._qk = Math.min(1, dt / 0.15);
    const J = this.jolt || { x: 0, z: 0 };
    const Pw = new V3(L.x - h * u.x, 0, L.z - h * u.z); // where the leg meets the deck now
    if (w2 > 0.5) { Pw.x = L.x - (dxs + sF.x - rope.x / m - jx) / w2; Pw.z = L.z - (dzs + sF.z - rope.z / m - jz) / w2; }
    // onto the deck, inside the feet (straps let him pull up on one edge: more edge control)
    const pd = Pw.applyQuaternion(qreli);
    const sz = ctx.strapped ? 0.08 : 0;
    pd.x = clamp(pd.x + J.x, this.xb - this.mid + R.copX[0], this.xf - this.mid + R.copX[1]); pd.z = clamp(pd.z + J.z, R.copZ[0] - sz, R.copZ[1] + sz);
    this.cop.x = this.mid + pd.x; this.cop.z = pd.z;
    const Pn = new V3(pd.x, 0, pd.z).applyQuaternion(qrel);
    // the leg pushes along CoP->COM
    const legN = L.clone().sub(Pn), lN = Math.max(0.3, legN.length()); legN.multiplyScalar(1 / lN);
    const ax0 = (f / m) * legN.x - sF.x + rope.x / m + jx;
    const az0 = (f / m) * legN.z - sF.z + rope.z / m + jz;
    const ay = (f / m) * legN.y - sF.y + rope.y / m;
    // what's left, hips, arms and knees add as far as they can, late
    const aM = R.aMax * q, k = Math.min(1, dt / R.reflex);
    this.aHip.x += (clamp(dxs - ax0, -aM, aM) - this.aHip.x) * k;
    this.aHip.z += (clamp(dzs - az0, -aM, aM) - this.aHip.z) * k;
    Lv.x += (ax0 + this.aHip.x) * dt; Lv.z += (az0 + this.aHip.z) * dt; Lv.y += ay * dt;
    L.addScaledVector(Lv, dt);
    this._sync(ctx.qS, ctx.qB);
  }

  // the COM in the board's frame (for the skeleton, the drawing, the fall from it)
  _sync(qS, qB) {
    const qi = this._qbi || (this._qbi = new THREE.Quaternion());
    qi.copy(qB).invert();
    this.c.copy(this.L).applyQuaternion(qS).applyQuaternion(qi).add(new V3(this.mid, this.deck(this.mid), 0));
    this.cv.copy(this.Lv).applyQuaternion(qS).applyQuaternion(qi);
  }

  _stepPop(dt, ctx) {
    const u = this.t / this.popDur, c = this.c, cv = this.cv, m = RIDER.mass, sF = ctx.sF;
    const mid = this.mid, d0 = this.deck(0);
    // scripted path of the COM: press up, swing the legs through, land low
    let tx, ty;
    if (u < 0.3) { const e = sstep(0, 0.3, u); tx = this.c0.x + (0.0 - this.c0.x) * e; ty = d0 + 0.13 + 0.25 * e; }
    else if (u < 0.65) { const e = sstep(0.3, 0.65, u); tx = 0.0 + (mid + 0.04) * e; ty = d0 + 0.38 + 0.17 * e; }
    else { const e = sstep(0.65, 1, u); tx = mid + 0.04 - 0.04 * e; ty = d0 + 0.55 + 0.07 * e; }
    const air = u > 0.35 && u < 0.65 && !this.tow;
    const K = air ? 30 : 160, C = air ? 6 : 24;
    // in the air between hands and feet his body flies on while the board accelerates under him
    const ax = K * (tx - c.x) - C * cv.x - (air ? sF.x : 0), az = K * (0 - c.z) - C * cv.z - (air ? sF.z : 0), ay = K * (ty - c.y) - C * cv.y;
    cv.x += ax * dt; cv.y += ay * dt; cv.z += az * dt; c.addScaledVector(cv, dt);
    this.fn = m * Math.max(0, sF.y) * (air ? 0.25 : 0.9);
    this.cop.x = c.x; this.cop.z = 0; this.aHip.x = this.aHip.z = 0; this._want = null;
    if (u >= 1) { // caught low; the legs take the load
      this.mode = 'stand'; this.t = 0; this.landed = 0;
      const q = ctx.qS.clone().invert().multiply(ctx.qB);
      this.L.copy(this.c).sub(new V3(this.mid, this.deck(this.mid), 0)).applyQuaternion(q);
      this.Lv.copy(this.cv).applyQuaternion(q);
    }
  }

  // The board wants torque Treq (local x roll, z pitch) to hold its attitude. He gives it
  // only as hard as the weight on his feet allows (light over the ledge or in the air,
  // strong at the bottom of a turn). Most of that torque turns his own body with the board
  // and he answers it from his balance, but the sudden part of it (a boil kicks the board,
  // he slams it onto a rail) shoves his centre of pressure before he can react.
  feetTorque(Treq) {
    const R = RIDER, f = Math.max(this.fn, 0), lim = this.limits(), fe = Math.max(f, 30);
    const T = { x: clamp(Treq.x, -lim.roll, lim.roll), z: clamp(Treq.z, -lim.pitch, lim.pitch) };
    if (this.mode === 'stand') {
      const qx = -R.kq * T.z / fe, qz = R.kq * T.x / fe, k = this._qk || 0;
      this._qf = this._qf || { x: qx, z: qz };
      this.jolt = { x: qx - this._qf.x, z: qz - this._qf.z };
      this._qf.x += (qx - this._qf.x) * k; this._qf.z += (qz - this._qf.z) * k;
    }
    return T;
  }

  // how much torque the feet (or hands) can put into the board right now (N·m)
  limits() {
    const R = RIDER, f = Math.max(0, this.fn);
    if (this.mode === 'pop') {
      const u = this.t / this.popDur, s = u < 0.35 ? 0.5 : u < 0.65 ? (this.tow ? 0.5 : 0.25) : 0.8;
      return { roll: R.leverMin + f * R.leverRoll * s, pitch: R.leverMin + f * R.leverPitch * s, yaw: 40 + 0.12 * f * s };
    }
    return { roll: R.leverMin + f * R.leverRoll, pitch: R.leverMin + f * R.leverPitch, yaw: 40 + 0.3 * f }; // yaw: twisting the board under his feet, limited by grip
  }

  // ---- whole-body pose ----
  // ctx: { lean, trim, gaze (board-local unit), up (world up in board local), tow, rope (local), paddle, paddlePh, duck }
  pose(dt, ctx) {
    this.poseAcc += dt;
    if (this.poseAcc < 1 / 60) return;
    const pdt = this.poseAcc; this.poseAcc = 0;
    if (this.mode === 'stand') this._standPose(ctx, 2, pdt);
    else if (this.mode === 'pop') this._popPose(ctx);
    else if (this.mode === 'prone' || this.mode === 'sled') this._pronePose(ctx);
    else if (this.mode === 'sit') this._sitPose(ctx);
    else if (this.mode === 'seat') this._seatPose(ctx);
    else if (this.mode === 'wipe') this._wipePose(ctx);
    this._smoothJoints(pdt);
  }

  // What's drawn (and recorded for replays) is the solved pose smoothed a little while he's
  // standing. The balance physics lets his COM, seen from the deck, jump for a step or two when a
  // planing board skims off the 3 m water grid and its frame swings; drawn raw, his knees snapped
  // bent and straight several times a second. Real moves (turns, pumping, soaking up a bump) are
  // slower than this and come through. Drawing only: the physics and its balance checks use the
  // pose as solved.
  _smoothJoints(pdt) {
    const raw = this._rawJoints(), vis = this._vis;
    if (!vis || this.mode !== 'stand' || this._visMode !== 'stand') { this._vis = raw; this._visMode = this.mode; return; }
    const k = 1 - Math.exp(-pdt / 0.09);
    for (const n in raw) { if (vis[n].distanceToSquared(raw[n]) > 1) vis[n].copy(raw[n]); else vis[n].lerp(raw[n], k); }
  }

  _footTasks(tasks, w = 30) {
    const R = RIDER;
    const ax = (x) => [x, this.deck(x) + 0.075, R.footZ];
    tasks.push({ kind: 'pos', node: NODE.ankleL, local: [0, 0, 0], target: ax(this.xf), w, id: 'fL' });
    tasks.push({ kind: 'pos', node: NODE.ankleR, local: [0, 0, 0], target: ax(this.xb), w, id: 'fR' });
    tasks.push({ kind: 'dir', node: NODE.ankleL, local: [0, 1, 0], target: [0, 1, 0], w: 8 });
    tasks.push({ kind: 'dir', node: NODE.ankleR, local: [0, 1, 0], target: [0, 1, 0], w: 8 });
    tasks.push({ kind: 'dir', node: NODE.ankleL, local: [0, 0, 1], target: [0.26, 0, 0.966], w: 3 });
    tasks.push({ kind: 'dir', node: NODE.ankleR, local: [0, 0, 1], target: [0.05, 0, 0.999], w: 3 });
  }

  _headTasks(tasks, ctx, w = 0.8) {
    const g = ctx.gaze || new V3(1, 0, 0), u = ctx.up || new V3(0, 1, 0);
    tasks.push({ kind: 'dir', node: NODE.neck, local: [0, 0, 1], target: [g.x, g.y, g.z], w });
    tasks.push({ kind: 'dir', node: NODE.neck, local: [0, 1, 0], target: [u.x, u.y, u.z], w: w * 0.8, id: 'level' });
  }

  _setPref(vals, muDefault = 0.02) {
    this.pref.fill(0); this.mu.fill(muDefault);
    for (let j = 0; j < 6; j++) this.mu[j] = 0;
    for (const [name, k, val, mu] of vals) { this.pref[v(name, k)] = val; if (mu !== undefined) this.mu[v(name, k)] = mu; }
  }

  _standPose(ctx, iters, pdt = 1 / 60) {
    const c = this.c, h = c.y - this.deck(c.x), tasks = [];
    this._footTasks(tasks);
    tasks.push({ kind: 'com', target: [c.x, c.y, c.z], w: 8, id: 'com' });
    // spine along the leg line (CoP -> COM), bent forward more the deeper he crouches;
    // arms and trunk swing with what his reflexes are doing
    const ax = c.x - this.cop.x, az = c.z - this.cop.z, L = Math.hypot(ax, h, az) || 1;
    const flex = 0.25 + 0.9 * clamp(0.8 - h, 0, 0.35);
    const sd = new V3(ax / L, h / L, az / L); sd.z += Math.sin(flex); sd.x -= 0.03 * this.aHip.x; sd.z -= 0.03 * this.aHip.z; sd.normalize();
    tasks.push({ kind: 'dir', node: NODE.spine, local: [0, 1, 0], target: [sd.x, sd.y, sd.z], w: 1.2 });
    tasks.push({ kind: 'dir', node: NODE.pelvis, local: [0, 0, 1], target: [0.34, 0, 0.94], w: 0.8 });
    this._headTasks(tasks, ctx);
    const hx = this.aHip.x, hz = this.aHip.z, lean = ctx.lean || 0;
    this._setPref([
      ['kneeL', 0, 0.9], ['kneeR', 0, 0.9], ['hipL', 0, 0.6], ['hipR', 0, 0.6], ['ankleL', 0, 0.35], ['ankleR', 0, 0.35], ['spine', 0, flex],
      // lead arm reaches toward the nose and the direction of the turn; trailing arm back and out
      ['shL', 0, 0.45 + 0.35 * lean + 0.06 * hz, 0.3], ['shL', 1, 1.15 - 0.08 * hx + 0.1 * Math.abs(hz), 0.3], ['elL', 0, 0.5, 0.3],
      ['shR', 0, -0.25 + 0.2 * lean - 0.06 * hz, 0.3], ['shR', 1, 0.85 + 0.08 * hx + 0.1 * Math.abs(hz), 0.3], ['elR', 0, 0.6, 0.3],
      ['neck', 2, 0.9],
    ]);
    if (ctx.tow && ctx.rope) {
      // both hands on the handle, out toward the rope
      const r = ctx.rope.clone(); r.y = 0; if (r.lengthSq() < 1) r.set(1, 0, 0); r.normalize();
      const hd = [c.x + 0.5 * r.x, c.y + 0.3, c.z + 0.5 * r.z + 0.2];
      tasks.push({ kind: 'pos', node: NODE.elL, local: [0, -0.34, 0], target: hd, w: 1 });
      tasks.push({ kind: 'pos', node: NODE.elR, local: [0, -0.34, 0], target: [hd[0] - 0.08, hd[1], hd[2] - 0.04], w: 1 });
    }
    this.sk.solve(tasks, this.pref, this.mu, iters);
    // before calling it beyond reach, make sure it isn't just the solver stuck in an awkward
    // pose: try harder, then from a neutral stance
    const bad = () => { const e = this.sk.taskErr; return Math.hypot(e.com[0], e.com[2]) > 0.05 || Math.hypot(...e.fL) + Math.hypot(...e.fR) > 0.05; };
    if (bad()) {
      this.sk.solve(tasks, this.pref, this.mu, 6);
      if (bad()) {
        const keep = this.sk.th.slice(), errKeep = this.sk.err;
        this.sk.th.set(this.pref.subarray(6), 6); this.sk.th[0] = c.x; this.sk.th[1] = c.y - 0.1; this.sk.th[2] = c.z; this.sk.th[3] = this.sk.th[4] = this.sk.th[5] = 0;
        this.sk.solve(tasks, this.pref, this.mu, 12);
        if (this.sk.err > errKeep) { this.sk.th.set(keep); this.sk.solve(tasks, this.pref, this.mu, 1); }
      }
    }
    this._feasibility(pdt);
  }

  // can a human body, feet on the deck and every joint within its range, put its COM there?
  _feasibility(pdt) {
    const e = this.sk.taskErr, ec = e.com, eh = Math.hypot(ec[0], ec[2]), ef = Math.hypot(...e.fL) + Math.hypot(...e.fR);
    // vestibular: when the neck can't keep the head level, balance suffers
    const lv = e.level ? Math.hypot(...e.level) : 0;
    this.quality = 1 - 0.55 * sstep(0.45, 1.1, lv);
    this.ikErr = { com: eh, feet: ef, up: -ec[1] };
    const bad = eh > 0.08 || ef > 0.08;
    this.badT = bad && this.t > 0.25 ? this.badT + pdt : 0;
    this.highT = ec[1] < -0.06 ? this.highT + pdt : 0;
    if (this.badT > 0.15 && !this.fault) {
      const c = this.c, dx = c.x - this.mid, dz = c.z, side = Math.abs(dz) > Math.abs(dx) * 1.4;
      this.fault = side ? (dz > 0 ? 'Lost balance — fell over his toes' : 'Lost balance — fell back off his heels') : dx > 0 ? 'Pitched over the nose' : 'Thrown off the back';
    }
    if (this.highT > 0.12 && !this.fault) this.fault = 'Feet came off the board — free fall down the face';
    if ((this.ell ?? 1) < 0.42 && !this.fault) this.fault = 'Legs buckled — bad landing'; // squashed past a full squat
  }

  _popPose(ctx) {
    const u = this.t / this.popDur, c = this.c, d = this.deck(0), tasks = [];
    const e = sstep(0.15, 0.85, u);
    // root turns from lying along the board to standing across it
    const up = new V3(1, 0.05, 0).lerp(new V3(0, 1, 0), e).normalize(), fr = new V3(0, -1, 0).lerp(new V3(0.34, 0, 0.94), e).normalize();
    tasks.push({ kind: 'dir', node: NODE.pelvis, local: [0, 1, 0], target: [up.x, up.y, up.z], w: 2 });
    tasks.push({ kind: 'dir', node: NODE.pelvis, local: [0, 0, 1], target: [fr.x, fr.y, fr.z], w: 2 });
    tasks.push({ kind: 'com', target: [c.x, c.y, c.z], w: 5, id: 'com' });
    if (this.tow) {
      const hd = [c.x + 0.55, c.y + 0.1, c.z + 0.15];
      tasks.push({ kind: 'pos', node: NODE.elL, local: [0, -0.34, 0], target: hd, w: 3 });
      tasks.push({ kind: 'pos', node: NODE.elR, local: [0, -0.34, 0], target: [hd[0] - 0.06, hd[1], hd[2] - 0.05], w: 3 });
    } else if (u < 0.6) { // hands pressing on the rails beside the chest
      tasks.push({ kind: 'pos', node: NODE.elL, local: [0, -0.34, 0], target: [0.2, d + 0.02, 0.24], w: 4 });
      tasks.push({ kind: 'pos', node: NODE.elR, local: [0, -0.34, 0], target: [0.2, d + 0.02, -0.24], w: 4 });
    }
    if (u < 0.3) {
      tasks.push({ kind: 'pos', node: NODE.ankleL, local: [0, 0, 0], target: [-1.2, d + 0.09, 0.1], w: 3 });
      tasks.push({ kind: 'pos', node: NODE.ankleR, local: [0, 0, 0], target: [-1.2, d + 0.09, -0.1], w: 3 });
    } else if (u < 0.7) { // legs swing through under him, feet off the deck
      const s = sstep(0.3, 0.7, u), lift = Math.sin(s * Math.PI) * 0.22;
      tasks.push({ kind: 'pos', node: NODE.ankleL, local: [0, 0, 0], target: [-1.2 + (this.xf + 1.2) * s, d + 0.09 + lift, 0.1 + (RIDER.footZ - 0.1) * s], w: 3 });
      tasks.push({ kind: 'pos', node: NODE.ankleR, local: [0, 0, 0], target: [-1.2 + (this.xb + 1.2) * s, d + 0.09 + lift, -0.1 + (RIDER.footZ + 0.1) * s], w: 3 });
    } else this._footTasks(tasks, 8);
    this._headTasks(tasks, ctx, 0.6);
    this._setPref([['kneeL', 0, 1.6 * Math.sin(Math.PI * clamp(u, 0, 1)) + 0.3], ['kneeR', 0, 1.6 * Math.sin(Math.PI * clamp(u, 0, 1)) + 0.3], ['hipL', 0, 1.2 * e], ['hipR', 0, 1.2 * e], ['spine', 0, 0.5], ['elL', 0, 0.5 * (1 - e)], ['elR', 0, 0.5 * (1 - e)]], 0.04);
    this.sk.solve(tasks, this.pref, this.mu, 3);
  }

  _pronePose(ctx) {
    const d = this.deck(0), tasks = [];
    tasks.push({ kind: 'pos', node: NODE.pelvis, local: [0, 0, 0], target: [-0.38, d + 0.12, 0], w: 4 });
    tasks.push({ kind: 'dir', node: NODE.pelvis, local: [0, 1, 0], target: [1, 0.04, 0], w: 3 });
    tasks.push({ kind: 'dir', node: NODE.pelvis, local: [0, 0, 1], target: [0, -1, 0], w: 3 });
    const arch = ctx.duck ? 0.7 : 0.22;
    tasks.push({ kind: 'dir', node: NODE.spine, local: [0, 1, 0], target: [Math.cos(arch), Math.sin(arch), 0], w: 1.5 });
    tasks.push({ kind: 'dir', node: NODE.neck, local: [0, 0, 1], target: [0.96, 0.25, 0], w: 0.8 }); // looking ahead
    tasks.push({ kind: 'pos', node: NODE.ankleL, local: [0, 0, 0], target: [-1.3, d + 0.1, 0.11], w: 2 });
    tasks.push({ kind: 'pos', node: NODE.ankleR, local: [0, 0, 0], target: [-1.3, d + 0.1, -0.11], w: 2 });
    const hand = (side, ph) => {
      if (ctx.duck) return [0.75, d + 0.04, 0.2 * side];
      if (ctx.paddle) { const pull = Math.sin(ph) > 0; return [0.35 + 0.5 * Math.cos(ph), pull ? d - 0.28 * Math.sin(ph) : d + 0.15 * -Math.sin(ph) + 0.05, 0.34 * side]; }
      return [0.25, d + 0.02, 0.25 * side];
    };
    tasks.push({ kind: 'pos', node: NODE.elL, local: [0, -0.34, 0], target: hand(1, ctx.paddlePh || 0), w: 2 });
    tasks.push({ kind: 'pos', node: NODE.elR, local: [0, -0.34, 0], target: hand(-1, (ctx.paddlePh || 0) + Math.PI), w: 2 });
    this._setPref([['ankleL', 0, -0.7], ['ankleR', 0, -0.7], ['neck', 0, -0.5]], 0.03);
    this.sk.solve(tasks, this.pref, this.mu, 3);
  }

  _sitPose(ctx) { // waiting in the lineup: straddling the board, facing the nose, legs in the water
    const d = this.deck(-0.2), tasks = [], w = Math.sin(this.t * 0.9) * 0.03;
    tasks.push({ kind: 'pos', node: NODE.pelvis, local: [0, 0, 0], target: [-0.2, d + 0.1, 0], w: 4 });
    tasks.push({ kind: 'dir', node: NODE.pelvis, local: [0, 1, 0], target: [0, 1, 0], w: 2 });
    tasks.push({ kind: 'dir', node: NODE.pelvis, local: [0, 0, 1], target: [1, 0, 0], w: 3 });
    tasks.push({ kind: 'dir', node: NODE.spine, local: [0, 1, 0], target: [0.15 + w, 1, 0], w: 1 });
    tasks.push({ kind: 'pos', node: NODE.ankleL, local: [0, 0, 0], target: [0.0, -0.4, 0.36], w: 2 });
    tasks.push({ kind: 'pos', node: NODE.ankleR, local: [0, 0, 0], target: [0.05, -0.4, -0.36], w: 2 });
    tasks.push({ kind: 'pos', node: NODE.elL, local: [0, -0.34, 0], target: [0.15, d + 0.02, 0.22], w: 1.5 });
    tasks.push({ kind: 'pos', node: NODE.elR, local: [0, -0.34, 0], target: [0.15, d + 0.02, -0.22], w: 1.5 });
    this._headTasks(tasks, ctx, 0.6);
    this._setPref([['kneeL', 0, 1.2], ['kneeR', 0, 1.2]], 0.03);
    this.sk.solve(tasks, this.pref, this.mu, 3);
  }

  _seatPose() { // doubled up behind the driver (ski frame: +x bow), hands on the driver's vest
    const tasks = [], w = Math.sin(this.t * 1.3) * 0.02;
    tasks.push({ kind: 'pos', node: NODE.pelvis, local: [0, 0, 0], target: [0, 0.2, 0], w: 4 });
    tasks.push({ kind: 'dir', node: NODE.pelvis, local: [0, 0, 1], target: [1, 0, 0], w: 3 });
    tasks.push({ kind: 'dir', node: NODE.pelvis, local: [0, 1, 0], target: [0, 1, 0], w: 2 });
    tasks.push({ kind: 'dir', node: NODE.spine, local: [0, 1, 0], target: [0.2 + w, 1, 0], w: 1 });
    tasks.push({ kind: 'pos', node: NODE.ankleL, local: [0, 0, 0], target: [0.25, -0.08, 0.42], w: 2 });
    tasks.push({ kind: 'pos', node: NODE.ankleR, local: [0, 0, 0], target: [0.25, -0.08, -0.42], w: 2 });
    tasks.push({ kind: 'pos', node: NODE.elL, local: [0, -0.34, 0], target: [0.55, 0.62, 0.17], w: 2 });
    tasks.push({ kind: 'pos', node: NODE.elR, local: [0, -0.34, 0], target: [0.55, 0.62, -0.17], w: 2 });
    tasks.push({ kind: 'dir', node: NODE.neck, local: [0, 0, 1], target: [1, 0, 0.1], w: 0.5 });
    this._setPref([['kneeL', 0, 1.6], ['kneeR', 0, 1.6], ['hipL', 0, 1.4], ['hipR', 0, 1.4]], 0.03);
    this.sk.solve(tasks, this.pref, this.mu, 3);
  }

  _wipePose() { // tumbling: no contacts; limbs thrown about, but only as far as joints go
    const t = this.t, s = (a, f, p) => a * Math.sin(t * f + p), tasks = [{ kind: 'com', target: [0, 0, 0], w: 4, id: 'com' }];
    this._setPref([
      ['shL', 1, 1.6 + s(1, 5.1, 0)], ['shR', 1, 1.5 + s(1, 4.3, 1)], ['shL', 0, s(1.2, 3.7, 2)], ['shR', 0, s(1.2, 4.9, 0.5)],
      ['elL', 0, 0.8 + s(0.6, 6, 0)], ['elR', 0, 0.8 + s(0.6, 5, 1)],
      ['hipL', 0, 0.8 + s(0.7, 3.1, 0)], ['hipR', 0, 0.6 + s(0.7, 3.9, 2)], ['hipL', 1, 0.3 + s(0.2, 2.3, 1)], ['hipR', 1, 0.3 + s(0.2, 2.9, 0)],
      ['kneeL', 0, 1.0 + s(0.6, 4.4, 0)], ['kneeR', 0, 0.9 + s(0.6, 3.6, 1)], ['spine', 0, 0.4 + s(0.5, 2.2, 0)], ['spine', 2, s(0.5, 1.7, 1)], ['neck', 0, s(0.5, 2.6, 0)],
    ], 0.6);
    this.sk.solve(tasks, this.pref, this.mu, 2);
  }

  // joint positions for drawing, in the frame the pose was solved in
  joints() {
    if (!this._vis) return this._rawJoints();
    const o = {}; for (const n in this._vis) o[n] = this._vis[n].clone(); return o;
  }
  _rawJoints() {
    const sk = this.sk, P = (i) => new V3(sk.P[i * 3], sk.P[i * 3 + 1], sk.P[i * 3 + 2]), pt = (n) => new V3(...sk.pt(n));
    return {
      pelvis: P(NODE.pelvis), chest: P(NODE.neck), head: pt('head'),
      hipL: P(NODE.hipL), kneeL: P(NODE.kneeL), ankleL: P(NODE.ankleL), toeL: pt('toeL'), heelL: pt('heelL'),
      hipR: P(NODE.hipR), kneeR: P(NODE.kneeR), ankleR: P(NODE.ankleR), toeR: pt('toeR'), heelR: pt('heelR'),
      shL: P(NODE.shL), elL: P(NODE.elL), hdL: pt('handL'), shR: P(NODE.shR), elR: P(NODE.elR), hdR: pt('handR'),
      spine: P(NODE.spine),
    };
  }
  com() { return new V3(...this.sk.com); }
}
