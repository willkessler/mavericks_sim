// Field sampling shared by the solver (worker) and the main-thread mirror the board
// physics reads from. `f` needs: eta, etaPrev, uc, vc, brk, foam, d (Float32Arrays).
import { DOMAIN, clamp } from './config.js';

export function sampleFields(f, x, z, out = {}) {
  const { NX: nx, NZ: nz, DX: dx } = DOMAIN;
  const fi = clamp((x + DOMAIN.W / 2) / dx - 0.5, 0, nx - 1.001), fj = clamp((z + DOMAIN.LZ / 2) / dx - 0.5, 0, nz - 1.001);
  const i = fi | 0, j = fj | 0, tx = fi - i, tz = fj - j, k = i + j * nx;
  const w00 = (1 - tx) * (1 - tz), w10 = tx * (1 - tz), w01 = (1 - tx) * tz, w11 = tx * tz;
  const bl = (A) => A[k] * w00 + A[k + 1] * w10 + A[k + nx] * w01 + A[k + nx + 1] * w11;
  out.eta = bl(f.eta); out.u = bl(f.uc); out.v = bl(f.vc);
  out.su = f.su ? bl(f.su) : out.u; out.sv = f.sv ? bl(f.sv) : out.v;
  out.deta = bl(f.etaPrev); // previous-step eta, for dη/dt
  out.brk = bl(f.brk); out.foam = bl(f.foam); out.depth = bl(f.d);
  const e = f.eta;
  out.gx = ((e[k + 1] - e[k]) * (1 - tz) + (e[k + nx + 1] - e[k + nx]) * tz) / dx;
  out.gz = ((e[k + nx] - e[k]) * (1 - tx) + (e[k + nx + 1] - e[k + 1]) * tx) / dx;
  out.inside = x > -DOMAIN.W / 2 && x < DOMAIN.W / 2 && z > -DOMAIN.LZ / 2 && z < DOMAIN.LZ / 2;
  return out;
}

// The same, blended between two solver frames: `fa` (older) and `fb` (newer), a in [0,1]
// from fa to fb. The water is drawn blended like this, so whatever floats on it samples it so too.
const BLEND = ['eta', 'u', 'v', 'su', 'sv', 'deta', 'brk', 'foam', 'gx', 'gz'], _old = {};
export function sampleBlend(fa, fb, a, x, z, out = {}) {
  sampleFields(fb, x, z, out);
  if (!fa || !(a < 1)) return out;
  fa.d = fb.d; sampleFields(fa, x, z, _old);
  for (const k of BLEND) out[k] = _old[k] + (out[k] - _old[k]) * a;
  return out;
}

// Field layout for transfer between worker and main thread (Float32Array of LAYERS*N)
export const LAYERS = ['eta', 'etaPrev', 'uc', 'vc', 'su', 'sv', 'brk', 'foam', 'dispX', 'dispZ', 'nrmX', 'nrmY', 'nrmZ', 'curl'];
export const L = Object.fromEntries(LAYERS.map((n, i) => [n, i]));

export function viewsOf(buf, N) {
  const v = {};
  LAYERS.forEach((n, i) => (v[n] = new Float32Array(buf, i * N * 4, N)));
  return v;
}
