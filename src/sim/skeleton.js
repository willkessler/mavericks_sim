// Articulated rider skeleton: 13 joints, 34 degrees of freedom, every one with an
// anatomical axis and range. Knees, elbows and ankles are hinges (the knee gets a little
// tibial rotation, the ankle a little subtalar roll); hips and shoulders are balls; spine
// and neck bend, side-bend and twist. Segment masses are Winter's anthropometric fractions
// of an 80 kg, 1.8 m rider, so the whole-body centre of mass moves when the head, arms or
// torso move.
//
// Frame: the board's local frame (x nose, y deck normal, z right rail). At rest (all
// angles zero) the rider stands straight up facing +z (regular stance: chest toward the
// right rail), arms hanging, so the left side is +x (toward the nose).
//
// A damped-least-squares IK solver poses the skeleton to satisfy weighted tasks: points
// (feet on the deck, hands on the rails or rope), directions (sole flat, gaze level,
// torso along the support force), and the whole-body COM, while staying inside every
// joint limit. What it can't reach is reported as residual error: that is how the body's
// geometry, not a hand-tuned angle, decides when a lean or a crouch is beyond what a
// human can hold.

const D = Math.PI / 180;

// dof: [axis x, y, z, lo, hi]  (radians)
const NODES = [
  { name: 'pelvis', parent: -1, off: [0, 0, 0], dofs: [] }, // root: 6 free dofs (pos + yaw/pitch/roll)
  { name: 'hipL', parent: 0, off: [0.09, 0, 0], dofs: [[-1, 0, 0, -20 * D, 125 * D], [0, 0, 1, -25 * D, 50 * D], [0, 1, 0, -40 * D, 40 * D]] },
  { name: 'kneeL', parent: 1, off: [0, -0.44, 0], dofs: [[1, 0, 0, 0, 145 * D], [0, 1, 0, -20 * D, 20 * D]] },
  { name: 'ankleL', parent: 2, off: [0, -0.43, 0], dofs: [[-1, 0, 0, -45 * D, 35 * D], [0, 0, 1, -20 * D, 20 * D]] },
  { name: 'hipR', parent: 0, off: [-0.09, 0, 0], dofs: [[-1, 0, 0, -20 * D, 125 * D], [0, 0, -1, -25 * D, 50 * D], [0, -1, 0, -40 * D, 40 * D]] },
  { name: 'kneeR', parent: 4, off: [0, -0.44, 0], dofs: [[1, 0, 0, 0, 145 * D], [0, -1, 0, -20 * D, 20 * D]] },
  { name: 'ankleR', parent: 5, off: [0, -0.43, 0], dofs: [[-1, 0, 0, -45 * D, 35 * D], [0, 0, -1, -20 * D, 20 * D]] },
  { name: 'spine', parent: 0, off: [0, 0.1, 0], dofs: [[1, 0, 0, -30 * D, 85 * D], [0, 0, 1, -35 * D, 35 * D], [0, 1, 0, -45 * D, 45 * D]] },
  { name: 'neck', parent: 7, off: [0, 0.45, 0], dofs: [[1, 0, 0, -55 * D, 60 * D], [0, 0, 1, -40 * D, 40 * D], [0, 1, 0, -75 * D, 75 * D]] },
  { name: 'shL', parent: 7, off: [0.19, 0.4, 0], dofs: [[-1, 0, 0, -60 * D, 180 * D], [0, 0, 1, -30 * D, 170 * D], [0, 1, 0, -80 * D, 80 * D]] },
  { name: 'elL', parent: 9, off: [0, -0.3, 0], dofs: [[-1, 0, 0, 0, 150 * D]] },
  { name: 'shR', parent: 7, off: [-0.19, 0.4, 0], dofs: [[-1, 0, 0, -60 * D, 180 * D], [0, 0, -1, -30 * D, 170 * D], [0, -1, 0, -80 * D, 80 * D]] },
  { name: 'elR', parent: 11, off: [0, -0.3, 0], dofs: [[-1, 0, 0, 0, 150 * D]] },
];
export const NODE = Object.fromEntries(NODES.map((n, i) => [n.name, i]));

// segment masses (kg) and COM offsets in their node's frame
const SEGS = [
  [NODE.pelvis, [0, 0.03, 0], 11.4],
  [NODE.hipL, [0, -0.19, 0], 8.0], [NODE.kneeL, [0, -0.19, 0], 3.72], [NODE.ankleL, [0, -0.05, 0.06], 1.16],
  [NODE.hipR, [0, -0.19, 0], 8.0], [NODE.kneeR, [0, -0.19, 0], 3.72], [NODE.ankleR, [0, -0.05, 0.06], 1.16],
  [NODE.spine, [0, 0.22, 0.02], 28.4], [NODE.neck, [0, 0.13, 0.03], 6.5],
  [NODE.shL, [0, -0.14, 0], 2.24], [NODE.elL, [0, -0.17, 0], 1.76],
  [NODE.shR, [0, -0.14, 0], 2.24], [NODE.elR, [0, -0.17, 0], 1.76],
];
export const BODY_MASS = SEGS.reduce((s, x) => s + x[2], 0);

// points of interest, in their node's frame
export const PT = {
  soleL: [NODE.ankleL, [0, -0.075, 0.05]], soleR: [NODE.ankleR, [0, -0.075, 0.05]],
  heelL: [NODE.ankleL, [0, -0.075, -0.06]], heelR: [NODE.ankleR, [0, -0.075, -0.06]],
  toeL: [NODE.ankleL, [0, -0.07, 0.19]], toeR: [NODE.ankleR, [0, -0.07, 0.19]],
  handL: [NODE.elL, [0, -0.34, 0]], handR: [NODE.elR, [0, -0.34, 0]],
  head: [NODE.neck, [0, 0.12, 0.03]], chest: [NODE.spine, [0, 0.3, 0.06]],
  hipC: [NODE.pelvis, [0, 0, 0]], ankleL: [NODE.ankleL, [0, 0, 0]], ankleR: [NODE.ankleR, [0, 0, 0]],
};

// variable layout
const VAR0 = [];
let nv = 6;
for (const n of NODES) { VAR0.push(nv); nv += n.dofs.length; }
export const NV = nv; // 34
export const LO = new Float64Array(NV), HI = new Float64Array(NV);
LO.fill(-Math.PI); HI.fill(Math.PI); LO[0] = LO[1] = LO[2] = -10; HI[0] = HI[1] = HI[2] = 10;
NODES.forEach((n, i) => n.dofs.forEach((d, k) => { LO[VAR0[i] + k] = d[3]; HI[VAR0[i] + k] = d[4]; }));
/** index of a joint dof: v('kneeL', 0) */
export const v = (node, k = 0) => VAR0[NODE[node]] + k;

// ---- tiny quaternion helpers on plain arrays ----
function qmul(a, ai, b, bi, o, oi) {
  const ax = a[ai], ay = a[ai + 1], az = a[ai + 2], aw = a[ai + 3], bx = b[bi], by = b[bi + 1], bz = b[bi + 2], bw = b[bi + 3];
  o[oi] = aw * bx + ax * bw + ay * bz - az * by; o[oi + 1] = aw * by - ax * bz + ay * bw + az * bx;
  o[oi + 2] = aw * bz + ax * by - ay * bx + az * bw; o[oi + 3] = aw * bw - ax * bx - ay * by - az * bz;
}
function qrot(q, qi, x, y, z, o, oi) {
  const qx = q[qi], qy = q[qi + 1], qz = q[qi + 2], qw = q[qi + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  o[oi] = x + qw * tx + qy * tz - qz * ty; o[oi + 1] = y + qw * ty + qz * tx - qx * tz; o[oi + 2] = z + qw * tz + qx * ty - qy * tx;
}
const QA = new Float64Array(4), QB = new Float64Array(4);
function qaxis(x, y, z, a, o) { const s = Math.sin(a / 2); o[0] = x * s; o[1] = y * s; o[2] = z * s; o[3] = Math.cos(a / 2); }

export class Skeleton {
  constructor() {
    this.th = new Float64Array(NV);
    this.P = new Float64Array(NODES.length * 3); // node world positions
    this.Q = new Float64Array(NODES.length * 4); // node world orientations
    this.com = [0, 0, 0];
    this.th[1] = 0.95;
    // solver scratch
    this.J = null; this.r = null;
    this._A = new Float64Array(NV * NV); this._b = new Float64Array(NV); this._x = new Float64Array(NV);
    this._save = new Float64Array(NV); this._r0 = null; this._r1 = null;
    this.err = 0; this.taskErr = {};
    this.fk();
  }

  fk(th = this.th) {
    const P = this.P, Q = this.Q;
    // root
    P[0] = th[0]; P[1] = th[1]; P[2] = th[2];
    qaxis(0, 1, 0, th[3], QA); qaxis(1, 0, 0, th[4], QB); qmul(QA, 0, QB, 0, Q, 0);
    qaxis(0, 0, 1, th[5], QA); qmul(Q, 0, QA, 0, Q, 0);
    for (let i = 1; i < NODES.length; i++) {
      const n = NODES[i], p = n.parent;
      qrot(Q, p * 4, n.off[0], n.off[1], n.off[2], P, i * 3);
      P[i * 3] += P[p * 3]; P[i * 3 + 1] += P[p * 3 + 1]; P[i * 3 + 2] += P[p * 3 + 2];
      Q[i * 4] = Q[p * 4]; Q[i * 4 + 1] = Q[p * 4 + 1]; Q[i * 4 + 2] = Q[p * 4 + 2]; Q[i * 4 + 3] = Q[p * 4 + 3];
      const v0 = VAR0[i];
      for (let k = 0; k < n.dofs.length; k++) { const d = n.dofs[k]; qaxis(d[0], d[1], d[2], th[v0 + k], QA); qmul(Q, i * 4, QA, 0, Q, i * 4); }
    }
    // whole-body COM
    let cx = 0, cy = 0, cz = 0; const t = this._t || (this._t = [0, 0, 0]);
    for (const [ni, o, m] of SEGS) { qrot(Q, ni * 4, o[0], o[1], o[2], t, 0); cx += m * (P[ni * 3] + t[0]); cy += m * (P[ni * 3 + 1] + t[1]); cz += m * (P[ni * 3 + 2] + t[2]); }
    this.com[0] = cx / BODY_MASS; this.com[1] = cy / BODY_MASS; this.com[2] = cz / BODY_MASS;
  }

  point(ni, o, out = [0, 0, 0]) { qrot(this.Q, ni * 4, o[0], o[1], o[2], out, 0); out[0] += this.P[ni * 3]; out[1] += this.P[ni * 3 + 1]; out[2] += this.P[ni * 3 + 2]; return out; }
  axis(ni, x, y, z, out = [0, 0, 0]) { qrot(this.Q, ni * 4, x, y, z, out, 0); return out; }
  pt(name, out) { const p = PT[name]; return this.point(p[0], p[1], out); }

  // tasks: [{ kind:'pos'|'dir'|'com', node, local:[..], target:[..], w }]
  _residual(tasks, out) {
    let k = 0; const t = this._tt || (this._tt = [0, 0, 0]);
    for (const T of tasks) {
      if (T.kind === 'com') { t[0] = this.com[0]; t[1] = this.com[1]; t[2] = this.com[2]; }
      else if (T.kind === 'pos') this.point(T.node, T.local, t);
      else this.axis(T.node, T.local[0], T.local[1], T.local[2], t);
      const wx = T.wv ? T.wv[0] * T.w : T.w, wy = T.wv ? T.wv[1] * T.w : T.w, wz = T.wv ? T.wv[2] * T.w : T.w;
      out[k++] = (T.target[0] - t[0]) * wx; out[k++] = (T.target[1] - t[1]) * wy; out[k++] = (T.target[2] - t[2]) * wz;
    }
    return k;
  }

  // Damped least squares, numeric Jacobian, joint limits by projection.
  // pref: preferred posture (Float64Array NV), mu: its per-dof weight (Float64Array NV)
  solve(tasks, pref, mu, iters = 3, lambda = 0.03) {
    const m = tasks.length * 3, th = this.th, eps = 1e-4;
    if (!this._r0 || this._r0.length < m) { this._r0 = new Float64Array(m); this._r1 = new Float64Array(m); this.J = new Float64Array(m * NV); }
    const r0 = this._r0, r1 = this._r1, J = this.J, A = this._A, b = this._b, x = this._x;
    for (let it = 0; it < iters; it++) {
      this.fk(); this._residual(tasks, r0);
      for (let j = 0; j < NV; j++) {
        const s = th[j]; th[j] = s + eps; this.fk(); this._residual(tasks, r1); th[j] = s;
        for (let i = 0; i < m; i++) J[i * NV + j] = -(r1[i] - r0[i]) / eps; // d(model)/dθ (residual = target - model)
      }
      // A = JᵀJ + diag(mu) + λ²,  b = Jᵀ r + mu (pref - θ)
      for (let a = 0; a < NV; a++) {
        for (let c = a; c < NV; c++) { let s = 0; for (let i = 0; i < m; i++) s += J[i * NV + a] * J[i * NV + c]; A[a * NV + c] = s; A[c * NV + a] = s; }
        A[a * NV + a] += mu[a] + lambda * lambda;
        let s = 0; for (let i = 0; i < m; i++) s += J[i * NV + a] * r0[i]; b[a] = s + mu[a] * (pref[a] - th[a]);
      }
      if (!cholSolve(A, b, x, NV)) break;
      for (let j = 0; j < NV; j++) { let nvv = th[j] + clamp(x[j], -0.4, 0.4); th[j] = nvv < LO[j] ? LO[j] : nvv > HI[j] ? HI[j] : nvv; }
    }
    this.fk();
    // per-task residual (unweighted distance), for feasibility checks
    const t = [0, 0, 0]; let e = 0;
    for (const T of tasks) {
      if (T.kind === 'com') { t[0] = this.com[0]; t[1] = this.com[1]; t[2] = this.com[2]; }
      else if (T.kind === 'pos') this.point(T.node, T.local, t); else this.axis(T.node, T.local[0], T.local[1], T.local[2], t);
      const d = [T.target[0] - t[0], T.target[1] - t[1], T.target[2] - t[2]];
      if (T.id) this.taskErr[T.id] = d;
      e += Math.hypot(d[0], d[1], d[2]) * T.w;
    }
    this.err = e;
  }
}

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }

// in-place Cholesky solve of SPD A x = b (A is overwritten)
function cholSolve(A, b, x, n) {
  for (let j = 0; j < n; j++) {
    let s = A[j * n + j];
    for (let k = 0; k < j; k++) s -= A[j * n + k] * A[j * n + k];
    if (s <= 1e-12) return false;
    const d = Math.sqrt(s); A[j * n + j] = d;
    for (let i = j + 1; i < n; i++) { let t = A[i * n + j]; for (let k = 0; k < j; k++) t -= A[i * n + k] * A[j * n + k]; A[i * n + j] = t / d; }
  }
  for (let i = 0; i < n; i++) { let t = b[i]; for (let k = 0; k < i; k++) t -= A[i * n + k] * x[k]; x[i] = t / A[i * n + i]; }
  for (let i = n - 1; i >= 0; i--) { let t = x[i]; for (let k = i + 1; k < n; k++) t -= A[k * n + i] * x[k]; x[i] = t / A[i * n + i]; }
  return true;
}
