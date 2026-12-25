// Solver state snapshots, for replays. A snapshot is everything the next step depends on:
// water level (eta), face velocities (u, v), the breaking state and foam, the clock, the tide
// and the swell parameters. Re-running the solver from one reproduces the waves of a ride
// (the swell forcing at the boundaries is a function of time), so a replay costs ~2 MB of
// state instead of a recorded video of the whole field.
//
// Stored quantized: eta and velocities as int16 (1 mm, 2 mm/s), breaking and foam as uint8.
// The errors are far below anything the waves care about over a 30 s replay.
const ES = 1000, VS = 500, FS = 255 / 1.5;

export function takeSnapshot(sim, extra = {}) {
  const { eta, u, v, brk, foam } = sim;
  const q16 = (a, s) => { const o = new Int16Array(a.length); for (let k = 0; k < a.length; k++) { const x = Math.round(a[k] * s); o[k] = x > 32767 ? 32767 : x < -32767 ? -32767 : x; } return o; };
  const q8 = (a, s) => { const o = new Uint8Array(a.length); for (let k = 0; k < a.length; k++) { const x = Math.round(a[k] * s); o[k] = x > 255 ? 255 : x < 0 ? 0 : x; } return o; };
  return { t: sim.t, eta: q16(eta, ES), u: q16(u, VS), v: q16(v, VS), brk: q8(brk, 255), foam: q8(foam, FS), ...extra };
}

// write a snapshot back into the solver (depth d must already include the snapshot's tide)
export function restoreSnapshot(sim, s) {
  const { nx, nz, d, h, eta, u, v, brk, foam, uc, vc, su, sv } = sim, nxu = nx + 1;
  for (let k = 0; k < eta.length; k++) { eta[k] = s.eta[k] / ES; h[k] = d[k] + eta[k]; brk[k] = s.brk[k] / 255; foam[k] = s.foam[k] / FS; }
  for (let k = 0; k < u.length; k++) u[k] = s.u[k] / VS;
  for (let k = 0; k < v.length; k++) v[k] = s.v[k] / VS;
  sim.etaPrev.set(eta);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = i + j * nx;
    uc[k] = su[k] = 0.5 * (u[i + j * nxu] + u[i + 1 + j * nxu]);
    vc[k] = sv[k] = 0.5 * (v[k] + v[k + nx]);
  }
  sim.t = s.t;
}

// exact (float) copy of the live state, to come back to after a replay
const LIVE = ['h', 'eta', 'etaPrev', 'u', 'v', 'brk', 'foam', 'uc', 'vc', 'su', 'sv'];
export function saveExact(sim) { const o = { t: sim.t }; for (const n of LIVE) o[n] = sim[n].slice(); return o; }
export function restoreExact(sim, o) { for (const n of LIVE) sim[n].set(o[n]); sim.t = o.t; }

// ---- bundling: snapshot <-> bytes (before deflate). Rows are delta-coded and the int16
// planes split into low/high bytes, so smooth fields deflate to a fraction of their size.
export function packSnapshot(s, nx) {
  const meta = new TextEncoder().encode(JSON.stringify({ t: s.t, tide: s.tide, swell: s.swell, n: [s.eta.length, s.u.length, s.v.length], nx }));
  const parts = [delta16(s.eta, nx), delta16(s.u, nx + 1), delta16(s.v, nx), delta8(s.brk, nx), delta8(s.foam, nx)];
  const len = 4 + meta.length + parts.reduce((a, p) => a + p.length, 0), out = new Uint8Array(len);
  new DataView(out.buffer).setUint32(0, meta.length, true); out.set(meta, 4);
  let o = 4 + meta.length; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export function unpackSnapshot(bytes) {
  const ml = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
  const m = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + ml)));
  let o = 4 + ml; const [ne, nu, nv] = m.n;
  const take = (n) => { const b = bytes.subarray(o, o + n); o += n; return b; };
  const eta = undelta16(take(ne * 2), ne, m.nx), u = undelta16(take(nu * 2), nu, m.nx + 1), v = undelta16(take(nv * 2), nv, m.nx);
  const brk = undelta8(take(ne), m.nx), foam = undelta8(take(ne), m.nx);
  return { t: m.t, tide: m.tide, swell: m.swell, eta, u, v, brk, foam };
}
function delta16(a, w) {
  const n = a.length, out = new Uint8Array(2 * n);
  for (let k = 0; k < n; k++) { const d = (a[k] - (k % w ? a[k - 1] : k >= w ? a[k - w] : 0)) & 0xffff; out[k] = d & 255; out[n + k] = d >> 8; }
  return out;
}
function undelta16(b, n, w) {
  const a = new Int16Array(n);
  for (let k = 0; k < n; k++) { const d = b[k] | (b[n + k] << 8); a[k] = (k % w ? a[k - 1] : k >= w ? a[k - w] : 0) + d; }
  return a;
}
function delta8(a, w) { const out = new Uint8Array(a.length); for (let k = 0; k < a.length; k++) out[k] = (a[k] - (k % w ? a[k - 1] : k >= w ? a[k - w] : 0)) & 255; return out; }
function undelta8(b, w) { const a = new Uint8Array(b.length); for (let k = 0; k < b.length; k++) a[k] = (k % w ? a[k - 1] : k >= w ? a[k - w] : 0) + b[k]; return a; }
