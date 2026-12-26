// Wave solver worker. Main thread sends {type:'step', n, dt, buf}; worker advances
// n steps, writes all field layers into buf (transferable), and posts it back.
import { DOMAIN } from './config.js';
import { buildDepthGrid, BASE, REEF } from './bathymetry.js';
import { Swell } from './swell.js';
import { SWE } from './swe.js';
import { SurfaceBuilder } from './surface.js';
import { viewsOf } from './fields.js';
import { takeSnapshot, restoreSnapshot, saveExact, restoreExact } from './snapshot.js';

export function createSimCore(opts = {}) {
  const depth = buildDepthGrid(opts.seed ?? 7);
  const swell = new Swell(opts.swell || {});
  const sim = new SWE(depth, swell, opts.swe || {});
  const surf = new SurfaceBuilder();
  const N = DOMAIN.NX * DOMAIN.NZ;
  const core = {
    sim, swell, surf, depth, N, tide: 0,
    step(n, dt) { const t0 = performance.now(); for (let i = 0; i < n; i++) sim.step(dt); return performance.now() - t0; },
    write(buf) {
      const v = viewsOf(buf, N);
      v.eta.set(sim.eta); v.etaPrev.set(sim.etaPrev); v.uc.set(sim.uc); v.vc.set(sim.vc); v.su.set(sim.su); v.sv.set(sim.sv); v.brk.set(sim.brk); v.foam.set(sim.foam);
      surf.build(sim, v);
    },
    setSwell(p) { Object.assign(swell.params, p); swell.build(); sim.rebuildSwell(); },
    // the tide raises the still-water level: every cell gets deeper, the surface (eta) is
    // measured from the new level, so the water column just thickens
    setTide(level) {
      const dl = level - core.tide; if (!dl) return;
      const d = sim.d, h = sim.h; for (let k = 0; k < N; k++) { d[k] += dl; h[k] += dl; }
      core.tide = level;
    },
    _swellTo(params) {
      if (JSON.stringify(params) === JSON.stringify(swell.params)) return false;
      swell.params = JSON.parse(JSON.stringify(params)); swell.build(); sim.rebuildSwell(); return true;
    },
    snapshot() { return takeSnapshot(sim, { tide: core.tide, swell: JSON.parse(JSON.stringify(swell.params)) }); },
    restore(s) { const ch = core._swellTo(s.swell); core.setTide(s.tide); restoreSnapshot(sim, s); return ch; },
    saveLive() { core.live = { ...saveExact(sim), tide: core.tide, swell: JSON.parse(JSON.stringify(swell.params)) }; },
    // replay keyframes (scrubbing): quantized states every second or so of the replay, to jump back to
    keys: [],
    keep() { const k = core.snapshot(); core.keys = core.keys.filter((o) => Math.abs(o.t - k.t) > 1e-6); core.keys.push(k); },
    seekKey(kt) { let best = null; for (const o of core.keys) if (o.t <= kt + 1e-6 && (!best || o.t > best.t)) best = o; if (!best) return false; core.restore(best); return true; },
    restoreLive() { const o = core.live; if (!o) return false; const ch = core._swellTo(o.swell); core.setTide(o.tide); restoreExact(sim, o); core.live = null; return ch; },
    buoy() { return sim.sample(0, DOMAIN.LZ / 2 - 60).eta; },
    // aerated water stirred up by hulls (board and ski wakes): flat list x,z,amount
    addFoam(list) {
      const { NX, NZ, DX, W, LZ } = DOMAIN, f = sim.foam;
      for (let q = 0; q < list.length; q += 3) {
        const fi = (list[q] + W / 2) / DX - 0.5, fj = (list[q + 1] + LZ / 2) / DX - 0.5, a = list[q + 2];
        const i0 = Math.floor(fi), j0 = Math.floor(fj), ti = fi - i0, tj = fj - j0;
        for (const [di, dj, wgt] of [[0, 0, (1 - ti) * (1 - tj)], [1, 0, ti * (1 - tj)], [0, 1, (1 - ti) * tj], [1, 1, ti * tj]]) {
          const i = i0 + di, j = j0 + dj; if (i < 1 || j < 1 || i >= NX - 1 || j >= NZ - 1) continue;
          const k = i + j * NX; f[k] = Math.min(Math.max(f[k], 0.3), f[k] + a * wgt); // wakes: a faint trace, never whitewater-thick
        }
      }
    },
  };
  return core;
}

if (typeof self !== 'undefined' && typeof window === 'undefined' && typeof self.postMessage === 'function') {
  let core = null;
  self.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'init') {
      core = createSimCore(m.opts);
      if (m.opts.warp) core.step(Math.round(m.opts.warp * 40), 1 / 40); // pre-roll (e.g. ?warp=40)
      self.postMessage({ type: 'ready', depth: core.depth, comps: serializeComps(core.swell), reef: { peak: REEF.peak, channel: REEF.channel, source: REEF.source }, base: { ...BASE } });
    } else if (m.type === 'step') {
      if (m.foam && m.foam.length) core.addFoam(m.foam);
      const ms = core.step(m.n, m.dt);
      if (m.keep) core.keep();
      const t1 = performance.now();
      core.write(m.buf);
      const msSurf = performance.now() - t1;
      self.postMessage({ type: 'fields', buf: m.buf, t: core.sim.t, ms, msSurf, maxEta: core.sim.stats.maxEta, buoy: core.buoy() }, [m.buf]);
    } else if (m.type === 'swell') {
      core.setSwell(m.params);
      self.postMessage({ type: 'swellChanged', comps: serializeComps(core.swell) });
    } else if (m.type === 'swe') {
      Object.assign(core.sim.opts, m.params);
    } else if (m.type === 'surf') {
      Object.assign(core.surf.params, m.params);
    } else if (m.type === 'tide') {
      core.setTide(m.level);
    } else if (m.type === 'snap') {
      const s = core.snapshot();
      self.postMessage({ type: 'snap', id: m.id, snap: s }, [s.eta.buffer, s.u.buffer, s.v.buffer, s.brk.buffer, s.foam.buffer]);
    } else if (m.type === 'replay') { // start a replay: park the live state, load the ride's
      if (!core.live) core.saveLive();
      const ch = core.restore(m.snap); core.write(m.buf); core.keys = [m.snap];
      if (ch) self.postMessage({ type: 'swellChanged', comps: serializeComps(core.swell) });
      self.postMessage({ type: 'fields', buf: m.buf, t: core.sim.t, ms: 0, msSurf: 0, maxEta: 0, buoy: core.buoy() }, [m.buf]);
    } else if (m.type === 'seek') { // scrubbing a replay: back to a keyframe
      core.seekKey(m.kt); core.write(m.buf);
      self.postMessage({ type: 'fields', buf: m.buf, t: core.sim.t, ms: 0, msSurf: 0, maxEta: 0, buoy: core.buoy() }, [m.buf]);
    } else if (m.type === 'live') { // back to the live session
      const ch = core.restoreLive(); core.write(m.buf); core.keys = [];
      if (ch) self.postMessage({ type: 'swellChanged', comps: serializeComps(core.swell) });
      self.postMessage({ type: 'fields', buf: m.buf, t: core.sim.t, ms: 0, msSurf: 0, maxEta: 0, buoy: core.buoy() }, [m.buf]);
    }
  };
}

export function serializeComps(swell) {
  return { base: { ...BASE }, dTop: swell.dTop, zTop: swell.zTop, comps: swell.comps.map((c) => ({ w: c.w, kx: c.kx, a: c.a, phase0: c.phase0, phiZ: c.phiZ, kzRow: c.kzRow, kzTop: c.kzTop })) };
}
