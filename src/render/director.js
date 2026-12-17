// Camera director. "auto" cuts between real-world vantage points the way a surf film
// would: over the shoulder in the lineup (watching sets come), the tow-in from the
// ski's side, the water photographer on the shoulder for the ride, the channel boat and
// the Pillar Point cliff for wipeouts. Manual modes are always available.
import * as THREE from 'three';
import { REEF } from '../sim/bathymetry.js';

const V = THREE.Vector3;
export const CAM_MODES = ['auto', 'front', 'chase', 'shoulder', 'pov', 'photographer', 'channel', 'cliff', 'drone', 'free'];
export const CLIFF_POS = new V(-430, 32, -430); // Pillar Point bluff (sim frame), see tools/import_dem.py

export class Director {
  constructor(camera, client, surfer, orbit) {
    this.cam = camera; this.client = client; this.surfer = surfer; this.orbit = orbit;
    this.mode = 'auto'; this.shot = 'lineup'; this.shotT = 0; this.lookBack = 0;
    this.pos = camera.position.clone(); this.target = new V(); this.fov = 60;
    this.s = {}; this.head = new V(); this.ridePick = 0; this.label = '';
    this.free = { yaw: 0, pitch: 0.25, dist: 18 }; this.zoom = 1;
  }

  // Drag anywhere to fly around the surfer (live, following him); wheel to zoom. 0 = back to auto.
  attachMouse(el) {
    let drag = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (this.mode !== 'free') {
        // start from wherever the camera is now
        const off = this.cam.position.clone().sub(this._focus || this.cam.position);
        const r = Math.max(4, off.length());
        this.free.dist = Math.min(r, 80); this.free.yaw = Math.atan2(off.x, off.z); this.free.pitch = Math.asin(Math.max(-0.2, Math.min(1.3, off.y / r)));
        this.setMode('free'); this.onModeChange && this.onModeChange('free');
      }
      drag = { x: e.clientX, y: e.clientY }; el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag) return;
      this.free.yaw -= (e.clientX - drag.x) * 0.006; this.free.pitch = Math.max(-0.15, Math.min(1.45, this.free.pitch + (e.clientY - drag.y) * 0.005));
      drag = { x: e.clientX, y: e.clientY };
    });
    el.addEventListener('pointerup', () => (drag = null));
    el.addEventListener('wheel', (e) => { e.preventDefault();
      if (this.label === 'cliff' || this.label === 'channel') { this.zoom = Math.max(0.25, Math.min(4, this.zoom * Math.exp(e.deltaY * 0.0012))); return; } this.free.dist = Math.max(3, Math.min(160, this.free.dist * Math.exp(e.deltaY * 0.0012))); if (this.mode !== 'free') { this.setMode('free'); this.onModeChange && this.onModeChange('free'); } }, { passive: false });
  }

  // direction the wave is travelling at the surfer (down the front face), horizontal unit
  waveDir(focus) {
    let gx = 0, gz = 0;
    for (const [ox, oz] of [[0, 0], [4, 0], [-4, 0], [0, 4], [0, -4]]) { this.client.sample(focus.x + ox, focus.z + oz, this.s); gx += this.s.gx; gz += this.s.gz; }
    const l = Math.hypot(gx, gz);
    const raw = l > 0.12 && -gz / l < -0.2 ? new V(-gx / l, 0, -gz / l) : new V(-0.26, 0, -0.97);
    // heavy smoothing: the drone shouldn't lurch every time the face under him changes
    if (!this._wd) this._wd = raw.clone();
    this._wd.lerp(raw, Math.min(1, (this._dtLast || 0.016) * 0.8)).normalize();
    return this._wd.clone();
  }

  setMode(m) { this.mode = m; this.shotT = 0; this._cut = m !== 'free'; }

  // which shot the director wants for this moment
  pick(board, expert) {
    const ph = expert ? expert.phase : null;
    if (board.state === 'wiped') return board.wipe && board.wipe.surfaced ? 'channel' : (this.ridePick % 2 ? 'cliff' : 'channel');
    if (board.carried) return 'drone';
    if (!expert || !expert.enabled) return board.state === 'standing' ? 'chase' : 'lineup';
    if (ph === 'wait') return 'lineup';
    if (ph === 'towIn' || ph === 'turn' || ph === 'paddleIn') return expert.phaseT > 4 || ph !== 'towIn' ? 'front' : 'towside';
    if (ph === 'drop' || ph === 'bottomTurn') return 'front';
    if (ph === 'trim') return ['front', 'cliff', 'photographer', 'chase', 'channel'][this.ridePick % 5];
    if (ph === 'exit') return 'channel';
    return 'drone';
  }

  update(dt, board, expert, keys) {
    const c = this.client; this._dtLast = dt; this.t = (this.t || 0) + dt;
    let shot = this.mode;
    if (this.mode === 'auto') {
      const want = this.pick(board, expert);
      // cut on change, and vary the ride angle every few seconds
      if (want !== this.shot) { if (['photographer', 'chase', 'front'].includes(this.shot) && expert && expert.phase === 'trim') this.ridePick++; this.shot = want; this.shotT = 0; this._cut = true; }
      if (['photographer', 'chase', 'front', 'channel', 'cliff'].includes(want) && expert && expert.phase === 'trim' && this.shotT > 6) { this.ridePick++; this.shot = this.pick(board, expert); this.shotT = 0; this._cut = true; }
      shot = this.shot;
    }
    this.shotT += dt;
    this.label = shot;

    const wiped = board.state === 'wiped' && board.wipe;
    const focus = wiped ? board.wipe.rider.clone() : board.pos.clone(); this._focus = focus;
    const f = board.forward(), hf = new V(f.x, 0, f.z).normalize();
    const vh = new V(board.vel.x, 0, board.vel.z);
    let dir = (vh.length() > 3 ? vh.clone() : hf.clone()).normalize();
    // look back over the shoulder (manual): orbit smoothly around the rider
    this.lookBack += ((keys && keys.has('KeyQ') ? 1 : 0) - this.lookBack) * Math.min(1, dt * 5);
    if (this.lookBack > 0.01) dir.applyAxisAngle(new V(0, 1, 0), Math.PI * this.lookBack);
    const right = new V(-dir.z, 0, dir.x);
    let want = new V(), look = new V(), fov = 60, k = 1 - Math.exp(-dt * 4), floor = 0.7;
    this.surfer.parts.head.getWorldPosition(this.head);

    switch (shot) {
      case 'lineup': { // behind and a bit above him, looking out to sea: you see the sets coming
        const sea = new V(0.15, 0, 1).normalize();
        want.copy(focus).addScaledVector(sea, -10).add(new V(0, 3.6, 0)).addScaledVector(new V(1, 0, 0), 2.5);
        look.copy(focus).addScaledVector(sea, 30).add(new V(0, 1.2, 0)); fov = 58; break;
      }
      case 'towside': { // from the shoulder side, slightly ahead: rider, rope, ski, and the wave behind
        want.copy(focus).addScaledVector(right, 26).addScaledVector(dir, 10).add(new V(0, 7, 0));
        look.copy(focus).add(new V(0, 1.5, 0)).addScaledVector(dir, -4); fov = 50; k = 1 - Math.exp(-dt * 6); break;
      }
      case 'photographer': { // water photographer sitting on the shoulder, looking back into the wave
        if (this._cut || !this._photo) {
          const along = new V(Math.sign(dir.x || 1) * 0.9, 0, -0.45).normalize();
          this._photo = focus.clone().addScaledVector(along, 30);
        }
        this.client.sample(this._photo.x, this._photo.z, this.s);
        want.set(this._photo.x, this.s.eta + 1.4, this._photo.z);
        look.copy(focus).add(new V(0, 1.6, 0)); fov = 42; k = 1; floor = 0.9; break;
      }
      case 'chase': {
        want.copy(focus).addScaledVector(dir, -9).addScaledVector(right, -2.5).add(new V(0, 3.4, 0));
        look.copy(focus).addScaledVector(dir, 8).add(new V(0, 0.8, 0)); fov = 64; break;
      }
      case 'shoulder': {
        const base = wiped ? focus : this.head;
        want.copy(base).addScaledVector(dir, -2.6).add(new V(0, 0.9, 0)).addScaledVector(right, -0.7);
        look.copy(base).addScaledVector(dir, 12); fov = 70; k = 1 - Math.exp(-dt * 9); floor = 0.4; break;
      }
      case 'pov': {
        if (wiped) { // his eyes are underwater: hold just above the surface where he went down
          want.copy(focus).addScaledVector(dir, -6).add(new V(0, 2.2, 0)); look.copy(focus); fov = 70; k = 1 - Math.exp(-dt * 4); floor = 1.2; break;
        }
        want.copy(this.head.clone().addScaledVector(board.riderUp, 0.08));
        look.copy(want).addScaledVector(dir, 10).add(new V(0, -0.8, 0)); fov = 78; k = 1; floor = 0.25; break;
      }
      case 'front': { // drone flying in front of the wave, looking back up the face at the drop
        const w = this.waveDir(focus); const r2 = new V(-w.z, 0, w.x); if (r2.x < 0) r2.negate();
        this.client.sample(focus.x - w.x * 20, focus.z - w.z * 20, this.s); const crest = Math.max(2, this.s.eta);
        // hovers ahead of the wave and well above it, slowly swinging around for the angle
        const swing = 0.55 * Math.sin(this.t * 0.17) + 0.25;
        const off = w.clone().multiplyScalar(34).addScaledVector(r2, 10).applyAxisAngle(new V(0, 1, 0), swing);
        want.copy(focus).add(off).add(new V(0, 16 + crest, 0));
        look.copy(focus).addScaledVector(w, -5).add(new V(0, 1.5, 0)); fov = 50; k = 1 - Math.exp(-dt * 2.5); floor = 6; break;
      }
      case 'free': { // user flies around the surfer; follows him
        const F = this.free, cp = Math.cos(F.pitch);
        want.copy(focus).add(new V(Math.sin(F.yaw) * cp * F.dist, Math.sin(F.pitch) * F.dist + 1.2, Math.cos(F.yaw) * cp * F.dist));
        look.copy(focus).add(new V(0, 1.2, 0)); fov = 58; k = 1 - Math.exp(-dt * 12); floor = 0.6; break;
      }
      case 'channel': { // the boat in the channel, long lens
        want.set(REEF.channel.x, 7, REEF.channel.z + 40); look.copy(focus).add(new V(0, 2, 0)); fov = 30 * this.zoom; k = 1 - Math.exp(-dt * 2); break;
      }
      case 'cliff': { // spectators on the Pillar Point bluff, very long lens
        want.copy(CLIFF_POS); look.copy(focus).add(new V(0, 3, 0)); fov = 8 * this.zoom; k = 1 - Math.exp(-dt * 1.5); break;
      }
      case 'drone':
      default: { // high overhead drone, circling slowly
        const a = this.t * 0.12;
        want.copy(focus).add(new V(Math.sin(a) * 32, 42, Math.cos(a) * 32));
        look.copy(focus); fov = 52; k = 1 - Math.exp(-dt * 2); break;
      }
    }
    if (this._cut) { this.pos.copy(want); this.target.copy(look); this.fov = fov; this._cut = false; }
    else { this.pos.lerp(want, k); this.target.lerp(look, Math.min(1, k * 1.6)); this.fov += (fov - this.fov) * Math.min(1, dt * 3); }
    this.cam.position.copy(this.pos);
    c.sample(this.pos.x, this.pos.z, this.s);
    if (this.s.inside && this.cam.position.y < this.s.eta + floor) this.cam.position.y = this.s.eta + floor;
    this.cam.lookAt(this.target);
    if (Math.abs(this.cam.fov - this.fov) > 0.05) { this.cam.fov = this.fov; this.cam.updateProjectionMatrix(); }
    void REEF;
  }
}
