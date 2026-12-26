// Main-thread side of the wave solver: runs it in a Web Worker (inlined at build time
// as WORKER_SRC) with double-buffered, transferable field arrays. Falls back to running
// on the main thread if workers aren't available.
import { DOMAIN } from './sim/config.js';
import { LAYERS, viewsOf, sampleFields, sampleBlend } from './sim/fields.js';
import { createSimCore, serializeComps } from './sim/worker.js';
import { REEF, BASE } from './sim/bathymetry.js';

export class SimClient {
  constructor(opts = {}) {
    this.N = DOMAIN.NX * DOMAIN.NZ;
    this.bytes = LAYERS.length * this.N * 4;
    // Frames come back from the solver ahead of what's drawn and wait in `queue`. What's shown is
    // the pair either side of the drawn moment viewT: the older (fp, at tPrev) and the newer (f, at
    // tB), blended. `t` is the solver's own clock: the newest frame it has made.
    this.pool = [new ArrayBuffer(this.bytes)];
    this.cur = new ArrayBuffer(this.bytes);
    this.f = viewsOf(this.cur, this.N);
    this.prevBuf = null; this.fp = null; this.tPrev = 0; this.tB = 0; this.queue = []; this.viewT = null;
    this.pending = false; this.t = 0; this.ms = 0; this.msSurf = 0; this.buoy = 0; this.maxEta = 0;
    this.opts = opts; this.onFields = null; this.onCommit = null; this.mode = 'worker';
  }

  async init() {
    let ok = false;
    if (typeof Worker !== 'undefined' && typeof WORKER_SRC !== 'undefined') {
      try {
        const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
        this.worker = new Worker(url);
        const ready = await new Promise((res, rej) => {
          const to = setTimeout(() => rej(new Error('worker timeout')), 20000 + (this.opts.warp || 0) * 3000);
          this.worker.onmessage = (e) => { if (e.data.type === 'ready') { clearTimeout(to); res(e.data); } };
          this.worker.onerror = (e) => { clearTimeout(to); rej(e); };
          this.worker.postMessage({ type: 'init', opts: this.opts });
        });
        this.depth = ready.depth; this.swellInfo = ready.comps;
        // the reef/peak metadata was computed in the worker: mirror it on this thread
        Object.assign(REEF, { peak: ready.reef.peak, channel: ready.reef.channel, source: ready.reef.source }); Object.assign(BASE, ready.base);
        this.worker.onmessage = (e) => this._onMsg(e.data);
        ok = true;
      } catch (err) { console.warn('Worker unavailable, running solver on main thread', err); }
    }
    if (!ok) {
      this.mode = 'main';
      this.core = createSimCore(this.opts);
      if (this.opts.warp) this.core.step(Math.round(this.opts.warp * 60), 1 / 60);
      this.depth = Float32Array.from(this.core.depth); this.swellInfo = serializeComps(this.core.swell);
    }
    this.depth0 = Float32Array.from(this.depth); this.tide = 0; // depth below the DEM datum; the tide adds to it
    this.f.d = this.depth;
    // initial fields (wait for them so the board spawns on the real surface)
    if (this.mode === 'worker') {
      await new Promise((res) => { const prev = this.onFields; this.onFields = () => { this.onFields = prev; res(); }; this.request(1, 1 / 60); });
    } else this._stepSync(1, 1 / 60, true);
    return this;
  }

  _onMsg(m) {
    if (m.type === 'fields') {
      Object.assign(this, { ms: m.ms, msSurf: m.msSurf, buoy: m.buoy, maxEta: m.maxEta });
      this.pending = false;
      this._receive(m.buf, m.t, this._lastN === 0);
      this.onFields && this.onFields(this._lastN, this._lastDt);
    } else if (m.type === 'snap') {
      const cb = this._snapCb && this._snapCb.get(m.id); if (cb) { this._snapCb.delete(m.id); cb(m.snap); }
    } else if (m.type === 'swellChanged') {
      this.swellInfo = m.comps; this.onSwell && this.onSwell(m.comps);
    }
  }

  // a frame from the solver. A step queues it (it's shown when the drawn clock gets there); a jump
  // (replay, seek, back to live) drops everything queued and shows it at once.
  _receive(buf, t, jump) {
    this.t = t;
    if (jump) {
      for (const q of this.queue) this.pool.push(q.buf);
      this.queue.length = 0;
      if (this.prevBuf) this.pool.push(this.prevBuf);
      this.prevBuf = null; this.fp = null;
      this.pool.push(this.cur); this.cur = buf; this.f = viewsOf(buf, this.N); this.f.d = this.depth;
      this.tPrev = this.tB = t;
      this.onCommit && this.onCommit(true);
      return;
    }
    this.queue.push({ buf, t });
    if (this.viewT == null) this.setView(t); else this.setView(this.viewT);
  }
  // the drawn moment: bring the shown pair up to it from the queue
  setView(t) {
    this.viewT = t;
    while (this.queue.length && t > this.tB + 1e-9) {
      const q = this.queue.shift();
      if (this.prevBuf) this.pool.push(this.prevBuf);
      this.prevBuf = this.cur; this.fp = this.f; this.tPrev = this.tB;
      this.cur = q.buf; this.f = viewsOf(q.buf, this.N); this.f.d = this.depth; this.tB = q.t;
      this.onCommit && this.onCommit(false);
    }
  }
  _buf() { return this.pool.pop() || new ArrayBuffer(this.bytes); }

  // queue foam to stir into the solver's foam field on the next step (hull wakes)
  addFoam(x, z, a) { (this.foamQ || (this.foamQ = [])).push(x, z, a); }

  _stepSync(n, dt, initial = false) {
    if (this.mode === 'main') {
      if (this.foamQ && this.foamQ.length) { this.core.addFoam(this.foamQ); this.foamQ.length = 0; }
      const t0 = performance.now(); this.core.step(n, dt); this.ms = performance.now() - t0;
      const buf = this._buf(); this.core.write(buf);
      this.buoy = this.core.buoy(); this.maxEta = this.core.sim.stats.maxEta;
      this._receive(buf, this.core.sim.t, initial);
      if (!initial) this.onFields && this.onFields(n, dt);
    } else {
      this.request(n, dt);
    }
  }

  // keep: also store a replay keyframe after these steps (scrubbing)
  request(n, dt, keep = false) {
    if (this.mode === 'main') { const r = this._stepSync(n, dt); if (keep) this.core.keep(); return r; }
    if (this.pending) return false;
    this.pending = true; this._lastN = n; this._lastDt = dt;
    const buf = this._buf();
    const foam = this.foamQ && this.foamQ.length ? this.foamQ.splice(0) : null;
    this.worker.postMessage({ type: 'step', n, dt, buf, foam, keep }, [buf]);
    return true;
  }

  setSwell(params) {
    if (this.mode === 'main') { this.core.setSwell(params); this.swellInfo = serializeComps(this.core.swell); this.onSwell && this.onSwell(this.swellInfo); }
    else this.worker.postMessage({ type: 'swell', params });
  }
  setSWE(params) { if (this.mode === 'main') Object.assign(this.core.sim.opts, params); else this.worker.postMessage({ type: 'swe', params }); }
  setSurf(params) { if (this.mode === 'main') Object.assign(this.core.surf.params, params); else this.worker.postMessage({ type: 'surf', params }); }

  // still-water level above the DEM datum (m): the solver's depth grows by it
  setTide(level) {
    if (Math.abs(level - this.tide) < 1e-4) return;
    if (this.mode === 'main') this.core.setTide(level); else this.worker.postMessage({ type: 'tide', level });
    this._depthTo(level);
  }
  _depthTo(level) { this.tide = level; const d = this.depth, d0 = this.depth0; for (let k = 0; k < d.length; k++) d[k] = d0[k] + level; }

  // quantized solver snapshot (for replays), as a promise
  snap() {
    if (this.mode === 'main') return Promise.resolve(this.core.snapshot());
    this._snapCb = this._snapCb || new Map(); const id = (this._snapId = (this._snapId || 0) + 1);
    return new Promise((res) => { this._snapCb.set(id, res); this.worker.postMessage({ type: 'snap', id }); });
  }
  // switch the solver to a replay's snapshot / back to the live session. The tide travels
  // with the state, so the main-thread depth follows whatever the solver now has.
  replay(snap) { return this._swap({ type: 'replay', snap }, snap.tide); }
  live(tide) { return this._swap({ type: 'live' }, tide); }
  // scrubbing a replay: jump the solver back to its keyframe at or before kt
  seek(kt) { return this._swap({ type: 'seek', kt }, this.tide); }
  _swap(msg, tide) {
    if (this.pending) return false;
    if (this.mode === 'main') {
      if (msg.type === 'replay') { if (!this.core.live) this.core.saveLive(); this.core.restore(msg.snap); this.core.keys = [msg.snap]; }
      else if (msg.type === 'seek') this.core.seekKey(msg.kt);
      else { this.core.restoreLive(); this.core.keys = []; }
      this.swellInfo = serializeComps(this.core.swell); this.onSwell && this.onSwell(this.swellInfo);
      this._depthTo(tide); const buf = this._buf(); this.core.write(buf); this._receive(buf, this.core.sim.t, true);
      this.onFields && this.onFields(0, 0);
      return true;
    }
    this.pending = true; this._lastN = 0;
    const buf = this._buf();
    this.worker.postMessage({ ...msg, buf, tide }, [buf]);
    this._depthTo(tide);
    return true;
  }

  // Board physics (and everything else on this thread) samples the water through this: at viewT,
  // blended between the last two solver frames exactly as the water is drawn. Floating things on
  // the newest frame instead put them on water up to a couple of steps ahead of what's shown, and
  // each new frame then jolted them.
  blendAt(t) {
    const span = this.tB - this.tPrev;
    if (t == null || !this.fp || span < 1e-6) return 1;
    return Math.max(0, Math.min(1, (t - this.tPrev) / span));
  }
  sample(x, z, out = {}) {
    const a = this.blendAt(this.viewT);
    return a >= 1 ? sampleFields(this.f, x, z, out) : sampleBlend(this.fp, this.f, a, x, z, out);
  }
}
