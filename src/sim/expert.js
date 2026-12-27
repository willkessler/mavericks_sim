// Expert big-wave surfer. A controller that only touches board.input — the same
// paddle / lean / steer / pop-up / duck-dive / tow inputs a player has — and so is
// bound by exactly the same board + wave physics. What makes it "expert" is reading
// the ocean: picking set waves, positioning for the peak, timing the paddle-in,
// and holding a line on the face ahead of the breaking section.
//
// Wave-relative frame at the board: d = downhill (down the face), a = along the
// wave toward the shoulder (+x side: Mavericks is a right).
import { clamp, smoothstep, DOMAIN, cellX, cellZ } from './config.js';
import { REEF } from './bathymetry.js';
import { SKI } from './ski.js';

const DEG = Math.PI / 180;
const MEM_KEY = 'mav.expert.v3';
// crest elevation (m) -> rough face height (ft): a set face is ~1.6x its crest elevation
const FT_PER_CREST = 1.6 * 3.28;
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

export class Expert {
  constructor(board, sim, opts = {}) {
    this.b = board; this.sim = sim;
    this.o = Object.assign({
      goAmp: 1.8,          // min crest elevation (m) at the scout point to go
      lineup: { x: +(globalThis.process?.env?.LX ?? -100), z: +(globalThis.process?.env?.LZ ?? 112) },
      patrolSki: true,     // water patrol jet ski brings the surfer back from the channel
      mode: 'tow',         // 'tow' (XXL tow-in: ski whips him in) or 'paddle'
      nerve: 1.0,          // >1 sits deeper / takes later drops
    }, opts);
    this.phase = 'wait'; this.phaseT = 0; this.t = 0;
    this.ski = opts.ski || null; this.skiMode = 'station'; this.skiT = 0; this.skiPath = null;
    this.s = {}; this.events = [];
    this.scout = { prev: 0, prev2: 0, crests: [] };
    this.target = null; // chosen wave
    this.stats = { waves: 0, rides: [], wipeouts: 0, missed: 0, maxSpeed: 0 };
    this.ride = null;
    this.yawPrev = 0;
    this.waveDir = { x: -0.26, z: -0.97 };
    let saved = null;
    try { saved = globalThis.localStorage && JSON.parse(globalThis.localStorage.getItem(MEM_KEY) || 'null'); } catch (e) { saved = null; }
    this.mem = saved && typeof saved.depth === 'number' && saved.peak ? saved : { depth: 24, release: 0.22, n: 0, peak: { x: REEF.peak.x, z: REEF.peak.z, seen: 0 } };
    // a read that wandered off the reef (old frame, a freak inside break) isn't a lineup
    if (Math.hypot(this.mem.peak.x - REEF.peak.x, this.mem.peak.z - REEF.peak.z) > 160) this.mem.peak = { x: REEF.peak.x, z: REEF.peak.z, seen: 0 };
  }

  say(text, kind = 'info') { this.events.push({ t: this.t, text, kind }); }
  setPhase(p) { if (p !== this.phase) { if (p === 'towIn' || p === 'turn' || p === 'wait') { this.lastGoT = this.t; this._lullSaid = false; } this.phase = p; this.phaseT = 0; } }

  // -------- ocean reading --------
  eta(x, z) { return this.sim.sample(x, z, this.s).eta; }

  // nearest incoming crest seaward of (x,z): returns {D, h} or null
  incoming(x, z, maxD = 150) {
    let prev = this.eta(x, z), rising = false;
    for (let D = 3; D <= maxD; D += 3) {
      const e = this.eta(x - 0.14 * D, z + D);
      if (e > prev) rising = true;
      else if (rising && prev > 0.7) return { D: D - 3, h: prev };
      prev = e;
    }
    return null;
  }

  faceFrame(x, z) {
    const s = this.s; let gx = 0, gz = 0;
    for (const [ox, oz] of [[0, 0], [2.5, 0], [-2.5, 0], [0, 2.5], [0, -2.5]]) { this.sim.sample(x + ox, z + oz, s); gx += s.gx; gz += s.gz; }
    gx /= 5; gz /= 5;
    const slope = Math.hypot(gx, gz);
    let dx = -gx, dz = -gz;
    if (slope < 0.03) { dx = 0; dz = -1; } else { dx /= slope; dz /= slope; }
    let ax = -dz, az = dx; if (ax < 0) { ax = -ax; az = -az; }
    // where am I on the face? sample across it
    let hi = -1e9, lo = 1e9;
    for (let q = -24; q <= 24; q += 3) { const e = this.eta(x + dx * q, z + dz * q); if (e > hi) hi = e; if (e < lo) lo = e; }
    const e0 = this.eta(x, z);
    const H = hi - lo, frac = H > 0.4 ? (e0 - lo) / H : 0;
    // breaking water behind (toward the peak) and ahead (a closing section)
    const brkAt = (px, pz) => { this.sim.sample(px, pz, s); return s.brk > 0.4 || (s.foam > 0.6 && s.brk > 0.15); };
    let behind = 99, ahead = 99;
    for (let q = 3; q <= 45; q += 3) {
      if (behind === 99 && (brkAt(x - ax * q, z - az * q) || brkAt(x - ax * q - dx * 5, z - az * q - dz * 5))) behind = q;
      if (ahead === 99 && (brkAt(x + ax * q, z + az * q) || brkAt(x + ax * q - dx * 5, z + az * q - dz * 5))) ahead = q;
    }
    return { dx, dz, ax, az, slope, H, frac, behind, ahead, e0 };
  }

  // height of the face through a point, sampled across it along the fall line ff gives
  _faceH(x, z, ff) {
    let hi = -1e9, lo = 1e9;
    for (let q = -24; q <= 24; q += 4) { const e = this.eta(x + ff.dx * q, z + ff.dz * q); if (e > hi) hi = e; if (e < lo) lo = e; }
    return hi - lo;
  }

  heading() { const f = this.b.forward(); return Math.atan2(f.x, f.z); }

  steerTo(h, gain = 2.2) {
    const b = this.b, e = wrap(h - this.heading());
    const yaw = b.w.dot(b.up()), spd = b.speed();
    // positive steer = right turn = heading decreasing. Gentler and more damped at speed:
    // the rail bites harder the faster you go, and a turn takes a moment to build (he leans
    // in, then the board follows), so he lets it come rather than cranking the rail over.
    const g = gain / (1 + spd / 7);
    const raw = clamp(-e * g + yaw * (0.25 + spd * 0.03), -1, 1);
    // smooth hands: a rider doesn't flick rail-to-rail every few milliseconds
    const k = Math.min(1, (this._dt || 1 / 60) * 6);
    this.steerOut = (this.steerOut || 0) + (raw - (this.steerOut || 0)) * k;
    b.input.steer = this.steerOut;
    return e;
  }

  // how far he'll lower his standards: nothing for the first 40 s after a wave, then up to
  // 1.4 m of crest over the next 70 s of waiting
  _patience() {
    const idle = this.t - (this.lastGoT ?? 0), p = clamp((idle - 40) / 70, 0, 1) * 1.4;
    if (p > 0.7 && !this._lullSaid && this.phase === 'wait') { this._lullSaid = true; this.say('Long lull — they\'ll take a smaller one', 'set'); }
    return p;
  }

  // -------- main update (call at physics or frame rate) --------
  update(dt) {
    this.t += dt; this.phaseT += dt; this._dt = dt;
    const b = this.b, inp = b.input, o = this.o;
    inp.popup = false; inp.duck = false; inp.tow = false; inp.towSpeed = undefined; inp.paddle = 0; inp.back = 0; inp.steer = 0; inp.pump = 0;
    this._scout();
    this._watchBreaks();

    this._surfer(dt);
    if (this.ski) this._driveSki(dt);
  }

  setSki(m) { if (m !== this.skiMode) { this.skiMode = m; this.skiT = 0; this.skiPath = null; } }

  _surfer(dt) {
    const b = this.b, inp = b.input, o = this.o;
    if (b.state === 'wiped') {
      if (this.phase !== 'wiped') {
        this.stats.wipeouts++; this._endRide('wipeout'); this.setPhase('wiped');
        if (this.ski && !['rescue', 'pickup'].includes(this.skiMode)) this.setSki('rescue');
      }
      // surfaced: swim/paddle away from the impact zone while the ski comes
      if (b.wipe && b.wipe.surfaced && this.phaseT > 1) { this.sim.sample(b.wipe.rider.x, b.wipe.rider.z, this.s); if (this.s.brk < 0.3 && !this.ski) inp.paddle = 1; }
      return;
    }
    if (this.phase === 'wiped') this.setPhase(b.attach ? 'onSki' : 'afterRide');
    if (b.attach && this.phase !== 'onSki' && this.phase !== 'wait') this.setPhase('onSki');

    const x = b.pos.x, z = b.pos.z;
    switch (this.phase) {
      case 'wait': return o.mode === 'tow' ? this._towWait(x, z) : this._wait(x, z);
      case 'towIn': return this._towIn(x, z);
      case 'turn': case 'paddleIn': return this._paddleIn(x, z);
      case 'drop': case 'bottomTurn': case 'trim': case 'exit': return this._ride(x, z, dt);
      case 'afterRide': return this._toChannel(x, z);
      case 'onSki': return;
    }
  }

  // Watch where set waves actually start breaking and keep a running estimate of the peak.
  // That's how a surfer finds the lineup on a given day (swell direction and size move it).
  _watchBreaks() {
    if (this.t - (this._wbT || -9) < 0.5) return; this._wbT = this.t;
    const f = this.sim.f || this.sim; if (!f || !f.brk) return;
    const { NX, NZ } = DOMAIN; let best = null;
    for (let j = 8; j < NZ - 30; j += 3) for (let i = 10; i < NX - 10; i += 3) {
      const k = i + j * NX;
      // the outside break of a set wave: fresh (little foam yet), big, and the most seaward one
      const z = cellZ(j);
      if (z < REEF.peak.z - 150 || Math.abs(cellX(i) - REEF.peak.x) > 220) continue;
      if (f.brk[k] > 0.5 && f.foam[k] < 0.3 && f.eta[k] > this.o.goAmp && (!best || z > best.z)) best = { x: cellX(i), z, h: f.eta[k] };
    }
    if (!best) return;
    // one sample per wave event: the biggest fresh break within the next few seconds
    if (this._brkEv && this.t - this._brkEv.t < 5) { if (best.z > this._brkEv.z) Object.assign(this._brkEv, best); return; }
    if (this._brkEv) this._learnPeak(this._brkEv);
    this._brkEv = { ...best, t: this.t };
  }

  _learnPeak(ev) {
    const P = this.mem.peak, before = { ...P }, w = 0.2;
    P.x += (ev.x - P.x) * w; P.z += (ev.z - P.z) * w; P.seen = (P.seen || 0) + 1;
    const off = Math.hypot(P.x - REEF.peak.x, P.z - REEF.peak.z); // the reef doesn't move: keep the read on it
    if (off > 160) { P.x = REEF.peak.x + (P.x - REEF.peak.x) * 160 / off; P.z = REEF.peak.z + (P.z - REEF.peak.z) * 160 / off; }
    const moved = Math.hypot(P.x - (this._peakSaid?.x ?? before.x), P.z - (this._peakSaid?.z ?? before.z));
    if (moved > 35) {
      const out = P.z - (this._peakSaid?.z ?? before.z);
      this.say(out > 10 ? 'The sets are breaking further out — he moves the lineup outside' : out < -10 ? 'Sets breaking further in today — he moves the lineup inside' : 'He shifts the lineup over to where the sets are peaking', 'learn');
      this._peakSaid = { x: P.x, z: P.z };
    }
    this._save();
  }

  _save() { try { globalThis.localStorage && globalThis.localStorage.setItem(MEM_KEY, JSON.stringify(this.mem)); } catch (e) { /* storage unavailable */ } }

  _scout() {
    // a buoy-like point outside the peak: log crests as they pass (sets!)
    const e = this.eta(this.mem.peak.x + 10, Math.min(this.mem.peak.z + 150, DOMAIN.LZ / 2 - 60)), sc = this.scout;
    if (sc.prev > sc.prev2 && sc.prev > e && sc.prev > 1) {
      sc.crests.push({ t: this.t, h: sc.prev }); if (sc.crests.length > 12) sc.crests.shift();
      const recent = sc.crests.filter((c) => this.t - c.t < 60);
      if (sc.prev > this.o.goAmp && recent.filter((c) => c.h > this.o.goAmp).length === 1) this.say('Set on the horizon', 'set');
    }
    sc.prev2 = sc.prev; sc.prev = e;
  }

  _hold(x, z, hx, hz, faceH) {
    // paddle back toward a spot; otherwise sit facing the horizon
    const dx = hx - x, dz = hz - z, dist = Math.hypot(dx, dz), inp = this.b.input;
    if (dist > 7) { this.steerTo(Math.atan2(dx, dz), 1.5); if (Math.abs(wrap(Math.atan2(dx, dz) - this.heading())) < 0.6) inp.paddle = 1; }
    else this.steerTo(faceH, 1.2);
  }

  _wait(x, z) {
    const o = this.o, inc = this.incoming(x, z);
    // sit a little deeper for bigger waves
    const P = this.paddleSpot, sitZ = P.z + (inc ? clamp((inc.h - o.goAmp) * 5, 0, 18) : 0);
    this._hold(x, z, P.x, sitZ, this.faceSwell);
    if (inc && inc.D < 120) {
      // whitewater coming at the lineup? duck under it
      this.sim.sample(x, z + 8, this.s);
      if (this.s.brk > 0.45 && this.s.foam > 0.3) { this.b.input.duck = true; return; }
      if (inc.h > o.goAmp - 0.6 * this._patience() && inc.D < 95) {
        this.target = { h: inc.h, t: this.t };
        this.stats.waves++;
        this.say(`Turns for a set wave — ~${Math.round(inc.h * FT_PER_CREST)} ft face coming`, 'go');
        this.setPhase('turn');
      }
    }
  }

  // ---- tow-in: the ski drags him along the wave and he lets go on the face at wave speed
  // where he waits: computed from where he has seen the sets break (mem.peak)
  // Where the team waits: outside where he's *seen* the sets break (that read moves out on bigger
  // days because bigger waves break in deeper water), plus the run-up the tow needs: ~7 s of wave travel
  get towSpot() {
    const P = this.mem.peak, d = this.sim.sample(P.x, P.z, this.s).depth || 14, c = Math.sqrt(9.81 * Math.max(6, d));
    return { x: P.x + 15, z: P.z + clamp(c * 7.5, 80, 110) };
  }
  get paddleSpot() { const P = this.mem.peak; return { x: P.x + 18, z: P.z - 8 }; }
  get faceSwell() { return Math.atan2(-this.waveDir.x, -this.waveDir.z); } // face into the incoming swell

  get channel() { return REEF.channel || { x: REEF.peak.x + 310, z: REEF.peak.z - 50 }; }

  // every crest seaward of (x,z) out to maxD: [{D, h}] nearest first
  crestsSeaward(x, z, maxD = 420) {
    const out = []; let p2 = -9, p1 = this.eta(x, z);
    for (let D = 4; D <= maxD; D += 4) {
      const e = this.eta(x - 0.14 * D, z + D);
      if (p1 > p2 && p1 >= e && p1 > 0.8) out.push({ D: D - 4, h: p1 });
      p2 = p1; p1 = e;
    }
    return out;
  }

  _towWait(x, z) {
    const o = this.o, L = this.towSpot, b = this.b;
    // the team waits together: surfer doubled up behind the driver, holding station off the peak
    if (!this.ski) { if (b.state !== 'prone') { if (b.speed() < 5) b.sitDown(); return; } }
    const hold = (h) => { this.stationH = h; };
    // in the water on the rope, waiting for the wave: keep the handle, face along the rope
    if (this.inWater && this.ski && !b.attach) {
      b.input.tow = true; const hp = this.ski.point(1.6); this.steerTo(Math.atan2(hp.x - x, hp.z - z), 1.2);
      this.inWaterT = (this.inWaterT || 0) + (this._dt || 1 / 60);
    }
    let cr = this.crestsSeaward(x, z);
    // tow teams only go on real set waves — but after a long lull they'll take a smaller one
    const go = o.goAmp + 2.2 - this._patience();
    // waves he has decided to let through: track them in and ignore them until they've passed
    if (this._skip) {
      const sD = this._skip.D0 - 14 * (this.t - this._skip.t0);
      if (sD < -25) this._skip = null; else cr = cr.filter((c) => c.D > sD + 35);
    }
    const inc = cr[0];
    // crests grow a lot as they shoal in, so a set wave still looks small 250 m out
    const coming = inc && inc.D < 280 && inc.D >= 30 && inc.h > go - 1.7 * Math.min(1, (inc.D - 40) / 160);
    if (!coming) {
      hold(this.faceSwell); this.lineup = false; if (!this._skip && !cr.some((c) => c.h > go && c.D < 300)) this._skipped = 0;
      // the wave never came: climb back on and wait
      if (this.inWater && this.inWaterT > 25 && this.ski) { this.inWater = false; b.input.tow = false; b.attachTo(this.ski, 'seat'); this.say('False alarm — climbs back on the ski', 'info'); }
      return;
    }
    // a set: is there a better one right behind this one? (often the 2nd or 3rd is the bomb)
    const behind = cr.slice(1).filter((c) => c.D < inc.D + 330);
    const bigger = behind.find((c) => c.h > inc.h * 1.35 && c.h > go + 1);
    if (bigger && !(this._skipped >= 1) && inc.h < go + 2) {
      this._skipped = (this._skipped || 0) + 1; this._skip = { D0: inc.D, t0: this.t };
      this.say(`Lets that one go — a bigger one behind it (~${Math.round(bigger.h * FT_PER_CREST)} ft)`, 'set');
      hold(this.faceSwell); this.lineup = false; return;
    }
    // this is the one. The driver idles the ski round to face the ride (a PWC needs way on to
    // turn), the surfer slides off behind it on the full length of rope, then they launch at ~85 m
    const w = this.waveDir, rideH = Math.atan2(w.x - 0.5 * w.z, w.z + 0.5 * w.x);
    if (inc.D > (this.ski ? 85 : 75)) {
      hold(rideH); this.lineup = true;
      if (this.ski && !this.inWater && b.attach === 'seat' && Math.abs(wrap(this.ski.h - rideH)) < 0.4) {
        const k = this.ski, p = k.point(SKI.rope - 1.5);
        b.attachTo(k, null); b.respawn(p.x, p.z, k.h); this.inWater = true; this.inWaterT = 0;
        this.say('Ski lined up — he slides off into the water and takes the rope', 'go');
      }
      return;
    }
    // late: if the ski is roughly pointed the right way, go anyway (surfer straight in on the rope
    // behind it); only a ski still facing out to sea lets it pass rather than whip him round
    if (this.ski && !this.inWater) {
      if (Math.abs(wrap(this.ski.h - rideH)) < 1.0 && b.attach === 'seat') {
        const k = this.ski, p = k.point(SKI.rope - 1.5); b.attachTo(k, null); b.respawn(p.x, p.z, k.h);
        this.say('Late — he jumps straight onto the rope', 'go');
      } else { this._skip = { D0: inc.D, t0: this.t }; this.say('Not lined up in time — they let it pass', 'info'); hold(this.faceSwell); return; }
    }
    const nth = ['', ' — second wave of the set', ' — third wave of the set'][this._skipped || 0];
    this._skipped = 0; this._skip = null;
    this.target = { h: inc.h, t: this.t, D: inc.D }; this.stats.waves++;
    // into the water with the board, feet in the straps, handle in hand — the driver hits it
    if (this.ski) { this.inWater = false; this.lineup = false; this.setSki('tow'); }
    this.say(`Ski swings him into position — ~${Math.round(inc.h * FT_PER_CREST)} ft${nth}`, 'go');
    this.peak = null; this._metCrest = false; this.backT = 0; this.towDir = undefined; this.towH = undefined; this.setPhase('towIn');
  }

  // where's the crest relative to me, along the swell direction? (+ = seaward / behind)
  crestOffset(x, z) {
    let best = -1e9, q0 = 0;
    for (let q = -50; q <= 70; q += 2) { const e = this.eta(x - 0.25 * q, z + q); if (e > best) { best = e; q0 = q; } }
    return { q: q0, h: best };
  }

  // Read the incoming wave: where along its crest will it peak (break first)? Score each
  // crest point by how tall it stands for the depth and how steep its face already is.
  // scan a crest for its peak (highest relative to depth, steepest): x in [x0-span, x0+span] at row z
  findPeak(x0, z, span = 110, step = 10) {
    const s = this.s, w = this.waveDir;
    let best = null;
    for (let L = -span; L <= span; L += step) {
      const px = x0 + L, cr = this.crestOffset(px, z);
      if (cr.h < 1.2) continue;
      const cx = px - 0.25 * cr.q, cz = z + cr.q;
      this.sim.sample(cx, cz, s); const dep = Math.max(3, s.depth);
      this.sim.sample(cx + w.x * 6, cz + w.z * 6, s); const slope = Math.hypot(s.gx, s.gz);
      const score = cr.h / dep + 1.5 * slope - Math.abs(L) * 0.0015;
      if (!best || score > best.score) best = { x: cx, z: cz, h: cr.h, score, slope };
    }
    return best;
  }

  // follow one peak as the wave travels: predict it forward, re-find it nearby, smooth
  _trackPeak(x, z, c) {
    const w = this.waveDir;
    if (!this.peak) {
      // first look: scan the whole crest, biased toward where he has seen the sets break
      // the crest he's going for is still out the back: scan that one
      const zc = z + (this.target?.D ?? 0) * 0.97, xc = x - 0.14 * (this.target?.D ?? 0);
      const p = this.findPeak(0.5 * (xc + this.mem.peak.x), zc, 120, 8);
      if (p) { this.peak = p; this.peakT = this.t; }
      return;
    }
    const age = this.t - this.peakT;
    if (age < 0.25) return;
    const pred = { x: this.peak.x + w.x * c * age, z: this.peak.z + w.z * c * age };
    const p = this.findPeak(pred.x, pred.z, 14, 3.5);
    if (p && Math.abs(p.z - pred.z) < 20) {
      const a = 0.25;
      this.peak = { x: pred.x + (p.x - pred.x) * a, z: pred.z + (p.z - pred.z) * a, h: p.h, slope: p.slope };
    } else this.peak = { ...this.peak, x: pred.x, z: pred.z };
    // a peak doesn't run sideways along the reef: keep it near where he's seen them break
    const lx = this.mem.peak.x; this.peak.x = clamp(this.peak.x, lx - 90, lx + 90);
    this.peakT = this.t;
  }

  _towIn(x, z) {
    const b = this.b, inp = b.input, ff = this.faceFrame(x, z), m = this.mem;
    // he let go to stay on his feet: if it was because he was out-running the ski on the face,
    // the wave has him — ride it; otherwise it's a blown tow
    if (b.ropeDropped && !(b.ropeOvertook && b.state === 'standing' && ff.dz < -0.3 && ff.H > 2.5)) { this.stats.missed++; this._abortTow(); return; }
    const hs = Math.hypot(b.vel.x, b.vel.z), w = this.waveDir, perp = { x: -w.z, z: w.x }; // perp points to +x-ish (shoulder)
    if (perp.x < 0) { perp.x = -perp.x; perp.z = -perp.z; }
    const c = this._crestSpeed(x, z);
    this._trackPeak(x, z, c);
    if (this.peak) {
      // the peak moves with the wave; aim for the face just off its shoulder, "depth" metres from it
      const age = this.t - this.peakT, P = { x: this.peak.x + w.x * c * age, z: this.peak.z + w.z * c * age };
      const T = { x: P.x + perp.x * m.depth + w.x * 7, z: P.z + perp.z * m.depth + w.z * 7 };
      const rx = T.x - x, rz = T.z - z, along = rx * w.x + rz * w.z, lat = rx * perp.x + rz * perp.z;
      const tArr = -along / c; // seconds until the face reaches him
      // idle in front of it, then wind up to wave speed as it arrives (ski: ~5 m/s²)
      // the line: down the face on a ~35° diagonal toward the shoulder (the way he'll ride), so the
      // ski builds his speed going downhill instead of swinging across the face; only small nudges
      // toward his mark off the peak
      const rd = this.towDir ?? (this.towDir = lat >= -10 ? 1 : -1);
      // Before the face arrives: idle ahead of it, winding up on a ~35° diagonal as it comes.
      // Once it's under him: match the wave's shoreward speed so he *stays* on the upper face while
      // it stands up (too low → ease off and let it catch him; too high → push on), and get his
      // speed from running along it toward the shoulder (~1.2× wave speed overall).
      // "on it" = a real face under him, not the trough in front of it
      const cq0 = this.crestOffset(x, z).q, onIt = ff.dz < -0.3 && ff.frac > 0.2 && ff.slope > 0.12 && ff.H > 2.5 && cq0 < 30;
      void tArr;
      let vShore, vLat;
      if (!onIt) { const tc = Math.max(0, cq0 - 8) / c, v = c * clamp(1.3 - tc / 3.5, 0.15, 1.05); vShore = v * 0.82; vLat = rd * v * 0.57; }
      else { vShore = c + clamp(7 * (ff.frac - 0.6), -3.5, 3); vLat = rd * c * 0.7 + clamp(lat * 0.04, -2, 2); }
      const vm0 = Math.hypot(vShore, vLat), sc = vm0 > 19 ? 19 / vm0 : 1;
      const vx = (w.x * vShore + perp.x * vLat) * sc, vz = (w.z * vShore + perp.z * vLat) * sc;
      inp.tow = true; inp.towSpeed = Math.max(3, Math.hypot(vx, vz));
      if (this.ski) {
        // the driver sets course and pace; the surfer rides the rope line behind
        // keep the ski one rope-length ahead along the course he needs, so the rope pulls him that way
        const hp = this.ski.point(1.6);
        const vm = Math.max(3, Math.hypot(vx, vz)), ux = vx / vm, uz = vz / vm, k = this.ski;
        const Tk = { x: x + ux * 14, z: z + uz * 14 }, e = (Tk.x - k.x) * ux + (Tk.z - k.z) * uz;
        const lat = (Tk.x - k.x) * uz - (Tk.z - k.z) * ux; // + = target is to the right of the course
        // the driver changes course smoothly (≤25°/s): no swinging the rope across the face
        const want = Math.atan2(ux, uz) + clamp(lat * 0.03, -0.35, 0.35);
        this.towH = this.towH === undefined ? k.h : this.towH + clamp(wrap(want - this.towH), -25 * DEG * (this._dt || 1 / 60), 25 * DEG * (this._dt || 1 / 60));
        this.towCmd = { h: this.towH, v: clamp(vm + clamp(e * 0.6, -4, 5), 2, 21) };
        // rope way off his line (ski swinging across, or he's overtaking it): drop it — never get cracked like a whip
        const rx = hp.x - x, rz = hp.z - z, rl = Math.hypot(rx, rz) || 1, f = b.forward(), cosA = (rx * f.x + rz * f.z) / rl;
        // rope swinging off his line: the driver eases off to unload it while he re-aims; only if it
        // stays bad does he let go
        if (b.ropeTaut && cosA < 0.35) this.towCmd.v *= 0.75;
        // ...but once the wave has them, never slower than he's coming up behind it: a slack rope
        // on the face means he's catching the ski, and a driver who brakes then runs him over his
        // own rope (before that, easing off to let the wave catch them is the plan)
        const kf = k.fwd(), hisV = b.vel.x * kf.x + b.vel.z * kf.z, hd = Math.hypot(hp.x - x, hp.z - z) || 1;
        const closingK = ((b.vel.x - k.vx) * (hp.x - x) + (b.vel.z - k.vz) * (hp.z - z)) / hd;
        if (onIt && hd < SKI.rope - 2 && closingK > 1 && hisV > 8) this.towCmd.v = Math.max(this.towCmd.v, Math.min(21, hisV + 1.5));
        this.badRopeT = this.phaseT > 2 && b.ropeTaut && cosA < 0.0 ? (this.badRopeT || 0) + (this._dt || 1 / 60) : 0;
        if (this.badRopeT > 1.5) { this.badRopeT = 0; this.say('Rope angle goes bad — he drops the handle', 'warn'); this.stats.missed++; this._abortTow(); return; }
        this.steerTo(Math.atan2(hp.x - x, hp.z - z), 2.2);
      } else this.steerTo(Math.atan2(vx, vz), 1.5);
      this.towDist = Math.hypot(rx, rz);
      const front = ff.dz < -0.3;
      // let go when he's on the steepening face near his mark — or, on a big one, anywhere it's
      // already steep enough under him (the driver won't wait for a perfect spot and lose the wave)
      const onMark = this.towDist < 20 && Math.abs(lat) < 14, bigSteep = ff.H > 4 && Math.abs(lat) < 45 && this.phaseT > 6;
      // he lets go high on the face as it stands up — near the top, where the drop is
      const high = ff.frac > 0.4 && ff.frac < 0.95, steep = ff.slope > Math.max(m.release, 0.28);
      // the wave has him (rope gone slack, he's out-running the ski on the face): let go now
      const surfing = front && ff.slope > 0.25 && !b.ropeTaut && hs > 12 && ff.frac > 0.25 && this.phaseT > 2;
      // he's running up on the ski (faster than it, the rope going slack): let go now, whatever
      // the spot — hold on and he overtakes it and the rope yanks him backwards off the board
      let overtaking = b.ropeDropped; // (his reflex already let go)
      if (this.ski) {
        const k = this.ski, hp = k.point(SKI.hitchBack), dx = hp.x - x, dz = hp.z - z, d = Math.hypot(dx, dz) || 1;
        const closing = ((b.vel.x - k.vx) * dx + (b.vel.z - k.vz) * dz) / d;
        overtaking = overtaking || (b.state === 'standing' && d < SKI.rope - 3 && closing > 1.5 && hs > 10 && this.phaseT > 2);
      }
      if (overtaking && !(front && ff.H > 2.5 && ff.frac > 0.1)) { this.say('Running up on the ski off the wave — drops the rope', 'warn'); this.stats.missed++; this._abortTow(); return; }
      const downish = (b.vel.x * ff.dx + b.vel.z * ff.dz) / Math.max(1, hs) > 0.3; // already angled down the face
      void onMark; void bigSteep; void high; void steep;
      // how close is the face above him to folding? (the solver breaks at slope ~0.45 or crest ~0.5–0.68× depth)
      const cr = this.crestOffset(x, z); this.sim.sample(x - 0.25 * cr.q, z + cr.q, this.s);
      const ripe = Math.max(ff.slope / 0.45, cr.h / Math.max(3, 0.5 * this.s.depth)), brkNear = this.s.brk;
      this.ripe = ripe;
      // the sweet spot: ~75% of the way to folding, high on the face, already faster than the wave
      const sweet = front && ripe > 0.75 && ff.frac > 0.4 && ff.frac < 0.9 && hs > c + 1 && downish;
      // late: it's starting to go — get off the rope now or lose it
      const late = front && (ripe > 0.95 || brkNear > 0.15) && ff.frac > 0.25 && hs > 10;
      if (((sweet || late) && this.phaseT > 1.5) || surfing || overtaking) {
        inp.tow = false; if (this.ski) this.setSki('clear');
        const ang = Math.acos(clamp((b.vel.x * ff.dx + b.vel.z * ff.dz) / Math.max(1, hs), -1, 1));
        this.ride = { t0: this.t, h: ff.H, x0: x, maxSpd: 0, tow: true, depth: m.depth, dir: this.towDir, A: clamp(ang, 10 * DEG, 70 * DEG) };
        this.say(overtaking && !sweet && !late && !surfing ? `He's faster than the ski — lets go at ${Math.round(hs * 2.237)} mph` : `Lets go ${Math.round(m.depth)} m off the peak at ${Math.round(hs * 2.237)} mph${late && !sweet ? ' — late, it\'s starting to pitch' : ''}`, 'ride');
        this.setPhase('drop'); return;
      }
    } else if (b.ropeDropped) { this.stats.missed++; this._abortTow(); return; }
    else { this.steerTo((180 - 15) * DEG, 1.4); inp.tow = true; this.towCmd = { h: (180 - 15) * DEG, v: 8 }; }
    // the crest went past and he's on its back: the wave outran the ski — back to station
    const cq = this.crestOffset(x, z).q; // crest seaward (+) or already inshore of him (-)
    if (cq > 0 && cq < 40) this._metCrest = true;
    this.backT = this._metCrest && cq < -10 && this.phaseT > 3 ? (this.backT || 0) + (this._dt || 1 / 60) : 0;
    if (this.backT > 2.5) { this.backT = 0; this.say('The wave outran the ski — circles back for the next one', 'info'); this.stats.missed++; this._abortTow(); return; }
    if (this.phaseT > 25 || z < REEF.peak.z - 250 || x > this.channel.x - 10) { this.say('Ski pulls off — never got him into it', 'info'); this.stats.missed++; this.learn('missed'); this._abortTow(); }
  }

  _abortTow() {
    // drops the rope, sits on his board; the ski swings round and scoops him up
    this.b.input.tow = false; this.b.sitDown(); this.inWater = false; this.lineup = false; this.setPhase('afterRide');
    if (this.ski) this.setSki('rescue');
  }

  // ---- learning from each attempt, the way a pro calibrates a new spot ----
  learn(kind) {
    const m = this.mem, before = m.depth;
    if (kind === 'missed') { m.depth -= 5; m.release = Math.max(0.14, m.release - 0.01); }
    else if (kind === 'earlyWipe') { m.depth += 6; m.release = Math.max(0.14, m.release - 0.02); }
    else if (kind === 'lateWipe') { m.depth += 2; }
    else if (kind === 'shortRide') { m.depth -= 3; }
    else if (kind === 'goodRide') { m.depth -= 2; } // pushing it a little deeper every time it works
    m.depth = clamp(m.depth, 4, 45); m.n++;
    const d = m.depth - before;
    if (Math.abs(d) >= 1) this.say(d < 0 ? `Next one he'll sit ${Math.round(-d)} m deeper (${Math.round(m.depth)} m off the peak)` : `Backs off ${Math.round(d)} m after that (${Math.round(m.depth)} m off the peak)`, 'learn');
    this._save();
  }

  _crestSpeed(x, z) { this.sim.sample(x, z, this.s); return Math.sqrt(9.81 * Math.max(4, this.s.depth + this.s.eta)); }

  _paddleIn(x, z) {
    const b = this.b, inp = b.input, inc = this.incoming(x, z, 90);
    const want = (180 - 18) * DEG; // angled toward the shoulder (right)
    const err = this.steerTo(want, 1.6);
    if (this.phase === 'turn' && Math.abs(err) < 0.5) this.setPhase('paddleIn');
    const D = inc ? inc.D : 0;
    if (D < 75 && Math.abs(err) < 1.2) inp.paddle = 1;
    // pop when the wave has us: board sliding, nose pitched down, speed up
    const ff = this.faceFrame(x, z), f = b.forward(), spd = b.speed();
    const hs = Math.hypot(b.vel.x, b.vel.z); // ground speed: the wave has us when we're moving with it
    if (hs > 4.2 && f.y < -0.05 && ff.slope > 0.15) {
      inp.popup = true;
      this.ride = { t0: this.t, h: ff.H, x0: x, maxSpd: 0 };
      this.say(this.o.nerve > 1.2 || ff.slope > 0.5 ? 'Late, steep drop' : 'Drops in', 'ride');
      this.setPhase('drop');
      return;
    }
    // missed it: the crest went under us
    if (this.phaseT > 3 && (!inc || inc.D > 60) && hs < 3.2 && ff.frac > 0.6) {
      this.stats.missed++; this.say('Wave rolls under — misses it', 'info'); this.setPhase('wait');
    }
    if (this.phaseT > 14) this.setPhase('wait');
  }

  _ride(x, z, dt) {
    const b = this.b, inp = b.input;
    if (b.state === 'prone') { // sank / sat down
      this._endRide(this.phase === 'exit' ? 'kickout' : 'lost'); this.setPhase('afterRide'); if (this.ski) this.setSki('rescue'); return;
    }
    if (b.state === 'popping') { this.steerTo(this.heading()); return; }
    const ff = this.faceFrame(x, z), spd = b.speed();
    if (this.ride) { this.ride.maxSpd = Math.max(this.ride.maxSpd, spd); this.stats.maxSpeed = Math.max(this.stats.maxSpeed, spd); }
    const downH = Math.atan2(ff.dx, ff.dz), alongH = Math.atan2(ff.ax, ff.az);
    const rot = (A) => Math.atan2(ff.dx * Math.cos(A) + ff.ax * Math.sin(A), ff.dz * Math.cos(A) + ff.az * Math.sin(A));
    void downH; void alongH;
    let A = 70 * DEG;
    // which way? read the wave: run away from the part that's breaking (or from the peak)
    const r = this.ride || (this.ride = { t0: this.t, h: ff.H, x0: x, maxSpd: 0 });
    if (r.dir === undefined) r.dir = this._pickDirection(x, z, ff);
    // (committed: once he's on a line ahead of the lip he never turns back into the whitewater)
    const dir = r.dir, behind = dir > 0 ? ff.behind : ff.ahead, ahead = dir > 0 ? ff.ahead : ff.behind;

    // One clean line, not a slalom: the angle from the fall line (A) only changes slowly — big
    // waves are ridden at 35–45 mph with long, drawn turns.
    let rate = 18; // deg/s
    if (this.phase === 'drop') {
      A = 30 * DEG; rate = 25;
      inp.paddle = 1;
      if (!r.dropSaid) r.dropSaid = true, this.say(`Drops in — down the face, then ${dir > 0 ? 'right' : 'left'}${dir > 0 ? '' : ' (a left at Mavericks)'}`, 'ride');
      if (((ff.frac < 0.32 || spd > 19) && spd > 12 && this.phaseT > 0.8) || this.phaseT > 3.2) { this.setPhase('bottomTurn'); this.say(`Bottom turn at ${Math.round(spd * 2.237)} mph`, 'ride'); }
    } else if (this.phase === 'bottomTurn') {
      // long and drawn out: at 40+ mph a snap turn throws you
      A = 56 * DEG; rate = 28;
      if (this.phaseT > 0.6 && ((r.A ?? 0) > 50 * DEG || this.phaseT > 2.2)) this.setPhase('trim');
    } else if (this.phase === 'trim') {
      // Carve, don't cruise. A big-wave line is a long sine wave up and down the face: a drawn
      // turn up the face along the wave (the wave lifts him, he trades speed for height), then
      // back down it before he stalls or the lip gets him, again and again, staying in the
      // steep part with the wave standing up behind him. If he gets out too far in front of
      // the curl (or the tall part of the wave) he doesn't run off down the face into the flats,
      // where the wave backs off: he cuts back toward it, rebounds and goes again. He pumps
      // through soft bits. Turns are drawn out (40 mph), so he reads his line a moment ahead.
      const dt = this._dt || 1 / 60;
      const chasing = behind < 12;
      // the pocket: where it's breaking, or with nothing breaking, the taller part of the wave
      const Hback = this._faceH(x - dir * ff.ax * 35, z - dir * ff.az * 35, ff);
      const farAhead = (behind > 36 && behind < 99) || (behind >= 99 && Hback > ff.H + 2.5 && Hback > 4);
      // The face is moving shoreward under him at about the wave's speed. Riding at A0 off the fall
      // line, where his shoreward speed matches it (cos A0 = c / v), he holds his height on the
      // face; steeper across (A > A0) the wave lifts him, nearer the fall line he drops down it.
      // So "up" and "down" are angles either side of A0 (which opens out the faster he goes).
      const cW = this._crestSpeed(x, z) * 1.08, A0 = Math.acos(clamp(cW / Math.max(1, spd), 0.25, 0.97)) / DEG;
      r.A0 = A0;
      // (slower than the wave, A0 bottoms out: nothing holds him but straight down the fall line)
      const tooSlow = spd < cW * 1.03;
      let lo = 0.22, hi = 0.5, Aup = Math.min(100, A0 + 26), Adown = tooSlow ? 0 : Math.max(0, A0 - 30);
      if (chasing) { lo = 0.2; hi = 0.48; Aup = Math.min(95, A0 + 22); Adown = Math.max(0, A0 - 34); } // section on his heels: lower and faster, still turning
      // a wave still standing up behind him: the shoulder will steepen when it gets here — wait for it
      const building = ff.H < 3 && Hback > ff.H + 2;
      if (building) { hi = 0.45; Aup = Math.min(95, A0 + 18); }
      r.fv = (r.fv ?? 0) + (((ff.frac - (r.fPrev ?? ff.frac)) / dt) - (r.fv ?? 0)) * Math.min(1, dt * 3); r.fPrev = ff.frac;
      const fp = ff.frac + clamp(r.fv, -0.5, 0.5) * 1.1; // where he'll be by the time the turn bites
      const vNeed = Math.max(12, this._crestSpeed(x, z)), slow = spd < vNeed, soft = ff.slope < 0.13 || ff.H < 2;
      r.carveT = (r.carveT ?? 0) + dt; r.cutT = (r.cutT ?? 99) + dt;
      // The pocket: the lip pitching right behind him on a steep face. Mavericks mostly feathers
      // and crumbles rather than throwing a hollow tube, but now and then it pitches and he's
      // riding right under it; get out ahead of the foam-ball and the air it traps blows out of
      // the curl behind him as spit.
      const pocket = behind <= 6 && ff.slope > 0.5 && ff.H > 5 && ff.frac > 0.25 && ff.frac < 0.82;
      if (pocket) { r.pocketT = (r.pocketT || 0) + dt; if (r.pocketT > 0.6 && !r.pocketSaid) { r.pocketSaid = true; this.say('Deep in the pocket — the lip is pitching right over him', 'ride'); } }
      else if (r.pocketT && behind >= 14) {
        if (r.pocketT > 1.2) { this.say('Out ahead of the foam-ball — and the spit blows out behind him', 'ride'); this.spit = { x: x - dir * ff.ax * 9, z: z - dir * ff.az * 9, ux: dir * ff.ax, uz: dir * ff.az }; }
        r.pocketT = 0;
      }
      if (!r.carve) r.carve = ff.frac > hi ? 'down' : 'up';
      // the cutback: up and round toward the curl (A past 180: heading back the way he came),
      // then the rebound — down through the fall line and back onto his line
      if (!r.cut && farAhead && r.cutT > 5 && spd > 13 && ff.frac < 0.36 && ff.slope > 0.12 && ff.H > 3 && this.phaseT > 1.5 && !this._closeoutSaid) {
        r.cut = 'around'; r.cutT = 0; r.cuts = (r.cuts || 0) + 1;
        this.say(r.cuts === 1 ? 'Too far out in front — cuts back toward the curl' : 'Out ahead again — another cutback', 'ride');
      }
      if (r.cut === 'around') {
        // round the top and back toward the curl, on the mirror of his line (so the face holds him)
        const back = 360 - Math.max(20, A0 - 5);
        A = back * DEG; rate = 95;
        if ((r.A ?? 0) > (back - 12) * DEG) { r.cut = 'back'; r.backT = 0; }
        else if (ff.frac > 0.68 || r.cutT > 3.5) { r.cut = 'rebound'; r.A -= 2 * Math.PI; } // running out of face: come down now
      } else if (r.cut === 'back') {
        // a moment heading back toward the curl, then swing round through the fall line
        A = (360 - Math.max(15, A0 - 15)) * DEG; rate = 40; r.backT += dt;
        if (r.backT > 0.6 || behind < 12 || ff.frac < 0.25) { r.cut = 'rebound'; r.A -= 2 * Math.PI; }
      } else if (r.cut === 'rebound') {
        A = Math.max(30, A0) * DEG; rate = 75;
        if (r.A > (Math.max(30, A0) - 8) * DEG || r.cutT > 7.5) { r.cut = null; r.carve = 'down'; r.carveT = 0.5; if (r.cuts === 1) this.say('Rebounds off the foam and draws it out again', 'ride'); }
      } else {
        if (r.carve === 'up' && r.carveT > 0.7 && (fp > hi || (slow && ff.frac > lo + 0.08) || r.carveT > 3.5)) {
          r.carve = 'down'; r.carveT = 0; r.carves = (r.carves || 0) + 1;
          if (r.carves === 1) this.say('Carves off the top and back down the face', 'ride');
          else if (r.carves === 3) this.say('Draws it out — up the face, back down, staying in the pocket', 'ride');
        } else if (r.carve === 'down' && r.carveT > 0.7 && ((fp < lo && !slow) || r.carveT > 1.8)) { r.carve = 'up'; r.carveT = 0; }
        // still drifting up the face on the way down (the wave's outrunning him): straighten out a bit
        if (r.carve === 'down') Adown = clamp(Adown - 40 * Math.max(0, ff.frac - lo - 0.15) - 25 * Math.max(0, r.fv), Math.min(Adown, 5), Adown);
        A = (r.carve === 'up' ? Aup : Adown) * DEG; rate = r.carve === 'down' ? 46 : 32;
        if (r.carve === 'down' || chasing) inp.paddle = 1;
        // near the lip: ease back down before the wave lets go of him
        if (ff.frac > 0.72) { A = clamp(A0 - 14, 0, 22) * DEG; inp.paddle = 1; r.carve = 'down'; r.carveT = Math.min(r.carveT, 0.8); }
      }
      // working the board when the face goes soft or he's lost speed
      if ((slow || soft) && ff.frac < 0.6 && !r.cut) {
        inp.pump = 1; r.pumpT = (r.pumpT ?? 0) + dt;
        if (r.pumpT > 1.2 && !r.pumpSaid) { r.pumpSaid = true; this.say(building ? 'Soft section — he pumps to stay on it until the wave behind stands up' : 'Pumps through the soft section to keep his speed', 'ride'); }
      } else r.pumpT = 0;
      // the wave has to really be gone (or he's into the channel) before he pulls out
      // (a fat, dying face: slope gone, nothing building behind — that's when he kicks out, not
      // just because the wave got smaller where he is)
      const dying = ff.slope < 0.07 && ff.H < 2.5 && spd < vNeed + 2;
      this.fadeT = ((ff.H < 1.2 && ff.slope < 0.1) || dying) && behind > 40 && !building && !r.cut ? (this.fadeT || 0) + dt * (dying ? 1.7 : 1) : 0;
      const inChannel = dir > 0 && x > this.channel.x - 40, rocks = dir < 0 && x < this.mem.peak.x - 230;
      if (((inChannel || rocks) && this.phaseT > 3) || this.fadeT > 2.5) { r.cut = null; this.setPhase('exit'); this.say(inChannel ? 'Kicks out into the channel' : rocks ? 'Pulls out before the rocks inside' : 'Wave backs off — kicks out', 'ride'); }
      else if (ahead < 10 && behind < 10 && this.phaseT > 1.5) { r.cut = null; A = 22 * DEG; inp.paddle = 1; if (!this._closeoutSaid) { this.say('Section closes out ahead — straightens out', 'warn'); this._closeoutSaid = true; } }
    } else if (this.phase === 'exit') {
      // turns up the back of it and settles into the water behind: a drawn-out turn, weight
      // centred (at 40 mph a snap turn with his weight thrown back would throw him)
      A = 165 * DEG; rate = 50; if (spd < 10) inp.back = 1;
      if ((ff.frac > 0.72 || spd < 7) && this.phaseT > 0.6) { b.sitDown && b.sitDown(); }
    }
    // slew the line angle toward the target
    const dA = rate * DEG * (this._dt || 1 / 60);
    r.A = r.A === undefined ? A : r.A + clamp(A - r.A, -dA, dA);
    A = r.A;
    A *= dir;
    if (ff.dz > 0.3 && this.phase !== 'exit' && this.phase !== 'drop') {
      // slipped over the top: face shoreward again (rot() would point him out the back)
      const w = this.waveDir, sh = Math.atan2(w.x, w.z) - dir * 30 * DEG;
      this.overT = (this.overT || 0) + (this._dt || 1 / 60);
      this.steerTo(sh, 2.6); inp.paddle = 1; return;
    }
    this.overT = 0;
    this.steerTo(rot(A), this.phase === 'exit' ? 2.2 : this.phase === 'bottomTurn' || r.cut ? 1.7 : 1.4);
  }

  // +1 = right (+x, toward the channel), -1 = left. Breaking water on one side means go the other way;
  // with nothing breaking yet, go the way he is from the peak (an A-frame peels both ways).
  _pickDirection(x, z, ff) {
    if (ff.behind < 40 && ff.ahead >= 40) return 1;
    if (ff.ahead < 40 && ff.behind >= 40) return -1;
    if (ff.ahead < 40 && ff.behind < 40) return ff.ahead > ff.behind ? 1 : -1;
    // nothing breaking yet: keep the way he's already carrying speed (no 120° reversal at 40 mph)
    const b = this.b, vh = Math.hypot(b.vel.x, b.vel.z), mom = vh > 5 ? (b.vel.x * ff.ax + b.vel.z * ff.az) / vh : 0;
    if (Math.abs(mom) > 0.3) return mom > 0 ? 1 : -1;
    // the taller side is toward the peak: the shoulder is where it drops off
    const s = this.s, q = 25;
    const hR = this.sim.sample(x + ff.ax * q, z + ff.az * q, s).eta, hL = this.sim.sample(x - ff.ax * q, z - ff.az * q, s).eta;
    if (Math.abs(hR - hL) > 0.6) return hR < hL ? 1 : -1;
    const P = this.peak || this.mem.peak;
    return (x - P.x) * ff.ax + (z - P.z) * ff.az >= -8 ? 1 : -1; // Mavericks is a right: ties go right
  }

  _endRide(how) {
    if (!this.ride) return;
    const r = this.ride, b = this.b;
    r.dur = this.t - r.t0; r.dist = b.pos.x - r.x0; r.how = how;
    this.stats.rides.push(r); this.ride = null; this._closeoutSaid = false;
    if (how !== 'wipeout') this.say(`Ride: ${r.dur.toFixed(0)} s, top speed ${Math.round(r.maxSpd * 2.237)} mph`, 'ride');
    if (r.tow) this.learn(how === 'wipeout' ? (r.dur < 4 ? 'earlyWipe' : 'lateWipe') : (r.dur >= 8 ? 'goodRide' : 'shortRide'));
  }

  // after a ride or a fall: paddle for the channel (out of the impact zone) until the ski arrives
  _toChannel(x, z) {
    const c = this.channel, inp = this.b.input;
    if (this.b.state !== 'prone') { this.b.sitDown && this.b.sitDown(); return; }
    this.sim.sample(x, z + 7, this.s);
    if (this.s.brk > 0.45 && this.s.foam > 0.3) { inp.duck = true; return; }
    const wp = x < c.x - 100 ? { x: c.x - 95, z: Math.min(z, c.z) } : c;
    this.steerTo(Math.atan2(wp.x - x, wp.z - z), 1.5); inp.paddle = 1;
    if (!this.ski && Math.hypot(c.x - x, c.z - z) < 25) this.setPhase('wait');
  }

  // ================= the ski driver =================
  // Where is the surfer? (in the water after a fall, the rider — not the board — is what you grab)
  _riderPos() { const b = this.b; return b.state === 'wiped' && b.wipe ? { x: b.wipe.rider.x, z: b.wipe.rider.z } : { x: b.pos.x, z: b.pos.z }; }
  _inImpactZone(p) { const P = this.mem.peak, C = this.channel; return p.z < P.z + 60 && p.z > P.z - 320 && p.x < C.x - 50; }
  // seconds until the next set-size crest reaches point p (Infinity if none in sight)
  _nextWaveAt(p) {
    const cr = this.crestsSeaward(p.x, p.z, 360), c = this._crestSpeed(p.x, p.z);
    const big = cr.find((q) => q.h > this.o.goAmp + 1.2 && q.D > 6);
    return big ? big.D / c : Infinity;
  }

  // A driver never cuts across his rider's line: look ~3 s ahead along both paths and, if they'd
  // come within a few board lengths, swing away from his line and out toward the back of the wave.
  _skiAvoid() {
    const k = this.ski, b = this.b;
    if (b.attach || b.state === 'wiped' || b.state === 'prone') return;
    const kf = k.fwd(), kvx = kf.x * k.v, kvz = kf.z * k.v, bvx = b.vel.x, bvz = b.vel.z;
    let dmin = 1e9;
    for (let t = 0; t <= 3; t += 0.25) dmin = Math.min(dmin, Math.hypot(k.x + kvx * t - b.pos.x - bvx * t, k.z + kvz * t - b.pos.z - bvz * t));
    if (dmin > 14) return;
    const sp = Math.hypot(bvx, bvz) || 1, ux = bvx / sp, uz = bvz / sp;
    const side = ((k.x - b.pos.x) * -uz + (k.z - b.pos.z) * ux) >= 0 ? 1 : -1; // which side of his line it's on
    const w = this.waveDir, ax = -uz * side * 0.75 - w.x * 0.55, az = ux * side * 0.75 - w.z * 0.55;
    k.cmd.h = Math.atan2(ax, az); k.cmd.v = Math.max(k.cmd.v, 14);
  }

  _driveSki(dt) {
    const k = this.ski, b = this.b, o = this.o, P = this.mem.peak, C = this.channel, w = this.waveDir;
    const perp = { x: -w.z, z: w.x }; if (perp.x < 0) { perp.x = -perp.x; perp.z = -perp.z; }
    this.skiT += dt;
    const say = (key, txt, kind = 'info') => { if (this._skiSaidKey !== key) { this._skiSaidKey = key; this.say(txt, kind); } };
    switch (this.skiMode) {
      case 'station': {
        const L = o.mode === 'tow' ? this.towSpot : { x: C.x - 20, z: C.z + 40 };
        const want = this.stationH ?? this.faceSwell; this.stationH = undefined;
        if (this.inWater) { k.cmd.h = want; k.cmd.v = 2; } // idling ahead, rope just taut
        else if (this.lineup && Math.abs(wrap(k.h - want)) > 0.3) { k.cmd.h = want; k.cmd.v = 4.5; if (Math.hypot(L.x - k.x, L.z - k.z) > 35) k.goTo(L.x, L.z, 3, 8); }
        else k.hold(L.x, L.z, want);
        if (!this.inWater && o.mode === 'tow' && b.attach !== 'seat' && this.phase === 'wait' && b.state !== 'wiped') b.attachTo(k, 'seat');
        break;
      }
      case 'tow': {
        const c = this.towCmd || { h: k.h, v: 6 };
        k.cmd.h = c.h; k.cmd.v = c.v;
        if (this.phase !== 'towIn') this.setSki('clear');
        break;
      }
      case 'clear': {
        // after the whip: peel off over the shoulder and out the back, clear of the wave
        // mostly straight out the back, staying on its own side of him: never back across his line
        if (!this.clearPt) { const rp = this._riderPos(), sd = ((k.x - rp.x) * perp.x + (k.z - rp.z) * perp.z) >= 0 ? 1 : -1;
          this.clearPt = { x: k.x + perp.x * 20 * sd - w.x * 60, z: k.z + perp.z * 20 * sd - w.z * 60 }; }
        const d = k.goTo(this.clearPt.x, this.clearPt.z, 4, 18);
        say('clear', 'Driver peels off over the shoulder');
        if (d < 10 || this.skiT > 8) { this.clearPt = null; this.setSki('standby'); }
        this._skiAvoid();
        break;
      }
      case 'standby': {
        // shadow the ride from outside the wave, ready to go in
        const r = this._riderPos(), S = { x: clamp(r.x + perp.x * 25 - w.x * 70, -DOMAIN.W / 2 + 40, DOMAIN.W / 2 - 40), z: clamp(r.z + perp.z * 25 - w.z * 70, -DOMAIN.LZ / 2 + 60, DOMAIN.LZ / 2 - 60) };
        k.goTo(S.x, S.z, 0, 16);
        this._skiAvoid();
        if (this.phase === 'afterRide' || this.phase === 'wiped' || this.phase === 'wait') this.setSki('rescue');
        break;
      }
      case 'rescue': {
        const r = this._riderPos(), dist = Math.hypot(r.x - k.x, r.z - k.z);
        const surfaced = b.state !== 'wiped' || (b.wipe && b.wipe.surfaced);
        const tSki = dist / 16 + 2 + 5; // run in, grab, get out
        const tWave = this._inImpactZone(r) ? this._nextWaveAt(r) : Infinity;
        if (dist > 30 && tWave < tSki) {
          // can't beat the next one in: hold on the shoulder, outside the line of fire
          const H = { x: Math.min(r.x + 90, C.x), z: Math.max(r.z, P.z - 60) - w.z * 0 };
          k.goTo(H.x, H.z + 40, 0, 18);
          say('hold', b.state === 'wiped' ? 'Next wave is about to land — the ski has to hold off. He\'s on his own' : 'Ski holds on the shoulder — a set wave is coming through', 'warn');
          break;
        }
        if (dist > 30) say('go', b.state === 'wiped' ? 'Gap between waves — the ski races in for him' : 'Ski heads in for the pickup');
        k.goTo(r.x, r.z, surfaced ? 2 : 0.5, 20);
        if (dist < 4.5 && surfaced) this.setSki('pickup');
        else if (dist < 6 && !surfaced) { k.cmd.v = 0.5; say('wait', 'Ski is on top of the spot — waiting for him to come up', 'warn'); }
        break;
      }
      case 'pickup': {
        k.cmd.v = 1.2;
        if (this.skiT > 1.3) {
          b.attachTo(k, 'sled'); this.setPhase('onSki');
          say('grab', this._inImpactZone(this._riderPos()) ? 'Grabs the sled — driver guns it out of the impact zone' : 'Onto the sled', 'info');
          this.setSki('exit');
        }
        break;
      }
      case 'exit': {
        // Get out of the impact zone the short way. With nothing about to land, that's straight out
        // the back to the lineup (and straight back to work). Only with a wave about to land on them
        // do they bolt for the shoulder at the edge of the channel — not the far end of it.
        const here = { x: k.x, z: k.z }, L = o.mode === 'tow' ? this.towSpot : this.paddleSpot;
        if (!this.skiPath) {
          const soon = this._inImpactZone(here) && this._nextWaveAt(here) < Math.max(0, (P.z + 60 - k.z)) / 17 + 4;
          this.exitTo = soon ? 'shoulder' : 'outside';
          this.skiPath = soon ? [{ x: Math.max(k.x + 30, P.x + 190), z: Math.max(k.z, P.z - 20) }]
            : [{ x: 0.6 * k.x + 0.4 * L.x, z: Math.max(k.z + 30, P.z + 70) }, { x: L.x, z: L.z }];
          if (soon) say('exitS', 'Wave about to land — driver guns it for the shoulder', 'warn');
        }
        const rem = k.follow(this.skiPath, 19, 3);
        // a wave catching the sled can wash him off
        if (k.hit > 0.5 && b.attach === 'sled') { b.attachTo(k, null); b._wipeout('Washed off the rescue sled'); this.setSki('rescue'); break; }
        const outside = !this._inImpactZone(here) && k.z > P.z + 55;
        // picked up somewhere safe already (the channel after a kickout): climb on right there
        if (this.skiT < 0.1) this.exitSafe = !this._inImpactZone(here) && this._nextWaveAt(here) > 10;
        if (rem < 8 || (this.exitTo === 'outside' && outside && this.skiT > 3) || (this.exitSafe && this.skiT > 1)) this.setSki('climb');
        break;
      }
      case 'climb': {
        k.cmd.v = 0; k.cmd.h = k.h;
        if (this.skiT > 2.6) { b.attachTo(k, 'seat'); say('seat', 'Climbs up behind the driver — board stays on the sled'); this.setSki('return'); }
        break;
      }
      case 'return': {
        // Read the set from the ski: if it can get outside before the next set wave stands up,
        // punch straight out over it (unbroken swells are crossable); if not, sit on the shoulder
        // and go the moment the last wave of the set has gone through. Never run off to the far end.
        const L = o.mode === 'tow' ? this.towSpot : this.paddleSpot, here = { x: k.x, z: k.z };
        const inside = this._inImpactZone(here);
        const tWave = this._nextWaveAt(here), tClear = Math.max(0, P.z + 60 - k.z) / 17;
        if (inside && tWave < tClear + 3) {
          k.goTo(Math.max(k.x, P.x + 190), Math.max(k.z, P.z - 20), 0, 18);
          say('shoulder', 'Set wave coming through — the ski ducks onto the shoulder to let it pass');
          break;
        }
        const d = k.goTo(L.x, L.z, 0, 19);
        say(inside && tWave < 30 ? 'punch' : 'back', inside && tWave < 30 ? 'Gap in the set — the ski punches out over the next wave before it breaks' : 'Ski heads back out to the peak');
        // mid-set and already outside near the lineup: back to work now — pick off the next wave
        const early = o.mode === 'tow' && d < 70 && !inside && tWave < 25;
        if ((d < 6 && k.v < 2.5) || early) {
          if (o.mode === 'tow') { this.setPhase('wait'); say('station', early ? 'Still sets coming — straight back to work' : 'Back on station — ready for the next one'); this.setSki('station'); }
          else { b.attachTo(k, null); b.vel.set(0, 0, 0); this.setPhase('wait'); say('drop', 'Slides off into the lineup'); this.setSki('station'); }
        }
        break;
      }
    }
  }

}
