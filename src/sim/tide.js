// Astronomical tide at Pillar Point Harbor (NOAA CO-OPS station 9414131, Half Moon Bay),
// predicted from its published harmonic constituents the same way NOAA does it:
//   h(t) = MSL + Σ f·H·cos(V(t) + u − g)
// with V the equilibrium argument (from the mean longitudes of moon and sun at time t),
// f/u the 18.6-year lunar node corrections, and H/g (amplitude, Greenwich phase) from
// https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/9414131/harcon.json
// Heights are metres above NAVD88, which is also the zero of the NOAA DEM the reef comes
// from (MLLW here is +0.01 m, MSL +0.92 m, MHHW +1.72 m), so this is the still-water level
// the wave solver should sit at.
const D2R = Math.PI / 180;
export const TIDE_DATUMS = { MLLW: 0.013, MSL: 0.924, MHHW: 1.72 };

// name: [H (m), g (° GMT), V coefficients [T, s, h, p, p1, const°], node family]
const C = [
  ['M2', 0.543, 184.1, [2, -2, 2, 0, 0, 0], 'M2'],
  ['S2', 0.144, 189.6, [2, 0, 0, 0, 0, 0], ''],
  ['N2', 0.119, 158.4, [2, -3, 2, 1, 0, 0], 'M2'],
  ['K1', 0.351, 217.3, [1, 0, 1, 0, 0, -90], 'K1'],
  ['O1', 0.225, 203.3, [1, -2, 1, 0, 0, 90], 'O1'],
  ['P1', 0.116, 216.3, [1, 0, -1, 0, 0, 90], ''],
  ['Q1', 0.044, 196.3, [1, -3, 1, 1, 0, 90], 'O1'],
  ['K2', 0.039, 190.0, [2, 0, 2, 0, 0, 0], 'K2'],
  ['NU2', 0.023, 161.9, [2, -3, 4, -1, 0, 0], 'M2'],
  ['2N2', 0.016, 132.6, [2, -4, 2, 2, 0, 0], 'M2'],
  ['MU2', 0.013, 178.7, [2, -4, 4, 0, 0, 0], 'M2'],
  ['L2', 0.015, 209.8, [2, -1, 2, -1, 0, 180], 'M2'],
  ['T2', 0.009, 189.3, [2, 0, -1, 0, 1, 0], ''],
  ['LAM2', 0.004, 186.7, [2, -1, 0, 1, 0, 180], 'M2'],
  ['J1', 0.018, 224.3, [1, 1, 1, -1, 0, -90], 'J1'],
  ['OO1', 0.010, 231.4, [1, 2, 1, 0, 0, -90], 'OO1'],
  ['RHO', 0.009, 197.2, [1, -3, 3, -1, 0, 90], 'O1'],
  ['2Q1', 0.006, 189.3, [1, -4, 1, 2, 0, 90], 'O1'],
  ['SA', 0.038, 221.4, [0, 0, 1, 0, 0, 0], ''],
  ['SSA', 0.039, 286.9, [0, 0, 2, 0, 0, 0], ''],
  ['M4', 0.002, 283.0, [4, -4, 4, 0, 0, 0], 'M4'],
];

function nodal(fam, N) {
  const c1 = Math.cos(N), c2 = Math.cos(2 * N), c3 = Math.cos(3 * N), s1 = Math.sin(N), s2 = Math.sin(2 * N), s3 = Math.sin(3 * N);
  switch (fam) {
    case 'M2': return [1.0004 - 0.0373 * c1 + 0.0002 * c2, -2.14 * s1];
    case 'M4': { const [f, u] = nodal('M2', N); return [f * f, 2 * u]; }
    case 'K1': return [1.006 + 0.115 * c1 - 0.0088 * c2 + 0.0006 * c3, -8.86 * s1 + 0.68 * s2 - 0.07 * s3];
    case 'O1': return [1.0089 + 0.1871 * c1 - 0.0147 * c2 + 0.0014 * c3, 10.8 * s1 - 1.34 * s2 + 0.19 * s3];
    case 'K2': return [1.0241 + 0.2863 * c1 + 0.0083 * c2 - 0.0015 * c3, -17.74 * s1 + 0.68 * s2 - 0.04 * s3];
    case 'J1': return [1.1029 + 0.1676 * c1 - 0.017 * c2 + 0.0016 * c3, -12.94 * s1 + 1.34 * s2 - 0.19 * s3];
    case 'OO1': return [1.1027 + 0.6504 * c1 + 0.0317 * c2 - 0.0014 * c3, -36.68 * s1 + 4.02 * s2 - 0.57 * s3];
    default: return [1, 0];
  }
}

// water level (m above NAVD88 ≈ MLLW) at a UTC time in ms
export function tideAt(ms) {
  const T = (ms / 86400000 + 2440587.5 - 2451545.0) / 36525; // Julian centuries from J2000
  const s = 218.3164477 + 481267.88123421 * T, h = 280.4664567 + 36000.7697489 * T;
  const p = 83.3532465 + 4069.0137287 * T, p1 = 282.9373 + 1.7195 * T, N = (125.04452 - 1934.136261 * T) * D2R;
  const tau = ((ms / 3600000) % 24 + 24) % 24 * 15 + 180; // mean solar hour angle (°), from UTC midnight
  let z = TIDE_DATUMS.MSL;
  for (const [, H, g, k, fam] of C) {
    const [f, u] = nodal(fam, N);
    const V = k[0] * tau + k[1] * s + k[2] * h + k[3] * p + k[4] * p1 + k[5];
    z += f * H * Math.cos((V + u - g) * D2R);
  }
  return z;
}

// highs and lows between two times (ms), by scanning for turning points
export function tideTurns(ms0, ms1, step = 6 * 60000) {
  const out = []; let a = tideAt(ms0 - step), b = tideAt(ms0);
  for (let t = ms0; t <= ms1; t += step) {
    const c = tideAt(t + step);
    if ((b > a && b >= c) || (b < a && b <= c)) {
      // parabolic refinement
      const den = a - 2 * b + c, off = den ? 0.5 * (a - c) / den : 0;
      out.push({ t: t + off * step, h: b - 0.25 * (a - c) * off, high: b > a });
    }
    a = b; b = c;
  }
  return out;
}

// Pacific clock helpers (the sim lives at Pillar Point)
const PT = 'America/Los_Angeles';
export function pacificParts(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: PT, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, hour: +p.hour + +p.minute / 60 };
}
// UTC ms for a Pacific wall-clock date + fractional hour
export function pacificTime(y, m, d, hour) {
  let guess = Date.UTC(y, m - 1, d, 0, 0) + hour * 3600000 + 8 * 3600000; // PST guess
  for (let i = 0; i < 2; i++) { const p = pacificParts(guess); const have = Date.UTC(p.y, p.m - 1, p.d) + p.hour * 3600000, want = Date.UTC(y, m - 1, d) + hour * 3600000; guess += want - have; }
  return guess;
}
export const clockLabel = (ms) => new Date(ms).toLocaleTimeString('en-US', { timeZone: PT, hour: 'numeric', minute: '2-digit' });
export const ft = (m) => (m * 3.281).toFixed(1);
