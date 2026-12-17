// Run the solver over a 2 km NOAA-DEM box to see where the reef actually makes the wave.
import fs from 'fs';
import { DOMAIN } from '../src/sim/config.js';
const [W, LZ, DX, T, BRG] = [2000, 2000, 4, +(process.argv[2] || 150), process.argv[3] || '110'];
Object.assign(DOMAIN, { W, LZ, DX, NX: W / DX, NZ: LZ / DX });
const { baseDepth } = await import('../src/sim/bathymetry.js');
const { Swell } = await import('../src/sim/swell.js');
const { SWE } = await import('../src/sim/swe.js');
const { writePNG } = await import('./png.mjs');
const { NX, NZ } = DOMAIN;
const raw = new Float32Array(fs.readFileSync('/tmp/big_depth.f32').buffer.slice(0));
const depth = new Float32Array(NX * NZ);
for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
  const k = i + j * NX, z = -LZ / 2 + (j + 0.5) * DX;
  const edge = Math.min(i, NX - 1 - i, j, NZ - 1 - j) / 40; // blend toward the regional slope at the boundaries
  const w = Math.min(1, edge); depth[k] = Math.max(2.5, raw[k] * w + baseDepth(z) * (1 - w));
}
const sim = new SWE(depth, new Swell({ setAmp: +(process.env.AMP || 4.6) }));
const maxE = new Float32Array(NX * NZ), brkN = new Float32Array(NX * NZ);
for (let n = 0; n < T * 30; n++) { sim.step(1 / 30); for (let k = 0; k < NX * NZ; k++) { if (sim.eta[k] > maxE[k]) maxE[k] = sim.eta[k]; if (sim.brk[k] > 0.5) brkN[k]++; } }
const rgb = new Uint8Array(NX * NZ * 3);
for (let y = 0; y < NZ; y++) for (let x = 0; x < NX; x++) {
  const j = NZ - 1 - y, k = x + j * NX, land = raw[k] < 0.5;
  const e = Math.min(1, maxE[k] / 7), b = Math.min(1, brkN[k] / 300);
  let c = land ? [150, 130, 90] : [255 * e, 140 * b + 40 * (1 - e), 255 * (1 - e) * 0.8];
  const d = raw[k]; if (!land && Math.abs(d / 5 - Math.round(d / 5)) < 0.04) c = [255, 255, 255];
  rgb.set(c.map(Math.round), (x + y * NX) * 3);
}
writePNG('test/bigsim.png', NX, NZ, rgb);
// report hottest non-land breaking zones (first-break proxy: max eta among cells that broke)
const cand = [...maxE.keys()].filter((k) => raw[k] > 4 && brkN[k] > 5).sort((a, b) => maxE[b] - maxE[a]).slice(0, 12);
for (const k of cand) console.log('x', (-W / 2 + (k % NX + 0.5) * DX).toFixed(0), 'z', (-LZ / 2 + (((k / NX) | 0) + 0.5) * DX).toFixed(0), 'maxEta', maxE[k].toFixed(1), 'depth', raw[k].toFixed(1), 'brkN', brkN[k]);
// breaking hotspots on a 100 m grid
let rows = '';
for (let J = NZ - 25; J >= 0; J -= 25) { let r = ''; for (let I = 0; I < NX; I += 25) { let s = 0, land = 0; for (let j = J; j < J + 25; j++) for (let i = I; i < I + 25; i++) { s += brkN[i + j * NX]; if (raw[i + j * NX] < 0.5) land++; } r += land > 300 ? '▒' : s > 60000 ? '#' : s > 20000 ? '+' : s > 5000 ? '.' : ' '; } rows += `${(-LZ / 2 + (J + 12) * DX).toFixed(0).padStart(5)} ${r}\n`; }
console.log('x: -1000 .. 1000 (100 m cells)\n' + rows);
const rgb2 = new Uint8Array(NX * NZ * 3);
for (let y = 0; y < NZ; y++) for (let x = 0; x < NX; x++) { const j = NZ - 1 - y, k = x + j * NX, land = raw[k] < 0.5; const b = Math.min(1, brkN[k] / 400);
  let c = land ? [150, 130, 90] : [30 + 225 * b, 60 + 195 * b, 110 + 145 * b]; const d = raw[k]; if (!land && Math.abs(d / 5 - Math.round(d / 5)) < 0.04) c = [255, 120, 60]; rgb2.set(c.map(Math.round), (x + y * NX) * 3); }
writePNG('test/bigbrk.png', NX, NZ, rgb2);
let sx = 0, sz = 0, sw = 0;
for (let k = 0; k < NX * NZ; k++) { const w = brkN[k]; if (w < 20 || raw[k] < 3) continue; sx += w * (-W / 2 + (k % NX + 0.5) * DX); sz += w * (-LZ / 2 + (((k / NX) | 0) + 0.5) * DX); sw += w; }
const cx = sx / sw, cz = sz / sw; const b = 110 * Math.PI / 180, p = [Math.sin(b), Math.cos(b)], R = [Math.sin(b + Math.PI / 2), Math.cos(b + Math.PI / 2)];
const E = cx * R[0] - cz * p[0], N = cx * R[1] - cz * p[1];
console.log('break centroid sim', cx.toFixed(0), cz.toFixed(0), '-> lat', (37.488 + N / 110950).toFixed(5), 'lon', (-122.5 + E / 88300).toFixed(5));
