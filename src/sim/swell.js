// Spectral wavemaker. A handful of long-period components with slightly different
// periods and directions; their beating produces irregular *sets* and lulls with no
// scripting. Phases are propagated over the regional slope (baseDepth) with Snell's
// law + Green's-law shoaling so the analytic field can drive boundary zones and the
// far-field ocean consistently.
//
// Note: the interior solver is non-dispersive shallow water, so the analytic field
// uses c = sqrt(g h) to stay consistent with it.
import { G, DOMAIN, mulberry32, cellZ } from './config.js';
import { baseDepth } from './bathymetry.js';

// Wavenumber for frequency w in depth d. Must match the interior solver: with dispersion on,
// the Madsen–Sørensen relation w² = g d k² (1 + B(kd)²) / (1 + (B+1/3)(kd)²).
export const DISPERSIVE = { on: true, B: 1 / 15 };
export function waveK(w, d) {
  if (!DISPERSIVE.on) return w / Math.sqrt(G * d);
  const B = DISPERSIVE.B, A = B + 1 / 3;
  let k = w / Math.sqrt(G * d);
  for (let it = 0; it < 30; it++) {
    const kd2 = k * k * d * d, f = G * d * k * k * (1 + B * kd2) / (1 + A * kd2) - w * w;
    const h = 1e-6 * k, kd2b = (k + h) * (k + h) * d * d, f2 = G * d * (k + h) * (k + h) * (1 + B * kd2b) / (1 + A * kd2b) - w * w;
    const dk = f / ((f2 - f) / h); k -= dk; if (Math.abs(dk) < 1e-9 * k) break;
  }
  return k;
}

export class Swell {
  constructor(opts = {}) {
    this.params = Object.assign({
      seed: 3,
      setAmp: 5.2,      // m, approx crest amplitude of a big set at the offshore boundary
      period: 17,       // s, peak period
      dirDeg: -15,      // deg relative to the frame bearing (110°); negative = crests angled so the reef peels right
      spreadDeg: 16,
      n: 12,
    }, opts);
    this.build();
  }

  build() {
    const p = this.params, rnd = mulberry32(p.seed);
    const { NZ, LZ } = DOMAIN;
    const zTop = LZ / 2, dTop = baseDepth(zTop);
    this.zTop = zTop;
    this.comps = [];
    // explicit components (e.g. from a real buoy spectrum) override the synthetic spectrum
    const list = p.components && p.components.length ? p.components
      : Array.from({ length: p.n }, (_, c) => ({ T: p.period * (0.9 + 0.2 * (c + 0.3 * (rnd() - 0.5)) / (p.n - 1)), dirDeg: p.dirDeg + p.spreadDeg * (rnd() * 2 - 1), a: (p.setAmp / p.n) * 1.3 * (0.75 + 0.5 * rnd()) }));
    for (const C of list) {
      const T = C.T;
      const w = (2 * Math.PI) / T;
      const th = (C.dirDeg * Math.PI) / 180;
      const kTop = waveK(w, dTop);
      const kx = kTop * Math.sin(th);
      const a = C.a * (p.scale ?? 1);
      // Integrate phase along z for each row (cell centers), top -> bottom
      const phiZ = new Float32Array(NZ), kzRow = new Float32Array(NZ);
      let phi = 0, zPrev = zTop, kzPrev = Math.sqrt(Math.max(kTop * kTop - kx * kx, 1e-8));
      for (let j = NZ - 1; j >= 0; j--) {
        const z = cellZ(j), k = waveK(w, baseDepth(z));
        const kz = Math.sqrt(Math.max(k * k - kx * kx, 1e-8));
        phi += 0.5 * (kz + kzPrev) * (zPrev - z);
        phiZ[j] = phi; kzRow[j] = kz; zPrev = z; kzPrev = kz;
      }
      this.comps.push({ T, w, th, kx, a, phase0: rnd() * Math.PI * 2, phiZ, kzRow, kTop, kzTop: Math.sqrt(Math.max(kTop * kTop - kx * kx, 1e-8)) });
    }
    this.dTop = dTop;
  }

  // Phase of component c at (x, z) excluding time; extrapolates outside the domain.
  _phase(c, x, z) {
    const { NZ, DX, LZ } = DOMAIN;
    let phiZ;
    if (z >= this.zTop) phiZ = -(z - this.zTop) * c.kzTop;
    else {
      const fj = (z + LZ / 2) / DX - 0.5;
      if (fj <= 0) phiZ = c.phiZ[0] + (cellZ(0) - z) * c.kzRow[0];
      else if (fj >= NZ - 1) phiZ = c.phiZ[NZ - 1] + (cellZ(NZ - 1) - z) * c.kzRow[NZ - 1];
      else { const j0 = fj | 0, t = fj - j0; phiZ = c.phiZ[j0] * (1 - t) + c.phiZ[j0 + 1] * t; }
    }
    return c.kx * x + phiZ + c.phase0;
  }

  // Analytic surface elevation + depth-averaged velocity over the regional slope.
  // shoreFade: fade amplitude inshore of the domain (waves have broken there).
  sample(x, z, t, out = {}) {
    const d = baseDepth(Math.max(Math.min(z, this.zTop), -DOMAIN.LZ / 2));
    const shoal = Math.pow(this.dTop / d, 0.25);
    let eta = 0, u = 0, v = 0;
    for (const c of this.comps) {
      const e = c.a * shoal * Math.cos(this._phase(c, x, z) - c.w * t);
      const k = waveK(c.w, d), cs = c.w / (k * d);
      const kz = Math.sqrt(Math.max(k * k - c.kx * c.kx, 1e-8));
      eta += e;
      u += e * cs * (c.kx / k);
      v += e * cs * (-kz / k);
    }
    out.eta = eta; out.u = u; out.v = v;
    return out;
  }

  // Precompute cos/sin of the spatial phase for a list of cells, so per-step targets
  // are just multiply-adds: cos(A - wt) = cosA cos wt + sinA sin wt
  precompute(cells /* Int32Array of cell indices */) {
    const { NX } = DOMAIN, nc = this.comps.length, n = cells.length;
    const cosA = new Float32Array(n * nc), sinA = new Float32Array(n * nc);
    const ampE = new Float32Array(n * nc), ampU = new Float32Array(n * nc), ampV = new Float32Array(n * nc);
    for (let q = 0; q < n; q++) {
      const idx = cells[q], i = idx % NX, j = (idx / NX) | 0;
      const x = -DOMAIN.W / 2 + (i + 0.5) * DOMAIN.DX, z = cellZ(j);
      const d = baseDepth(z), shoal = Math.pow(this.dTop / d, 0.25);
      for (let ci = 0; ci < nc; ci++) {
        const c = this.comps[ci], A = this._phase(c, x, z);
        const k = waveK(c.w, d), cs = c.w / (k * d), kz = Math.sqrt(Math.max(k * k - c.kx * c.kx, 1e-8));
        const o = q * nc + ci;
        cosA[o] = Math.cos(A); sinA[o] = Math.sin(A);
        ampE[o] = c.a * shoal; ampU[o] = c.a * shoal * cs * (c.kx / k); ampV[o] = -c.a * shoal * cs * (kz / k);
      }
    }
    return { cells, nc, cosA, sinA, ampE, ampU, ampV };
  }

  evalPrecomputed(pre, t, outE, outU, outV) {
    const { nc, cosA, sinA, ampE, ampU, ampV, cells } = pre;
    const cw = new Float32Array(nc), sw = new Float32Array(nc);
    for (let ci = 0; ci < nc; ci++) { cw[ci] = Math.cos(this.comps[ci].w * t); sw[ci] = Math.sin(this.comps[ci].w * t); }
    for (let q = 0, n = cells.length; q < n; q++) {
      let e = 0, u = 0, v = 0;
      for (let ci = 0, o = q * nc; ci < nc; ci++, o++) {
        const cph = cosA[o] * cw[ci] + sinA[o] * sw[ci];
        e += ampE[o] * cph; u += ampU[o] * cph; v += ampV[o] * cph;
      }
      outE[q] = e; outU[q] = u; outV[q] = v;
    }
  }
}
