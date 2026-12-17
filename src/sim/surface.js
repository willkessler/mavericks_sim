// Render-side surface: horizontal "lip throw" displacement + normals of the displaced
// surface. A height field can't overhang; displacing crest vertices forward where the
// face ahead is steep gives a pitching lip / curl look (a la Jeschke et al.'s procedural
// breakers) while the physics keeps using the plain height field.
import { DOMAIN, smoothstep, cellX, cellZ } from './config.js';

export class SurfaceBuilder {
  constructor() {
    const N = DOMAIN.NX * DOMAIN.NZ;
    this.px = new Float32Array(N); this.pz = new Float32Array(N);
    this.tmpX = new Float32Array(N); this.tmpZ = new Float32Array(N);
    this.params = { lipThrow: 0.35, lookAhead: 7 }; // Mavericks feathers and crumbles more than it throws
  }

  // sim: SWE instance; out: views {dispX, dispZ, nrmX, nrmY, nrmZ, curl}
  build(sim, out) {
    const { NX: nx, NZ: nz, DX: dx } = DOMAIN;
    const { eta, uc, vc, steep, foam } = sim;
    const { px, pz, tmpX, tmpZ } = this;
    const { dispX, dispZ, curl } = out;
    const K = this.params.lookAhead, lip = this.params.lipThrow;
    for (let k = 0; k < nx * nz; k++) {
      const sp = Math.sqrt(uc[k] * uc[k] + vc[k] * vc[k]);
      if (eta[k] > 0.2 && sp > 0.3) { px[k] = uc[k] / sp; pz[k] = vc[k] / sp; } else { px[k] = 0; pz[k] = -1; }
    }
    for (let j = 1; j < nz - 1; j++) for (let i = 1; i < nx - 1; i++) {
      const k = i + j * nx, e = eta[k];
      let c = 0;
      if (e > 0.6) {
        let A = 0;
        for (let s = 1; s <= K; s++) {
          const ii = Math.round(i + px[k] * s), jj = Math.round(j + pz[k] * s);
          if (ii < 0 || jj < 0 || ii >= nx || jj >= nz) break;
          const v = steep[ii + jj * nx]; if (v > A) A = v;
        }
        c = smoothstep(0.35, 0.9, A) * smoothstep(0.8, 3.0, e) * (1 - smoothstep(0.6, 1.3, foam[k]));
      }
      curl[k] = c;
      // capped: on a tall, narrow Boussinesq peak an uncapped throw stretches the crest
      // into a thin vertical sail (looked like a tower standing in the ocean)
      const D = Math.min(lip * c * e, 2.5);
      tmpX[k] = D * px[k]; tmpZ[k] = D * pz[k];
    }
    // 3x3 blur of the displacement to keep the curl smooth
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx;
      if (i === 0 || j === 0 || i === nx - 1 || j === nz - 1) { dispX[k] = 0; dispZ[k] = 0; continue; }
      let sx = 0, sz = 0;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const q = k + a + b * nx; sx += tmpX[q]; sz += tmpZ[q]; }
      dispX[k] = sx / 9; dispZ[k] = sz / 9;
    }
    for (let pass = 0; pass < 2; pass++) {
      tmpX.set(dispX); tmpZ.set(dispZ);
      for (let j = 1; j < nz - 1; j++) for (let i = 1; i < nx - 1; i++) {
        const k = i + j * nx; let sx = 0, sz = 0;
        for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const q = k + a + b * nx; sx += tmpX[q]; sz += tmpZ[q]; }
        dispX[k] = sx / 9; dispZ[k] = sz / 9;
      }
    }
    // normals of displaced surface: n = dP/dz x dP/dx
    const { nrmX, nrmY, nrmZ } = out;
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const k = i + j * nx;
      const i0 = i > 0 ? k - 1 : k, i1 = i < nx - 1 ? k + 1 : k, j0 = j > 0 ? k - nx : k, j1 = j < nz - 1 ? k + nx : k;
      const ax = (i1 - i0) * dx + dispX[i1] - dispX[i0], ay = eta[i1] - eta[i0], az = dispZ[i1] - dispZ[i0];
      const bx = dispX[j1] - dispX[j0], by = eta[j1] - eta[j0], bz = ((j1 - j0) / nx) * dx + dispZ[j1] - dispZ[j0];
      let nx_ = by * az - bz * ay, ny_ = bz * ax - bx * az, nz_ = bx * ay - by * ax;
      const l = Math.sqrt(nx_ * nx_ + ny_ * ny_ + nz_ * nz_) || 1;
      nrmX[k] = nx_ / l; nrmY[k] = ny_ / l; nrmZ[k] = nz_ / l;
    }
  }
}
export { cellX, cellZ };
