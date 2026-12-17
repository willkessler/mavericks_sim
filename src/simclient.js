// Main-thread side of the wave solver: runs it in a Web Worker (inlined at build time
// as WORKER_SRC) with double-buffered, transferable field arrays. Falls back to running
// on the main thread if workers aren't available.
import { DOMAIN } from './sim/config.js';
import { LAYERS, viewsOf, sampleFields } from './sim/fields.js';
import { createSimCore, serializeComps } from './sim/worker.js';
import { REEF, BASE } from './sim/bathymetry.js';

export class SimClient {
  constructor(opts = {}) {
    this.N = DOMAIN.NX * DOMAIN.NZ;
    this.bytes = LAYERS.length * this.N * 4;
    this.spare = new ArrayBuffer(this.bytes);
    this.cur = new ArrayBuffer(this.bytes);
    this.f = viewsOf(this.cur, this.N);
    this.pending = false; this.t = 0; this.ms = 0; this.msSurf = 0; this.buoy = 0; this.maxEta = 0;
    this.opts = opts; this.onFields = null; this.mode = 'worker';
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
      this.depth = this.core.depth; this.swellInfo = serializeComps(this.core.swell);
    }
    this.f.d = this.depth;
    // initial fields (wait for them so the board spawns on the real surface)
    if (this.mode === 'worker') {
      await new Promise((res) => { const prev = this.onFields; this.onFields = () => { this.onFields = prev; res(); }; this.request(1, 1 / 60); });
    } else this._stepSync(1, 1 / 60, true);
    return this;
  }

  _onMsg(m) {
    if (m.type === 'fields') {
      this.spare = this.cur; this.cur = m.buf; this.f = viewsOf(this.cur, this.N); this.f.d = this.depth;
      Object.assign(this, { t: m.t, ms: m.ms, msSurf: m.msSurf, buoy: m.buoy, maxEta: m.maxEta });
      this.pending = false;
      this.onFields && this.onFields(this._lastN, this._lastDt);
    } else if (m.type === 'swellChanged') {
      this.swellInfo = m.comps; this.onSwell && this.onSwell(m.comps);
    }
  }

  // queue foam to stir into the solver's foam field on the next step (hull wakes)
  addFoam(x, z, a) { (this.foamQ || (this.foamQ = [])).push(x, z, a); }

  _stepSync(n, dt, initial = false) {
    if (this.mode === 'main') {
      if (this.foamQ && this.foamQ.length) { this.core.addFoam(this.foamQ); this.foamQ.length = 0; }
      const t0 = performance.now(); this.core.step(n, dt); this.ms = performance.now() - t0;
      this.core.write(this.cur); this.f = viewsOf(this.cur, this.N); this.f.d = this.depth;
      this.t = this.core.sim.t; this.buoy = this.core.buoy(); this.maxEta = this.core.sim.stats.maxEta;
      if (!initial) this.onFields && this.onFields(n, dt);
    } else {
      this.request(n, dt);
    }
  }

  request(n, dt) {
    if (this.mode === 'main') return this._stepSync(n, dt);
    if (this.pending) return false;
    this.pending = true; this._lastN = n; this._lastDt = dt;
    const buf = this.spare; this.spare = null;
    const foam = this.foamQ && this.foamQ.length ? this.foamQ.splice(0) : null;
    this.worker.postMessage({ type: 'step', n, dt, buf, foam }, [buf]);
    return true;
  }

  setSwell(params) {
    if (this.mode === 'main') { this.core.setSwell(params); this.swellInfo = serializeComps(this.core.swell); this.onSwell && this.onSwell(this.swellInfo); }
    else this.worker.postMessage({ type: 'swell', params });
  }
  setSWE(params) { if (this.mode === 'main') Object.assign(this.core.sim.opts, params); else this.worker.postMessage({ type: 'swe', params }); }
  setSurf(params) { if (this.mode === 'main') Object.assign(this.core.surf.params, params); else this.worker.postMessage({ type: 'surf', params }); }

  // Board physics samples the latest fields through this
  sample(x, z, out = {}) { return sampleFields(this.f, x, z, out); }
}
