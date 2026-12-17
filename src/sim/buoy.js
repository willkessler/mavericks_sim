// Real conditions from NOAA NDBC buoy files (e.g. 46012 Half Moon Bay):
//   <st>.txt        standard met: wind dir/speed/gust, Hs, Tp, mean wave dir, ...
//   <st>.data_spec  spectral energy density S(f) [m²/Hz]
//   <st>.swdir      mean wave direction alpha1(f) [deg, coming FROM, true]
//   <st>.swr1       directional spread parameter r1(f) [0..1]
// parseNDBC() turns the text into hourly records; swellFromRecord() turns one record's
// spectrum into the sim's swell components (shoaled from the buoy's deep water to the
// sim boundary, directions rotated into the sim frame).
import { G, mulberry32 } from './config.js';
import { BASE } from './bathymetry.js';

const FRAME_BEARING = 110; // sim -z axis points along this compass bearing (see tools/import_dem.py)

function lines(t) { return (t || '').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#')); }
const key = (p) => `${p[0]}-${p[1]}-${p[2]}T${p[3]}:${p[4]}`;

// "2026 11 14 15 00 9.999 0.012 (0.033) 0.020 (0.038) ..." -> {key, sep, vals:[{v,f}]}
function parseFreqFile(text, hasSep) {
  const out = new Map();
  for (const l of lines(text)) {
    const p = l.trim().split(/\s+/);
    const head = p.slice(0, 5), rest = p.slice(hasSep ? 6 : 5).join(' ');
    const vals = []; const re = /(-?[\d.]+|MM)\s*\(\s*([\d.]+)\s*\)/g; let m;
    while ((m = re.exec(rest))) vals.push({ v: m[1] === 'MM' ? NaN : +m[1], f: +m[2] });
    out.set(key(head), vals);
  }
  return out;
}

export function parseNDBC({ txt = '', data_spec = '', swdir = '', swr1 = '' } = {}) {
  const met = new Map();
  for (const l of lines(txt)) {
    const p = l.trim().split(/\s+/); if (p.length < 12) continue;
    const num = (s) => (s === 'MM' || s === undefined ? NaN : +s);
    met.set(key(p), { wdir: num(p[5]), wspd: num(p[6]), gst: num(p[7]), wvht: num(p[8]), dpd: num(p[9]), apd: num(p[10]), mwd: num(p[11]) });
  }
  const spec = parseFreqFile(data_spec, true), dir = parseFreqFile(swdir, false), r1 = parseFreqFile(swr1, false);
  const keys = new Set([...met.keys(), ...spec.keys()]);
  const recs = [];
  for (const k of keys) {
    const [d, t] = k.split('T'); const [Y, M, D] = d.split('-').map(Number); const [h, mi] = t.split(':').map(Number);
    const time = Date.UTC(Y, M - 1, D, h, mi);
    const S = spec.get(k), A = dir.get(k), R = r1.get(k);
    let bands = null;
    if (S && S.length) {
      bands = S.map((b, i) => {
        const f0 = i > 0 ? (S[i - 1].f + b.f) / 2 : b.f - (S[1] ? (S[1].f - b.f) / 2 : 0.005);
        const f1 = i < S.length - 1 ? (b.f + S[i + 1].f) / 2 : b.f + (b.f - f0);
        let rr = R && R[i] ? R[i].v : NaN; if (rr > 1.5) rr /= 100;
        return { f: b.f, df: Math.max(1e-4, f1 - f0), S: b.v, dir: A && A[i] ? A[i].v : NaN, r1: rr };
      });
    }
    recs.push({ time, ...(met.get(k) || {}), bands });
  }
  return recs.sort((a, b) => a.time - b.time);
}

// linear-theory wavenumber + group speed for shoaling from the buoy to the sim boundary
function kOf(w, d) { let k = (w * w) / G; for (let i = 0; i < 40; i++) k = (w * w) / (G * Math.tanh(k * d)); return k; }
function cg(w, d) { const k = kOf(w, d), kd = k * d; return 0.5 * (w / k) * (1 + (2 * kd) / Math.sinh(2 * kd)); }

// Hourly record -> swell params for Swell({components}). Takes the n most energetic
// swell-band bins (6-25 s), splits each across its directional spread.
// Only summary wave parameters (e.g. NDBC .spec: swell Hs/Tp, wind-sea Hs/Tp/dir, mean dir)?
// Rebuild a spectrum: a JONSWAP swell peak (gamma 3.3) around Tp from the mean direction, plus the
// wind sea. Long-period groundswell is narrow in direction (~10 deg), wind sea broad (~30 deg).
export function synthBands(rec) {
  const x = rec.extra || {}, bands = [], df = 0.004;
  const add = (Hs, Tp, dir, sigDeg, gamma) => {
    if (!(Hs > 0 && Tp > 0)) return;
    const fp = 1 / Tp, raw = [];
    for (let f = 0.03; f <= 0.3; f += df) {
      const sg = f <= fp ? 0.07 : 0.09, r = Math.exp(-((f - fp) ** 2) / (2 * sg * sg * fp * fp));
      raw.push([f, f ** -5 * Math.exp(-1.25 * (fp / f) ** 4) * gamma ** r]);
    }
    const m0 = raw.reduce((a, b) => a + b[1] * df, 0), k = (Hs * Hs) / 16 / m0, sg = sigDeg / 57.3;
    for (const [f, v] of raw) bands.push({ f, df, S: v * k, dir, r1: 1 - (sg * sg) / 2 });
  };
  add(x.swh ?? rec.wvht, x.swp ?? rec.dpd, isFinite(rec.mwd) ? rec.mwd : 290, 10, 7); // distant groundswell: a narrow peak
  add(x.wwh, x.wwp, isFinite(x.wwd) ? x.wwd : rec.wdir, 30, 2.0);
  return bands;
}

export function swellFromRecord(rec, { n = 8, buoyDepth = rec.extra?.depth ?? 200, simDepth = BASE.top || 30 } = {}) {
  const comps = [], rnd = mulberry32(((rec.time || 0) / 60000) | 0 || 7);
  if (!(rec.bands && rec.bands.length) && (rec.extra?.swh > 0 || isFinite(rec.wvht))) rec = { ...rec, bands: synthBands(rec) };
  if (rec.bands && rec.bands.some((b) => b.S > 0)) {
    const sw = rec.bands.filter((b) => b.f >= 0.04 && b.f <= 0.16 && b.S > 0 && isFinite(b.S));
    // Mavericks only really answers to the long-period end: build the sea from bins around and
    // below the peak frequency (T >= 0.8 Tp); the shorter swell's energy is folded into them below
    const fp = sw.reduce((m, b) => (b.S > m.S ? b : m), sw[0]).f;
    const pick = sw.filter((b) => b.f <= fp * 1.2 && b.f >= fp * 0.85).sort((a, b) => b.S * b.df - a.S * a.df).slice(0, n);
    // keep the swell band's total energy (so Hs matches the buoy) across the chosen bins
    const eAll = sw.reduce((a, b) => a + b.S * b.df, 0), ePick = pick.reduce((a, b) => a + b.S * b.df, 0);
    const gain = ePick > 0 ? Math.sqrt(eAll / ePick) : 1;
    for (const b of pick) {
      const w = 2 * Math.PI * b.f, Ks = Math.sqrt(cg(w, buoyDepth) / cg(w, simDepth));
      const aTot = Math.sqrt(2 * b.S * b.df) * Ks * gain;
      const from = isFinite(b.dir) ? b.dir : (isFinite(rec.mwd) ? rec.mwd : 290);
      const spread = isFinite(b.r1) ? Math.sqrt(Math.max(0, 2 * (1 - Math.min(1, b.r1)))) * 57.3 : 15;
      // two directional sub-components per bin, each at its own frequency inside the bin: evenly spaced
      // frequencies would beat into a perfectly periodic set every 1/df seconds (~4 min); real sets don't
      for (const s of [-0.5, 0.5]) {
        const f = b.f + (rnd() - 0.5) * 0.9 * b.df;
        comps.push({ T: 1 / f, a: aTot / Math.SQRT2, dirDeg: wrap180(from + 70 + s * Math.min(spread, 30) + (rnd() - 0.5) * 4) });
      }
    }
  } else if (isFinite(rec.wvht)) {
    // no spectrum: build a narrow JONSWAP-ish set around Tp from the summary values
    const Tp = rec.dpd || 15, from = isFinite(rec.mwd) ? rec.mwd : 290, H = rec.wvht;
    for (let i = 0; i < n; i++) comps.push({ T: Tp * (0.85 + 0.3 * i / (n - 1)), a: (H / 2) / Math.sqrt(n / 2), dirDeg: wrap180(from + 70 + (Math.random() - 0.5) * 24) });
  }
  return { components: comps.slice(0, 2 * n) };
}

export function windInFrame(rec) {
  if (!isFinite(rec.wdir) || !isFinite(rec.wspd)) return null;
  const to = (rec.wdir + 180) * Math.PI / 180, R = (FRAME_BEARING + 90) * Math.PI / 180, P = FRAME_BEARING * Math.PI / 180;
  // sim x = right of swell travel, sim z = opposite of swell travel
  return { x: rec.wspd * Math.cos(to - R), z: -rec.wspd * Math.cos(to - P), speed: rec.wspd, gust: rec.gst, from: rec.wdir };
}

export const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

// Sun position (NOAA approximation) at Mavericks for a UTC time -> unit vector in sim frame
export function sunInFrame(timeMs, lat = 37.49, lon = -122.50) {
  const d = new Date(timeMs), jd = timeMs / 86400000 + 2440587.5, n = jd - 2451545.0;
  const L = (280.46 + 0.9856474 * n) % 360, g = ((357.528 + 0.9856003 * n) % 360) * Math.PI / 180;
  const lam = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * Math.PI / 180, eps = 23.439 * Math.PI / 180;
  const dec = Math.asin(Math.sin(eps) * Math.sin(lam)), ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam));
  const gmst = (18.697374558 + 24.06570982441908 * n) % 24, lst = (gmst + lon / 15) * 15 * Math.PI / 180;
  const ha = lst - ra, la = lat * Math.PI / 180;
  const el = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha));
  const az = Math.atan2(-Math.sin(ha), Math.tan(dec) * Math.cos(la) - Math.sin(la) * Math.cos(ha)); // from north, clockwise
  const E = Math.cos(el) * Math.sin(az), N = Math.cos(el) * Math.cos(az);
  const R = (FRAME_BEARING + 90) * Math.PI / 180, P = FRAME_BEARING * Math.PI / 180;
  void d;
  return { x: E * Math.sin(R) + N * Math.cos(R), y: Math.sin(el), z: -(E * Math.sin(P) + N * Math.cos(P)), elevation: el * 57.3 };
}
