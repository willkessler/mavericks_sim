// Top-down chart of the break: reef depth, live swell crests, whitewater, surfer, ski.
// Offshore is up, the channel is on the right — the view a spotter on the cliff has.
import { DOMAIN } from '../sim/config.js';
import { REEF } from '../sim/bathymetry.js';

export class Minimap {
  constructor(canvas, depth) {
    this.c = canvas; this.ctx = canvas.getContext('2d');
    const { NX, NZ } = DOMAIN; this.s = 2; // cells per pixel
    // show the inshore ~1 km (the break, the channel, the inside) — the rest is open swell
    this.NZv = Math.min(NZ, Math.round(1000 / DOMAIN.DX)); this.zMax = -DOMAIN.LZ / 2 + this.NZv * DOMAIN.DX;
    this.w = Math.floor(NX / this.s); this.h = Math.floor(this.NZv / this.s);
    canvas.width = this.w; canvas.height = this.h;
    this.img = this.ctx.createImageData(this.w, this.h);
    this.base = new Float32Array(this.w * this.h * 3);
    for (let y = 0; y < this.h; y++) for (let x = 0; x < this.w; x++) {
      const k = x * this.s + (this.NZv - 1 - y * this.s) * NX, d = depth[k], t = Math.min(1, d / 26);
      const o = (x + y * this.w) * 3;
      this.base[o] = 18 + 70 * (1 - t); this.base[o + 1] = 52 + 120 * (1 - t); this.base[o + 2] = 82 + 110 * (1 - t);
      if (Math.abs(d / 3 - Math.round(d / 3)) < 0.05) { this.base[o] += 25; this.base[o + 1] += 25; this.base[o + 2] += 25; }
    }
  }

  toPx(x, z) { return [(x + DOMAIN.W / 2) / DOMAIN.DX / this.s, (this.zMax - z) / DOMAIN.DX / this.s]; }

  draw(f, board, expert) {
    const { NX, NZ } = DOMAIN, d = this.img.data, s = this.s;
    for (let y = 0; y < this.h; y++) for (let x = 0; x < this.w; x++) {
      const k = x * s + (this.NZv - 1 - y * s) * NX, o = (x + y * this.w) * 3, p = (x + y * this.w) * 4;
      const e = f.eta[k], fo = Math.min(1, f.foam[k] * 1.4), b = f.brk[k];
      const lift = Math.max(-40, Math.min(70, e * 14));
      let r = this.base[o] + lift, g = this.base[o + 1] + lift, bl = this.base[o + 2] + lift;
      r += (245 - r) * fo; g += (248 - g) * fo; bl += (250 - bl) * fo;
      if (b > 0.4) { r = 255; g = 255; bl = 255; }
      d[p] = r; d[p + 1] = g; d[p + 2] = bl; d[p + 3] = 255;
    }
    const ctx = this.ctx;
    ctx.putImageData(this.img, 0, 0);
    // peak + channel labels
    const pk = expert && expert.mem ? expert.mem.peak : REEF.peak;
    const [px, py] = this.toPx(pk.x, pk.z);
    ctx.strokeStyle = 'rgba(255,210,90,0.9)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(px, py, 6, 0, Math.PI * 2); ctx.stroke();
    ctx.font = '9px -apple-system, sans-serif'; ctx.fillStyle = 'rgba(255,230,170,0.95)'; ctx.fillText(expert && expert.mem && expert.mem.peak.seen ? 'peak (his read)' : 'peak', px + 8, py + 3);
    ctx.fillStyle = 'rgba(200,230,255,0.7)'; { const [cx, cy] = this.toPx(REEF.channel.x, REEF.channel.z); ctx.fillText('channel', Math.min(this.w - 44, cx - 18), cy); }
    ctx.fillText('↓ shore', 4, this.h - 5); ctx.fillText('swell ↓', 4, 11);
    // surfer
    const pos = board.state === 'wiped' && board.wipe ? board.wipe.rider : board.pos;
    const [sx, sy] = this.toPx(pos.x, pos.z);
    const f3 = board.forward(), hd = Math.atan2(f3.x, -f3.z);
    ctx.save(); ctx.translate(sx, sy); ctx.rotate(hd);
    ctx.fillStyle = board.state === 'wiped' ? '#ff4040' : '#ff8a2a'; ctx.strokeStyle = '#000'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, -6); ctx.lineTo(4, 5); ctx.lineTo(-4, 5); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.restore();
    if (board.state === 'wiped') { ctx.strokeStyle = '#ff4040'; ctx.beginPath(); ctx.arc(sx, sy, 9 + 3 * Math.sin(performance.now() / 120), 0, Math.PI * 2); ctx.stroke(); }
    // the ski (always somewhere: on station, shadowing the ride, racing in for a pickup)
    const k = expert && expert.ski;
    if (k) {
      const [kx, ky] = this.toPx(k.x, k.z);
      ctx.save(); ctx.translate(kx, ky); ctx.rotate(Math.atan2(Math.sin(k.h), -Math.cos(k.h)));
      ctx.fillStyle = '#ffe14a'; ctx.strokeStyle = '#000'; ctx.beginPath(); ctx.moveTo(0, -5); ctx.lineTo(3, 4); ctx.lineTo(-3, 4); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.restore();
    }
    void expert;
  }
}
