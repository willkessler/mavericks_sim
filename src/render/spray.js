// Spray / mist particles thrown from pitching lips and bore fronts; offshore wind
// drags them back over the crest (the classic Mavericks spray plume).
import * as THREE from 'three';
import { DOMAIN, cellX, cellZ } from '../sim/config.js';

export class Spray {
  constructor(max = 26000) {
    this.max = max; this.n = 0;
    this.p = new Float32Array(max * 3); this.v = new Float32Array(max * 3);
    this.life = new Float32Array(max); this.age = new Float32Array(max); this.size = new Float32Array(max);
    this.alpha = new Float32Array(max); this.kind = new Uint8Array(max); this.shade = new Float32Array(max);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.p, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aShade', new THREE.BufferAttribute(this.shade, 1).setUsage(THREE.DynamicDrawUsage));
    this.geometry = g;
    this.material = new THREE.ShaderMaterial({
      uniforms: { uScale: { value: 600 }, uFogColor: { value: new THREE.Color(0.66, 0.74, 0.82) } },
      vertexShader: `attribute float aSize; attribute float aAlpha; attribute float aShade; uniform float uScale; varying float vA; varying float vFog; varying float vS;
        void main(){ vec4 mv = modelViewMatrix * vec4(position,1.0); gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(aSize * uScale / -mv.z, 1.0, 140.0); vA = aAlpha * smoothstep(2.0, 10.0, -mv.z); vS = aShade; vFog = 1.0 - exp(-pow(-mv.z/2600.0,1.4)); }`,
      fragmentShader: `uniform vec3 uFogColor; varying float vA; varying float vFog; varying float vS;
        void main(){ vec2 c = gl_PointCoord - 0.5; float r = dot(c,c); if (r > 0.25) discard;
          float a = vA * smoothstep(0.25, 0.0, r);
          vec3 col = vec3(0.95,0.97,0.98) * (vS - 0.12 * c.y);
          gl_FragColor = vec4(mix(col, uFogColor, vFog), a);
          #include <colorspace_fragment>
        }`,
      transparent: true, depthWrite: false,
    });
    this.points = new THREE.Points(g, this.material);
    this.points.frustumCulled = false;
    this.wind = new THREE.Vector3(0, 0, 4); // offshore (+z) by default
    this.rate = 1;
  }

  emit(x, y, z, vx, vy, vz, life, size, kind = 0) {
    if (this.n >= this.max) return;
    const i = this.n++, i3 = i * 3;
    this.kind[i] = kind; this.shade[i] = kind ? 0.82 + Math.random() * 0.18 : 1;
    this.p[i3] = x; this.p[i3 + 1] = y; this.p[i3 + 2] = z;
    this.v[i3] = vx; this.v[i3 + 1] = vy; this.v[i3 + 2] = vz;
    this.life[i] = life; this.age[i] = 0; this.size[i] = size;
  }

  spawnFrom(f, dt) {
    if (this.rate <= 0) return;
    const { NX, NZ } = DOMAIN;
    const tries = Math.floor(2500 * Math.min(dt, 0.05) / 0.016);
    for (let t = 0; t < tries; t++) {
      const i = 2 + ((Math.random() * (NX - 4)) | 0), j = 2 + ((Math.random() * (NZ - 4)) | 0), k = i + j * NX;
      const c = f.curl[k], b = f.brk[k], fo = f.foam[k], e = f.eta[k];
      let n = 0, up = 0, fwd = 1;
      if (c > 0.3 && Math.random() < c * 0.9 * this.rate) { n = 3; up = 3 + 4 * c; fwd = 1.25; }
      else if (b > 0.45 && fo > 0.15 && Math.random() < b * 0.5 * this.rate) { n = 2; up = 1.5 + 2.5 * b; fwd = 1.1; }
      // whitewater avalanche: Mavericks crumbles from the top and becomes a wall of aerated
      // water as tall as the wave, bearing down on everything in front of it. Fill the bore
      // front from its toe up past the crest with billowing roller.
      if (b > 0.28 && fo > 0.2 && Math.random() < b * 0.75 * this.rate) {
        const su = f.su ? f.su[k] : f.uc[k], sv = f.sv ? f.sv[k] : f.vc[k];
        const ahead = j > 6 ? f.eta[k - 6 * NX] : e, Hb = Math.max(0.5, e - ahead);
        const m = 2 + Math.floor(Hb / 2.5);
        for (let q = 0; q < m; q++) {
          const hgt = ahead + Hb * (0.15 + Math.random() * 1.15);
          this.emit(cellX(i) + (Math.random() - 0.5) * 4, hgt, cellZ(j) + (Math.random() - 0.5) * 4 - Math.random() * Hb * 0.6,
            su * (0.95 + Math.random() * 0.15), 0.5 + Math.random() * 2.5 * b, sv * (0.95 + Math.random() * 0.15),
            1.2 + Math.random() * 1.8, 2.5 + Math.random() * (2 + Hb * 0.7), 1);
        }
      }
      for (let q = 0; q < n; q++) {
        const x = cellX(i) + f.dispX[k] + (Math.random() - 0.5) * 2, z = cellZ(j) + f.dispZ[k] + (Math.random() - 0.5) * 2;
        this.emit(x, e + 0.2 + Math.random() * 0.6, z,
          f.uc[k] * fwd + (Math.random() - 0.5) * 2.5, up * (0.6 + Math.random() * 0.8), f.vc[k] * fwd + (Math.random() - 0.5) * 2.5,
          1.0 + Math.random() * 2.0, 0.5 + Math.random() * 1.3);
      }
    }
  }

  update(dt, sampler) {
    const { p, v, life, age, size, alpha, kind, shade } = this, w = this.wind, S = this._s || (this._s = {});
    let i = 0;
    while (i < this.n) {
      age[i] += dt;
      if (age[i] > life[i]) { // swap-remove
        const j = --this.n;
        if (i !== j) { p.copyWithin(i * 3, j * 3, j * 3 + 3); v.copyWithin(i * 3, j * 3, j * 3 + 3); life[i] = life[j]; age[i] = age[j]; size[i] = size[j]; kind[i] = kind[j]; shade[i] = shade[j]; }
        continue;
      }
      const i3 = i * 3, tl = age[i] / life[i];
      if (kind[i] === 1) {
        // whitewater: carried by the surface flow, boiling up and collapsing onto the surface
        v[i3 + 1] += -9.81 * dt * 0.22 - v[i3 + 1] * dt * 1.8;
        p[i3] += v[i3] * dt; p[i3 + 1] += v[i3 + 1] * dt; p[i3 + 2] += v[i3 + 2] * dt;
        if (sampler && (i & 3) === ((this._tick | 0) & 3)) {
          sampler(p[i3], p[i3 + 2], S);
          if (p[i3 + 1] < S.eta + 0.2) { p[i3 + 1] = S.eta + 0.2; if (v[i3 + 1] < 0) v[i3 + 1] *= -0.3; }
          const tu = S.su ?? S.u, tv = S.sv ?? S.v;
          v[i3] += (tu - v[i3]) * Math.min(1, dt * 8); v[i3 + 2] += (tv - v[i3 + 2]) * Math.min(1, dt * 8);
        }
        alpha[i] = 0.8 * Math.min(1, age[i] * 5) * (1 - tl * tl);
        size[i] *= 1 + dt * 0.5;
      } else {
        const k = Math.min(1, dt * 1.6);
        v[i3] += (w.x - v[i3]) * k; v[i3 + 2] += (w.z - v[i3 + 2]) * k;
        v[i3 + 1] += -9.81 * dt * 0.55 - v[i3 + 1] * dt * 0.8;
        p[i3] += v[i3] * dt; p[i3 + 1] += v[i3 + 1] * dt; p[i3 + 2] += v[i3 + 2] * dt;
        alpha[i] = 0.55 * Math.min(1, age[i] * 6) * (1 - tl);
        size[i] *= 1 + dt * 0.9; // mist expands
      }
      i++;
    }
    this._tick = (this._tick | 0) + 1;
    this.geometry.setDrawRange(0, this.n);
    const a = this.geometry.attributes;
    a.position.needsUpdate = a.aSize.needsUpdate = a.aAlpha.needsUpdate = a.aShade.needsUpdate = true;
  }
}
