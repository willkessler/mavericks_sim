// Parametric "Mavericks-like" reef.
//
// Real Mavericks: a hard sedimentary-rock ridge off Pillar Point that rises abruptly
// from ~20-30 m to a shallow shelf, angled to WNW swell so energy refracts onto the
// peak and the wave peels right into a deep channel. Inside is the rocky "boneyard".
//
// This is a stand-in until a real DEM (NOAA CUDEM 1/9 arc-sec) is loaded via
// loadDepthGrid(). Everything downstream only sees a Float32Array of depths.
import { DOMAIN, cellX, cellZ, mulberry32, smoothstep, lerp } from './config.js';
import { DEM_META, DEM_DEPTH_B64 } from '../data/mavericks_dem.js';

export const REEF = {
  peak: { x: -70, z: 70 },       // shallowest point of the ridge
  peakDepth: 5.0,                // m
  axis: norm2(1, -0.95),         // ridge runs right and slightly inshore
  rampGrowth: 0.075,             // depth gain per m along ridge (toward channel) -> shoulder tapers
  backFalloff: 0.32,             // depth gain per m behind (left of) the peak
  sigmaSeaward: 20,              // seaward slope width — small = slabby ramp
  sigmaInshore: 34,
  lens: { dx: -15, dz: 150, rx: 95, rz: 70, depth: 8 }, // offshore shoal that refracts swell onto the peak
  channelX0: 110, channelX1: 170, channelDepth: 11,
  channel: { x: 175, z: 10 },     // deep water the rides finish in (DEM sets its own)
  noiseAmp: 1.0, noiseScale: 24,
  minDepth: 2.5,
};

function norm2(x, z) { const l = Math.hypot(x, z); return { x: x / l, z: z / l }; }

// Regional slope (linear in z), ignoring the reef. Used by the wavemaker / far field, and
// the boundary zones of the grid are blended to it so the analytic swell matches there.
export const BASE = { bot: 16, top: 30 };
export function baseDepth(z) {
  const t = Math.min(1, Math.max(0, (z + DOMAIN.LZ / 2) / DOMAIN.LZ)); // 0 inshore -> 1 offshore
  return lerp(BASE.bot, BASE.top, t);
}

// ---- value noise (seeded) ----
function makeNoise(seed) {
  const rnd = mulberry32(seed);
  const N = 256, perm = new Uint8Array(512), val = new Float32Array(N);
  for (let i = 0; i < N; i++) { perm[i] = i; val[i] = rnd() * 2 - 1; }
  for (let i = N - 1; i > 0; i--) { const k = (rnd() * (i + 1)) | 0; [perm[i], perm[k]] = [perm[k], perm[i]]; }
  for (let i = 0; i < 256; i++) perm[i + 256] = perm[i];
  const h = (ix, iz) => val[perm[(perm[ix & 255] + iz) & 255]];
  const f = (t) => t * t * (3 - 2 * t);
  const n2 = (x, z) => {
    const ix = Math.floor(x), iz = Math.floor(z), fx = f(x - ix), fz = f(z - iz);
    const a = h(ix, iz), b = h(ix + 1, iz), c = h(ix, iz + 1), d = h(ix + 1, iz + 1);
    return lerp(lerp(a, b, fx), lerp(c, d, fx), fz);
  };
  return (x, z) => n2(x, z) * 0.6 + n2(x * 2.1 + 17, z * 2.1 - 9) * 0.3 + n2(x * 4.3 - 5, z * 4.3 + 3) * 0.1;
}

export function reefDepthAt(x, z, noise, R = REEF) {
  let d = baseDepth(z);
  const px = x - R.peak.x, pz = z - R.peak.z;
  const s = px * R.axis.x + pz * R.axis.z;                // along ridge
  const n = { x: -R.axis.z, z: R.axis.x };                // perpendicular, pointing seaward (+z-ish)
  const t = px * n.x + pz * n.z;                          // + = seaward of ridge line
  const dRidge = s >= 0 ? R.peakDepth + R.rampGrowth * s : R.peakDepth + R.backFalloff * -s;
  const sig = t > 0 ? R.sigmaSeaward + 0.04 * Math.max(s, 0) : R.sigmaInshore + 0.15 * Math.max(s, 0);
  if (dRidge < d) d = d - (d - dRidge) * Math.exp(-(t * t) / (2 * sig * sig));

  // Offshore lens: a broad shoal seaward of the peak bends crests inward and focuses
  // energy on the peak, so sets jack up there and taper along the shoulder.
  {
    const L = R.lens, lx = (x - (R.peak.x + L.dx)) / L.rx, lz = (z - (R.peak.z + L.dz)) / L.rz;
    d -= L.depth * Math.exp(-(lx * lx + lz * lz));
  }
  // Boneyard: rocky shelf inshore of the peak
  const by = smoothstep(-60, 10, -z) * (1 - smoothstep(150, 220, -z)) * (1 - smoothstep(-20, 80, x)) * smoothstep(-220, -150, x);
  d = lerp(d, 11 + 2.5 * noise(x / 15, z / 15), by * 0.7);

  // Channel to the right — deep water where surfers paddle out
  d += R.channelDepth * smoothstep(R.channelX0, R.channelX1, x) * smoothstep(-200, 0, z + 80);

  d += R.noiseAmp * noise(x / R.noiseScale, z / R.noiseScale);
  return Math.max(d, R.minDepth);
}

// Real reef: NOAA NCEI DEM resampled into the sim frame by tools/import_dem.py.
export function demDepthGrid() {
  const { NX, NZ } = DOMAIN;
  if (!DEM_META || DEM_META.nx !== NX || DEM_META.nz !== NZ) return null;
  const bin = typeof atob === 'function' ? Uint8Array.from(atob(DEM_DEPTH_B64), (c) => c.charCodeAt(0)) : new Uint8Array(Buffer.from(DEM_DEPTH_B64, 'base64'));
  const cm = new Uint16Array(bin.buffer, bin.byteOffset, NX * NZ);
  const raw = Float32Array.from(cm, (v) => v / 100);
  // fit the regional slope to the outer rows, then blend the boundary band onto it
  const rowMean = (j) => { let s = 0; for (let i = 0; i < NX; i++) s += raw[i + j * NX]; return s / NX; };
  let top = 0, bot = 0; for (let q = 0; q < 10; q++) { top += rowMean(NZ - 1 - q); bot += rowMean(q); }
  BASE.top = Math.max(12, top / 10); BASE.bot = Math.max(10, bot / 10);
  const depth = new Float32Array(NX * NZ), band = 40;
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    const k = i + j * NX, e = Math.min(i, NX - 1 - i, j, NZ - 1 - j);
    const w = smoothstep(0, band, e);
    depth[k] = Math.max(REEF.minDepth, raw[k] * w + baseDepth(cellZ(j)) * (1 - w));
  }
  REEF.peak = { x: -160, z: -540 }; REEF.channel = { x: 150, z: -590 }; REEF.source = 'NOAA NCEI DEM'; // peak = where the solver starts breaking sets (test/init-map.mjs)
  return depth;
}

export function buildDepthGrid(seed = 7, source = 'dem') {
  if (source === 'dem') { const d = demDepthGrid(); if (d) return d; }
  BASE.bot = 16; BASE.top = 30; REEF.source = 'parametric';
  const { NX, NZ } = DOMAIN;
  const noise = makeNoise(seed);
  const depth = new Float32Array(NX * NZ);
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) depth[i + j * NX] = reefDepthAt(cellX(i), cellZ(j), noise);
  return depth;
}

// Hook for real survey data later: grid must be NX*NZ positive depths (m).
export function loadDepthGrid(arr) {
  if (arr.length !== DOMAIN.NX * DOMAIN.NZ) throw new Error('depth grid size mismatch');
  return Float32Array.from(arr, (d) => Math.max(d, REEF.minDepth));
}
