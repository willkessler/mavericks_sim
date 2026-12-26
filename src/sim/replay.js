// Greatest hits: ride recording and playback.
//
// A replay is two things: a snapshot of the wave solver taken a few seconds before the
// ride (sim/snapshot.js; the waves are re-simulated from it, so every camera works), and
// a recorded track of everything drawn on top: board, rider skeleton, leash, ski, the
// expert's phase (the director cuts on it) and the captions. The Recorder keeps the last
// minute of track rolling; when a good ride finishes, the clip and its snapshot become a hit.
import * as THREE from 'three';

const V3 = THREE.Vector3, Q = THREE.Quaternion;
export const FPS = 30;
export const PHASES = ['wait', 'towIn', 'turn', 'paddleIn', 'drop', 'bottomTurn', 'trim', 'exit', 'afterRide', 'onSki', 'wiped'];
export const STATES = ['prone', 'popping', 'standing', 'wiped'];
export const JOINTS = ['hipL', 'hipR', 'pelvis', 'spine', 'chest', 'head', 'shL', 'elL', 'hdL', 'shR', 'elR', 'hdR', 'kneeL', 'ankleL', 'heelL', 'toeL', 'kneeR', 'ankleR', 'heelR', 'toeR'];
const J0 = 53, FL = J0 + JOINTS.length * 3;
const ATTACH = [null, 'seat', 'sled'];

export class Recorder {
  constructor(keep = 75) { this.frames = []; this.events = []; this.keep = keep; this.next = -1e9; }

  capture(t, board, ski, expert) {
    if (t < this.next) return;
    this.next = t + 1 / FPS;
    const f = new Float32Array(FL), W = board.state === 'wiped' && board.wipe;
    f[0] = t; board.pos.toArray(f, 1); board.q.toArray(f, 4); board.vel.toArray(f, 8);
    f[11] = STATES.indexOf(board.state); f[12] = Math.max(0, ATTACH.indexOf(board.attach)); f[13] = board.carried ? 1 : 0;
    f[14] = board.input.tow ? 1 : 0; f[15] = board.ropeTaut ? 1 : 0; f[16] = board.lean || 0; f[17] = board.info && board.info.wet ? 1 : 0;
    (board.comLocal || new V3()).toArray(f, 18); (board.riderUp || new V3(0, 1, 0)).toArray(f, 21);
    if (W) { f[24] = 1; W.rider.toArray(f, 25); W.rq.toArray(f, 28); f[32] = W.reel ?? 1; f[33] = W.surfaced ? 1 : 0; }
    const { ankle, plug } = board.leashEnds(); ankle.toArray(f, 34); plug.toArray(f, 37);
    if (ski) { f[40] = ski.x; f[41] = ski.y; f[42] = ski.z; f[43] = ski.h; f[44] = ski.v; f[45] = ski.gx || 0; f[46] = ski.gz || 0; f[47] = ski.bank || 0; f[48] = ski.pitch || 0; }
    f[49] = expert ? PHASES.indexOf(expert.phase) : -1; f[50] = expert ? expert.phaseT : 0;
    f[51] = board.balance ? board.balance.roll : 0; f[52] = board.ropeDropped ? 1 : 0;
    const J = board.body.joints();
    JOINTS.forEach((n, i) => J[n].toArray(f, J0 + i * 3));
    this.frames.push(f);
    while (this.frames.length && this.frames[0][0] < t - this.keep) this.frames.shift();
  }

  // solver step changes (fast-forward), so a replay re-runs the solver with the same steps
  dtChange(t, dt) { (this.dts || (this.dts = [])).push([t, dt]); this.dtNow = dt; while (this.dts.length > 2 && this.dts[1][0] < t - 2 * this.keep) this.dts.shift(); }
  dtsFrom(t0) { const D = this.dts || [[0, 1 / 40]]; let i = 0; while (i < D.length - 1 && D[i + 1][0] <= t0) i++; return D.slice(i).map(([t, dt], k) => [k ? t : t0, dt]); }

  event(t, text, kind) { this.events.push({ t, text, kind }); while (this.events.length && this.events[0].t < t - this.keep) this.events.shift(); }

  clip(t0, t1) {
    return { frames: this.frames.filter((f) => f[0] >= t0 - 0.05 && f[0] <= t1 + 0.05), events: this.events.filter((e) => e.t >= t0 && e.t <= t1) };
  }
}

// How good a ride was, for ranking the hits: time on the wave, size of the wave, speed;
// a wipeout after a real ride still counts (big-wave highlight reels are half wipeouts)
// How good a ride was, for ranking the hit list: at Mavericks the size of the wave counts most,
// then how long he rode it; a wipeout counts a bit less than making it.
export function scoreRide(r) {
  return Math.pow(Math.max(1, r.faceFt), 1.6) * Math.sqrt(Math.max(0, r.dur)) * (r.how === 'wipeout' ? 0.85 : 1) / 100;
}

// Stats for the hit list, from the expert's ride record
export function rideMeta(r, extra = {}) {
  const right = r.dir ? r.dir > 0 : (r.dist || 0) >= 0;
  const m = {
    faceFt: Math.round((r.h || 0) * 3.281), dur: r.dur, mph: Math.round(r.maxSpd * 2.237), dir: right ? 'right' : 'left',
    tow: !!r.tow, how: r.how, ...extra,
  };
  m.score = scoreRide(m);
  return m;
}

// ---- playback: board/ski stand-ins with the interface the renderers and director read ----
export class ReplayView {
  constructor(hit) {
    this.hit = hit; this.frames = hit.frames; this.i = 0; this.ev = 0;
    const J = Object.fromEntries(JOINTS.map((n) => [n, new V3()]));
    const self = this;
    this.J = J;
    this.board = {
      pos: new V3(), q: new Q(), vel: new V3(), state: 'prone', attach: null, carried: false, input: { tow: false },
      ropeTaut: false, ropeDropped: false, lean: 0, info: { wet: true }, comLocal: new V3(), riderUp: new V3(0, 1, 0),
      balance: { roll: 0, pitch: 0 }, wipe: null, _wipe: { rider: new V3(), rq: new Q(), reel: 1, surfaced: false },
      _ankle: new V3(), _plug: new V3(),
      body: { joints: () => J },
      forward(o = new V3()) { return o.set(1, 0, 0).applyQuaternion(this.q); },
      up(o = new V3()) { return o.set(0, 1, 0).applyQuaternion(this.q); },
      right(o = new V3()) { return o.set(0, 0, 1).applyQuaternion(this.q); },
      speed() { return this.vel.length(); },
      leashEnds() { return { ankle: this._ankle.clone(), plug: this._plug.clone() }; },
    };
    this.ski = {
      x: 0, y: 0, z: 0, h: 0, v: 0, gx: 0, gz: 0, bank: 0, pitch: 0,
      fwd() { return { x: Math.sin(this.h), z: Math.cos(this.h) }; },
      point(back) { const f = this.fwd(); return { x: this.x - f.x * back, z: this.z - f.z * back }; },
    };
    this.expert = { enabled: true, phase: 'wait', phaseT: 0, ski: this.ski, mem: null };
    void self;
  }
  // solver step in force at time t, and when it next changes
  dtAt(t) {
    const D = this.hit.dts || [[this.t0, 1 / 40]]; let i = 0;
    while (i < D.length - 1 && D[i + 1][0] <= t + 1e-9) i++;
    return { dt: D[i][1], until: i < D.length - 1 ? D[i + 1][0] : Infinity };
  }
  // after a jump in time: captions resume from there (none of the skipped ones replayed)
  seekEvents(t) { const E = this.hit.events || []; this.ev = 0; while (this.ev < E.length && E[this.ev].t <= t) this.ev++; }
  get t0() { return this.frames[0][0]; }
  get t1() { return this.frames[this.frames.length - 1][0]; }

  // pose everything at time t; returns captions that came due since the last call
  at(t) {
    const F = this.frames; let i = Math.min(this.i, F.length - 2);
    while (i > 0 && F[i][0] > t) i--;
    while (i < F.length - 2 && F[i + 1][0] <= t) i++;
    this.i = i;
    const a = F[i], b = F[i + 1] || a, s = Math.max(0, Math.min(1, (t - a[0]) / Math.max(1e-6, b[0] - a[0])));
    const n = s < 0.5 ? a : b; // discrete things from the nearer frame
    const lerp = (k) => a[k] + (b[k] - a[k]) * s;
    const B = this.board;
    // a cut between frames (state change, pickup) must not be smeared
    const jump = a[11] !== b[11] || a[12] !== b[12] || a[24] !== b[24];
    const L = jump ? (k) => n[k] : lerp;
    B.pos.set(L(1), L(2), L(3)); B.vel.set(L(8), L(9), L(10));
    if (jump) B.q.fromArray(n, 4); else B.q.fromArray(a, 4).slerp(new Q().fromArray(b, 4), s);
    B.state = STATES[n[11]] || 'prone'; B.attach = ATTACH[n[12]]; B.carried = !!n[13]; B.input.tow = !!n[14]; B.ropeTaut = !!n[15];
    B.lean = L(16); B.info.wet = !!n[17]; B.comLocal.set(L(18), L(19), L(20)); B.riderUp.set(L(21), L(22), L(23)); B.balance.roll = L(51); B.ropeDropped = !!n[52];
    if (n[24]) {
      const W = B._wipe; W.rider.set(L(25), L(26), L(27));
      if (jump) W.rq.fromArray(n, 28); else W.rq.fromArray(a, 28).slerp(new Q().fromArray(b, 28), s);
      W.reel = L(32); W.surfaced = !!n[33]; B.wipe = W;
    } else B.wipe = null;
    B._ankle.set(L(34), L(35), L(36)); B._plug.set(L(37), L(38), L(39));
    const K = this.ski; K.x = lerp(40); K.y = lerp(41); K.z = lerp(42); K.v = lerp(44); K.gx = lerp(45); K.gz = lerp(46); K.bank = lerp(47); K.pitch = lerp(48);
    const dh = Math.atan2(Math.sin(b[43] - a[43]), Math.cos(b[43] - a[43])); K.h = a[43] + dh * s;
    this.expert.phase = PHASES[n[49]] || 'wait'; this.expert.phaseT = L(50);
    JOINTS.forEach((nm, j) => { const k = J0 + j * 3; this.J[nm].set(L(k), L(k + 1), L(k + 2)); });
    const out = [], E = this.hit.events;
    while (this.ev < E.length && E[this.ev].t <= t) out.push(E[this.ev++]);
    return out;
  }
}

// ---- bundling a clip (tools/make_hits.mjs writes, the page reads) ----
// frames -> int32 (1e-4 units), delta-coded along time per channel
export function packFrames(frames) {
  const n = frames.length, out = new Int32Array(n * FL + 1); out[0] = n;
  for (let c = 0; c < FL; c++) { let prev = 0; for (let i = 0; i < n; i++) { const q = Math.round(frames[i][c] * 1e4); out[1 + c * n + i] = q - prev; prev = q; } }
  return new Uint8Array(out.buffer);
}
export function unpackFrames(bytes) {
  const a = new Int32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), n = a[0];
  const frames = Array.from({ length: n }, () => new Float32Array(FL));
  for (let c = 0; c < FL; c++) { let q = 0; for (let i = 0; i < n; i++) { q += a[1 + c * n + i]; frames[i][c] = q / 1e4; } }
  return frames;
}
