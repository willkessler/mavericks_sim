// Shallow-water solver on a staggered grid (heights at cell centers, velocities on
// faces), in the style of Müller "Fast Water Simulation for Games Using Height Fields"
// (GDC 2008) — semi-Lagrangian velocity advection, upwind height flux. Nonlinear
// steepening over the reef produces bores; a steepness criterion flags breaking,
// which drives a roller-like dissipation, foam, and (in the renderer) the lip curl.
//
// Boundaries: offshore + side relaxation zones are driven by the analytic swell; an
// inshore sponge absorbs. All arrays are flat Float32Arrays, idx = i + j*NX.
import { G, DOMAIN, clamp, smoothstep, cellX, cellZ } from './config.js';
import { sampleFields } from './fields.js';

export class SWE {
  constructor(depth, swell, opts = {}) {
    const { NX, NZ, DX } = DOMAIN;
    this.nx = NX; this.nz = NZ; this.dx = DX;
    this.d = depth; this.swell = swell;
    this.opts = Object.assign({
      breakSteep: 0.45,    // front-face slope at which breaking starts
      breakFull: 0.8,
      breakDiffuse: 0.25,   // per-step eta smoothing in breaking cells
      breakDamp: 0.015,     // per-step velocity damping in breaking cells
      baseDiffuse: 0.004,
      slopeMax: 0.75,     // max broken-face slope (~37°)
      foamGen: 1.6, foamLife: 14,
      zoneIn: 26, zoneSide: 18, zoneShore: 26, cornerTaper: 20, capRatio: 0.75, relax: 0.2,
      dispersion: true, B: 1 / 15,
    }, opts);
    const N = NX * NZ;
    this.h = new Float32Array(N); this.eta = new Float32Array(N); this.etaPrev = new Float32Array(N);
    this.u = new Float32Array((NX + 1) * NZ); this.v = new Float32Array(NX * (NZ + 1));
    this.tu = new Float32Array(this.u.length); this.tv = new Float32Array(this.v.length);
    this.u0 = new Float32Array(this.u.length); this.v0 = new Float32Array(this.v.length);
    const M = Math.max(NX, NZ) + 2; this.ta = new Float64Array(M); this.tb = new Float64Array(M); this.tc = new Float64Array(M); this.tr = new Float64Array(M);
    this.fx = new Float32Array(this.u.length); this.fz = new Float32Array(this.v.length);
    this.foam = new Float32Array(N); this.tf = new Float32Array(N);
    this.brk = new Float32Array(N); this.steep = new Float32Array(N);
    this.uc = new Float32Array(N); this.vc = new Float32Array(N); // cell-center velocity
    this.su = new Float32Array(N); this.sv = new Float32Array(N); // surface velocity (see below)
    this.lap = new Float32Array(N);
    this.t = 0;
    this.stats = { maxEta: 0, breakingCells: 0 };
    this._buildZones();
    this.reset();
  }

  _buildZones() {
    const { nx, nz } = this, o = this.opts;
    const wT = new Float32Array(nx * nz), wR = new Float32Array(nx * nz), list = [];
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx;
      const fin = j >= nz - o.zoneIn ? (j - (nz - o.zoneIn) + 1) / o.zoneIn : 0;
      const fs = Math.max(i < o.zoneSide ? (o.zoneSide - i) / o.zoneSide : 0, i >= nx - o.zoneSide ? (i - (nx - o.zoneSide) + 1) / o.zoneSide : 0);
      const fsh = j < o.zoneShore ? (o.zoneShore - j) / o.zoneShore : 0;
      // near the inshore sponge the side zones absorb instead of forcing the swell in (forcing
      // right next to an absorbing band piles water into the inshore corners)
      const tp = Math.min(1, Math.max(0, (j - o.zoneShore) / o.cornerTaper));
      wR[k] = Math.max(fsh * fsh, fs * fs * (1 - tp) * (1 - tp));
      wT[k] = fsh > 0 ? 0 : Math.max(fin * fin, fs * fs * tp * tp);
      if (wT[k] > 0) list.push(k);
    }
    this.wT = wT; this.wR = wR;
    this.zoneCells = Int32Array.from(list);
    this.zE = new Float32Array(list.length); this.zU = new Float32Array(list.length); this.zV = new Float32Array(list.length);
    this.zoneIndexOf = new Int32Array(nx * nz).fill(-1);
    list.forEach((k, q) => (this.zoneIndexOf[k] = q));
    this.pre = this.swell.precompute(this.zoneCells);
  }

  rebuildSwell() { this.pre = this.swell.precompute(this.zoneCells); }

  reset(t = 0) {
    const { nx, nz } = this; this.t = t;
    const s = {};
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx;
      this.swell.sample(cellX(i), cellZ(j), t, s);
      const fade = 1 - this.wR[k];
      this.eta[k] = s.eta * fade; this.h[k] = this.d[k] + this.eta[k];
      this.uc[k] = s.u * fade; this.vc[k] = s.v * fade;
    }
    this.u.fill(0); this.v.fill(0);
    for (let j = 0; j < nz; j++) for (let i = 1; i < nx; i++) this.u[i + j * (nx + 1)] = 0.5 * (this.uc[i - 1 + j * nx] + this.uc[i + j * nx]);
    for (let j = 1; j < nz; j++) for (let i = 0; i < nx; i++) this.v[i + j * nx] = 0.5 * (this.vc[i + (j - 1) * nx] + this.vc[i + j * nx]);
    this.etaPrev.set(this.eta); this.foam.fill(0); this.brk.fill(0);
  }

  step(dt) {
    const { nx, nz, dx, h, d, eta, u, v, tu, tv, fx, fz } = this, o = this.opts;
    const nxu = nx + 1, inv = dt / dx;
    // The breaking/damping/relaxation constants are per step at the reference 1/40 s step;
    // other step lengths scale them so the waves behave the same (fast-forward runs 1/20 s).
    const fs = dt * 40, one = fs === 1;
    const brkKeep = one ? 0.93 : Math.pow(0.93, fs), damp = o.breakDamp * fs, relax = one ? o.relax : 1 - Math.pow(1 - o.relax, fs);
    this.etaPrev.set(eta);
    this.u0.set(u); this.v0.set(v);

    // 1) semi-Lagrangian advection of u (faces at (i, j+0.5) in cell units)
    for (let j = 0; j < nz; j++) {
      for (let i = 1; i < nx; i++) {
        const k = i + j * nxu, uu = u[k];
        const j0 = j, j1 = Math.min(j + 1, nz);
        const vv = 0.25 * (v[i - 1 + j0 * nx] + v[i + j0 * nx] + v[i - 1 + j1 * nx] + v[i + j1 * nx]);
        tu[k] = sampleU(u, nx, nz, i - uu * inv, j - vv * inv);
      }
    }
    // advect v (faces at (i+0.5, j))
    for (let j = 1; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const k = i + j * nx, vv = v[k];
        const i1 = Math.min(i + 1, nx);
        const uu = 0.25 * (u[i + (j - 1) * nxu] + u[i1 + (j - 1) * nxu] + u[i + j * nxu] + u[i1 + j * nxu]);
        tv[k] = sampleV(v, nx, nz, i - uu * inv, j - vv * inv);
      }
    }
    u.set(tu); v.set(tv);
    for (let j = 0; j < nz; j++) { u[j * nxu] = 0; u[nx + j * nxu] = 0; }
    for (let i = 0; i < nx; i++) { v[i] = 0; v[i + nz * nx] = 0; }

    // 2) upwind height fluxes + continuity
    for (let j = 0; j < nz; j++) for (let i = 1; i < nx; i++) {
      const k = i + j * nxu, uu = u[k];
      fx[k] = uu * (uu > 0 ? h[i - 1 + j * nx] : h[i + j * nx]);
    }
    for (let j = 1; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx, vv = v[k];
      fz[k] = vv * (vv > 0 ? h[i + (j - 1) * nx] : h[k]);
    }
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx;
      let hn = h[k] - inv * (fx[i + 1 + j * nxu] - fx[i + j * nxu] + fz[i + (j + 1) * nx] - fz[k]);
      if (hn < 0.05) hn = 0.05;
      h[k] = hn; eta[k] = hn - d[k];
    }

    // 3) pressure gradient
    const gi = G * inv, vmax = 0.45 * dx / dt;
    for (let j = 0; j < nz; j++) for (let i = 1; i < nx; i++) {
      const k = i + j * nxu;
      u[k] = clamp(u[k] - gi * (eta[i + j * nx] - eta[i - 1 + j * nx]), -vmax, vmax);
    }
    for (let j = 1; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx;
      v[k] = clamp(v[k] - gi * (eta[k] - eta[k - nx]), -vmax, vmax);
    }

    // 3b) Boussinesq dispersion (Madsen & Sørensen 1992, enhanced, B = 1/15):
    //   u_t - (B + 1/3) d² u_xxt = [SWE terms] + B g d² η_xxx   (and likewise v along z)
    // Solved as a tridiagonal system per row / column for the velocity increment. Without
    // this, shallow water steepens every swell into a bore long before it reaches the reef;
    // with it, swells keep their shape until the reef stands them up.
    if (o.dispersion) this._disperse(dt);

    // 4) cell-center velocity, steepness along propagation, breaking
    const { uc, vc, steep, brk, lap } = this;
    let maxEta = -1e9, nb = 0;
    const sdx = 1 / (2 * dx);
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx;
      uc[k] = 0.5 * (u[i + j * nxu] + u[i + 1 + j * nxu]);
      vc[k] = 0.5 * (v[k] + v[k + nx]);
    }
    for (let j = 1; j < nz - 1; j++) for (let i = 1; i < nx - 1; i++) {
      const k = i + j * nx, e = eta[k];
      const gx = (eta[k + 1] - eta[k - 1]) * sdx, gz = (eta[k + nx] - eta[k - nx]) * sdx;
      // propagation direction: flow direction under crests, otherwise default onshore
      let px = 0, pz = -1;
      const sp = Math.sqrt(uc[k] * uc[k] + vc[k] * vc[k]);
      if (e > 0.2 && sp > 0.3) { px = uc[k] / sp; pz = vc[k] / sp; }
      const s = -(gx * px + gz * pz); // >0 on the front face
      steep[k] = s;
      // Surface water velocity. The solver is depth-averaged, but near the crest of a
      // steepening wave the surface water speeds up toward the phase speed (breaking is
      // exactly when it reaches it). That's what picks up a surfer, and what throws the
      // lip. Blend toward c on the upper part of steep fronts.
      {
        const B = smoothstep(0.22, 0.62, s) * smoothstep(-0.3, 1.2, e);
        const c = Math.sqrt(G * Math.max(h[k], 0.1)), along = uc[k] * px + vc[k] * pz;
        const add = Math.max(0, 0.9 * c - along) * B;
        this.su[k] = uc[k] + px * add; this.sv[k] = vc[k] + pz * add;
      }
      // break on a steep front, or when the crest stands too tall for the depth (H/h ~ 0.8)
      const target = e > -0.5 ? Math.max(smoothstep(o.breakSteep, o.breakFull, s), s > 0.12 ? smoothstep(0.5, 0.68, e / d[k]) : 0) : 0;
      brk[k] = Math.max(target, brk[k] * brkKeep);
      if (brk[k] > 0.3) nb++;
      lap[k] = eta[k + 1] + eta[k - 1] + eta[k + nx] + eta[k - nx] - 4 * e;
      if (e > maxEta) maxEta = e;
    }
    // breaking dissipation (conservative Laplacian smoothing) + velocity damping
    for (let j = 1; j < nz - 1; j++) for (let i = 1; i < nx - 1; i++) {
      const k = i + j * nx, c = (o.baseDiffuse + o.breakDiffuse * brk[k]) * fs;
      h[k] += 0.25 * c * lap[k]; eta[k] = h[k] - d[k];
    }
    for (let j = 0; j < nz; j++) for (let i = 1; i < nx; i++) {
      const b = 0.5 * (brk[i - 1 + j * nx] + brk[i + j * nx]);
      if (b > 0) u[i + j * nxu] *= 1 - damp * b;
    }
    for (let j = 1; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx, b = 0.5 * (brk[k] + brk[k - nx]);
      if (b > 0) v[k] *= 1 - damp * b;
    }

    // 4b) slope limiter: a non-dispersive model steepens fronts into near-vertical
    // shocks. Real broken faces stay at a finite angle (turbulent roller), and the
    // board needs a face, not a step. Conservative mass redistribution, angle-of-repose
    // style, caps |∇η| at slopeMax.
    {
      const smax = o.slopeMax * dx, rel = Math.min(0.9, 0.45 * fs);
      for (let j = 1; j < nz - 1; j++) for (let i = 1; i < nx - 2; i++) {
        const k = i + j * nx, de = eta[k + 1] - eta[k], ex = Math.abs(de) - smax;
        if (ex > 0) { const m = 0.5 * ex * rel * Math.sign(de); h[k] += m; h[k + 1] -= m; eta[k] = h[k] - d[k]; eta[k + 1] = h[k + 1] - d[k + 1]; }
      }
      for (let j = 1; j < nz - 2; j++) for (let i = 1; i < nx - 1; i++) {
        const k = i + j * nx, de = eta[k + nx] - eta[k], ex = Math.abs(de) - smax;
        if (ex > 0) { const m = 0.5 * ex * rel * Math.sign(de); h[k] += m; h[k + nx] -= m; eta[k] = h[k] - d[k]; eta[k + nx] = h[k + nx] - d[k + nx]; }
      }
    }

    // 5) relaxation zones
    this.t += dt;
    this.swell.evalPrecomputed(this.pre, this.t, this.zE, this.zU, this.zV);
    const zc = this.zoneCells, a = relax;
    for (let q = 0; q < zc.length; q++) {
      const k = zc[q], w = this.wT[k] * a;
      const ht = d[k] + this.zE[q];
      h[k] += (ht - h[k]) * w; eta[k] = h[k] - d[k];
      const i = k % nx, j = (k / nx) | 0;
      if (i > 0) u[i + j * nxu] += (this.zU[q] - u[i + j * nxu]) * w;
      if (j > 0) v[k] += (this.zV[q] - v[k]) * w;
    }
    const wR = this.wR;
    for (let j = 0; j < o.zoneShore + o.cornerTaper; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx, w = wR[k] * a;
      if (!w) continue;
      h[k] += (d[k] - h[k]) * w; eta[k] = h[k] - d[k];
      u[i + j * nxu] *= 1 - w; v[k] *= 1 - w;
    }

    // 5b) saturation: a broken bore can't stand taller than ~0.75 x the depth; the excess
    // is lost to the roller/spray (keeps Mach stems and focused bores from running away)
    {
      const cap = o.capRatio, rr = Math.min(1, 12 * dt);
      for (let k = 0; k < nx * nz; k++) {
        const ex = eta[k] - cap * d[k];
        if (ex > 0 && d[k] > 1) { h[k] -= ex * rr; eta[k] = h[k] - d[k]; brk[k] = Math.max(brk[k], 0.8); }
      }
    }

    // 6) foam: advect, decay, generate
    const { foam, tf } = this, decay = Math.exp(-dt / o.foamLife);
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx;
      const f = sampleC(foam, nx, nz, i - uc[k] * inv, j - vc[k] * inv);
      tf[k] = Math.min(1.5, f * decay + o.foamGen * brk[k] * dt);
    }
    foam.set(tf);

    this.stats.maxEta = maxEta; this.stats.breakingCells = nb;
  }

  _disperse(dt) {
    const { nx, nz, dx, d, eta, u, v, u0, v0, brk } = this, o = this.opts;
    const B = o.B, alpha = B + 1 / 3, nxu = nx + 1, dx2 = dx * dx, dx3 = dx2 * dx;
    const { ta, tb, tc, tr } = this;
    // rows: u at faces i = 1..nx-1
    for (let j = 0; j < nz; j++) {
      const n = nx - 1;
      for (let q = 0; q < n; q++) {
        const i = q + 1, k = i + j * nxu, kl = i - 1 + j * nx, kr = i + j * nx;
        const dd = 0.5 * (d[kl] + d[kr]), off = 1 - Math.max(brk[kl], brk[kr]);
        const c = alpha * dd * dd / dx2 * off;
        ta[q] = -c; tb[q] = 1 + 2 * c; tc[q] = -c;
        let exx = 0;
        if (i >= 2 && i <= nx - 2) exx = (eta[kr + 1] - 3 * eta[kr] + 3 * eta[kl] - eta[kl - 1]) / dx3;
        tr[q] = (u[k] - u0[k]) + dt * B * G * dd * dd * exx * off;
      }
      thomas(ta, tb, tc, tr, n);
      for (let q = 0; q < n; q++) { const k = q + 1 + j * nxu; u[k] = u0[k] + tr[q]; }
    }
    // columns: v at faces j = 1..nz-1. All columns are solved together, sweeping row by
    // row (the same Thomas recurrences as thomas(), so identical results), so memory is
    // walked in order instead of striding down one column at a time.
    {
      const n = nz - 1, N2 = nx * n;
      if (!this.cb || this.cb.length !== N2) { this.cb = new Float64Array(N2); this.cr = new Float64Array(N2); this.cc = new Float64Array(N2); }
      const CB = this.cb, CR = this.cr, CC = this.cc, kE = dt * B * G;
      for (let q = 0; q < n; q++) {
        const j = q + 1, row = q * nx, has = j >= 2 && j <= nz - 2;
        for (let i = 0; i < nx; i++) {
          const k = i + j * nx, kb = k - nx;
          const dd = 0.5 * (d[kb] + d[k]), bk = brk[kb] > brk[k] ? brk[kb] : brk[k], off = 1 - bk;
          const c = alpha * dd * dd / dx2 * off;
          let ezz = 0;
          if (has) ezz = (eta[k + nx] - 3 * eta[k] + 3 * eta[kb] - eta[kb - nx]) / dx3;
          let b = 1 + 2 * c, r = (v[k] - v0[k]) + kE * dd * dd * ezz * off;
          if (q > 0) { const p = row - nx + i, m = -c / CB[p]; b -= m * CC[p]; r -= m * CR[p]; }
          CB[row + i] = b; CR[row + i] = r; CC[row + i] = -c;
        }
      }
      for (let i = 0, row = (n - 1) * nx; i < nx; i++) CR[row + i] /= CB[row + i];
      for (let q = n - 2; q >= 0; q--) { const row = q * nx; for (let i = 0; i < nx; i++) CR[row + i] = (CR[row + i] - CC[row + i] * CR[row + nx + i]) / CB[row + i]; }
      for (let q = 0; q < n; q++) { const row = q * nx, base = (q + 1) * nx; for (let i = 0; i < nx; i++) v[base + i] = v0[base + i] + CR[row + i]; }
    }
  }

  // Bilinear sample of cell-centered fields at world (x, z)
  sample(x, z, out = {}) { return sampleFields(this, x, z, out); }
}

// Thomas algorithm, in place: solution written into r
function thomas(a, b, c, r, n) {
  for (let i = 1; i < n; i++) { const m = a[i] / b[i - 1]; b[i] -= m * c[i - 1]; r[i] -= m * r[i - 1]; }
  r[n - 1] /= b[n - 1];
  for (let i = n - 2; i >= 0; i--) r[i] = (r[i] - c[i] * r[i + 1]) / b[i];
}

// u grid: (nx+1) x nz, sample at (fi, fj) in u-index space
function sampleU(u, nx, nz, fi, fj) {
  fi = clamp(fi, 0, nx - 0.001); fj = clamp(fj, 0, nz - 1.001);
  const i = fi | 0, j = fj | 0, tx = fi - i, tz = fj - j, w = nx + 1, k = i + j * w;
  return (u[k] * (1 - tx) + u[k + 1] * tx) * (1 - tz) + (u[k + w] * (1 - tx) + u[k + w + 1] * tx) * tz;
}
function sampleV(v, nx, nz, fi, fj) {
  fi = clamp(fi, 0, nx - 1.001); fj = clamp(fj, 0, nz - 0.001);
  const i = fi | 0, j = fj | 0, tx = fi - i, tz = fj - j, k = i + j * nx;
  return (v[k] * (1 - tx) + v[k + 1] * tx) * (1 - tz) + (v[k + nx] * (1 - tx) + v[k + nx + 1] * tx) * tz;
}
function sampleC(c, nx, nz, fi, fj) {
  fi = clamp(fi, 0, nx - 1.001); fj = clamp(fj, 0, nz - 1.001);
  const i = fi | 0, j = fj | 0, tx = fi - i, tz = fj - j, k = i + j * nx;
  return (c[k] * (1 - tx) + c[k + 1] * tx) * (1 - tz) + (c[k + nx] * (1 - tx) + c[k + nx + 1] * tx) * tz;
}
