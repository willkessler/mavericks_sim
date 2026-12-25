import * as THREE from 'three';

// Foam wake: a ribbon laid on the water behind a planing hull (board or ski). Points drift with
// the surface water, follow its height, spread and fade, so you can read the line he drew on
// the face — and how fast the wave is moving under it.
const MAX = 520;

export class Wake {
  constructor({ width = 0.5, spread = 0.35, life = 10, spacing = 0.7, strength = 1 } = {}) {
    this.o = { width, spread, life, spacing, strength };
    this.pts = []; // {x, z, y, age, s, brk} ; brk=true starts a new segment
    this.last = null;
    this.s = {};
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(MAX * 2 * 3); this.uv = new Float32Array(MAX * 2 * 2); this.al = new Float32Array(MAX * 2);
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('uv', new THREE.BufferAttribute(this.uv, 2).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(this.al, 1).setUsage(THREE.DynamicDrawUsage));
    const idx = new Uint32Array((MAX - 1) * 6); this.idx = idx;
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    this.geometry = g;
    this.material = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */ `
        attribute float aAlpha; varying float vA; varying vec2 vUv; varying vec3 vW;
        void main() { vA = aAlpha; vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: /* glsl */ `
        varying float vA; varying vec2 vUv; varying vec3 vW; uniform float uTime;
        float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
        void main() {
          float across = abs(vUv.x * 2.0 - 1.0);
          // two bright rails of foam either side of a slightly darker centre, broken up into streaks
          float edge = smoothstep(1.0, 0.75, across) * (0.65 + 0.35 * smoothstep(0.15, 0.7, across));
          float streak = 0.35 + 0.65 * n(vec2(vUv.y * 1.1, vUv.x * 6.0)) * n(vW.xz * 1.3 + vUv.y * 0.2);
          float a = 0.95 * vA * edge * streak;
          if (a < 0.01) discard;
          gl_FragColor = vec4(vec3(0.93, 0.96, 0.98), a);
        }`,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 2;
  }

  reset() { this.pts.length = 0; this.last = null; this.wasEmitting = false; this._build(); }

  // emitting: is the hull planing right now? (x, z) = tail position, speed m/s
  update(dt, emitting, x, z, speed, sample, heightAt) {
    const o = this.o, P = this.pts, s = this.s;
    // age + drift with the surface water
    for (const p of P) {
      p.age += dt;
      sample(p.x, p.z, s);
      p.x += (s.su ?? s.u ?? 0) * dt * 0.9; p.z += (s.sv ?? s.v ?? 0) * dt * 0.9; p.y = heightAt ? heightAt(p.x, p.z) : s.eta;
    }
    while (P.length && P[0].age > o.life) P.shift();
    if (P.length && P[0].brk === false) P[0].brk = true;
    if (emitting && speed > 2.5) {
      const L = this.last;
      if (!L || Math.hypot(x - L.x, z - L.z) > o.spacing) {
        sample(x, z, s);
        // a jump (ski repositioned, respawn) starts a fresh segment instead of a long straight slab
        const jump = L && Math.hypot(x - L.x, z - L.z) > o.spacing * 6;
        const p = { x, z, y: s.eta, age: 0, s: Math.min(1, (speed - 2.5) / 9) * o.strength, brk: !this.wasEmitting || jump };
        P.push(p); if (P.length > MAX) P.shift();
        this.last = { x, z };
      }
    } else this.last = null;
    this.wasEmitting = emitting && speed > 2.5;
    this._build();
  }

  _build() {
    const o = this.o, P = this.pts, pos = this.pos, uv = this.uv, al = this.al, idx = this.idx;
    let ni = 0, dist = 0;
    for (let i = 0; i < P.length; i++) {
      const p = P[i], a = P[Math.max(0, i - 1)], b = P[Math.min(P.length - 1, i + 1)];
      let tx = b.x - a.x, tz = b.z - a.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      const w = o.width + o.spread * Math.sqrt(p.age);
      const fadeIn = Math.min(1, p.age * 6), life = 1 - p.age / o.life;
      const alpha = p.s * fadeIn * life * life * (P.length - i < 2 ? 0 : 1);
      if (i > 0) dist += Math.hypot(p.x - P[i - 1].x, p.z - P[i - 1].z);
      const y = p.y + 0.12;
      pos.set([p.x - tz * w, y, p.z + tx * w, p.x + tz * w, y, p.z - tx * w], i * 6);
      uv.set([0, dist, 1, dist], i * 4);
      al[i * 2] = al[i * 2 + 1] = p.brk ? 0 : alpha;
      if (i > 0 && !p.brk) { const v = (i - 1) * 2; idx.set([v, v + 2, v + 1, v + 1, v + 2, v + 3], ni); ni += 6; }
    }
    const g = this.geometry;
    g.setDrawRange(0, ni);
    g.attributes.position.needsUpdate = g.attributes.uv.needsUpdate = g.attributes.aAlpha.needsUpdate = true;
    g.index.needsUpdate = true;
  }
}
