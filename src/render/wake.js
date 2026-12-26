import * as THREE from 'three';

// Hull wake, laid on the water behind a planing board or ski: what you see from a drone.
// Two thin foam lines peel off the rails/fins and spread into a narrow V (fast at first, then
// slowing as the wave they make runs out of push), with a patchy strip of churned water and
// bubbles down the middle that fades sooner. Points drift with the surface water and follow its
// height, so you can read the line he drew on the face, and how fast the wave is moving under it.
const MAX = 520, STRIPS = 3; // left arm, right arm, centre turbulence

export class Wake {
  // angle: half-angle of the V (deg) at speed; arm: line width (m); centre: churn width at the tail
  constructor({ angle = 9, arm = 0.14, centre = 0.35, spreadT = 3, maxOff = 5, life = 10, spacing = 0.6, strength = 1 } = {}) {
    this.o = { tan: Math.tan(angle * Math.PI / 180), arm, centre, spreadT, maxOff, life, spacing, strength };
    this.pts = []; // {x, z, age, s, rx, rz, v, brk}; brk=true starts a new segment
    this.last = null;
    this.s = {};
    const g = new THREE.BufferGeometry(), V = MAX * 2 * STRIPS;
    this.pos = new Float32Array(V * 3); this.uv = new Float32Array(V * 2); this.al = new Float32Array(V); this.kind = new Float32Array(V);
    this.kind.fill(1, 2 * MAX * 2); // the third strip is the churned centre
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('uv', new THREE.BufferAttribute(this.uv, 2).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(this.al, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aKind', new THREE.BufferAttribute(this.kind, 1));
    this.idx = new Uint32Array((MAX - 1) * 6 * STRIPS);
    g.setIndex(new THREE.BufferAttribute(this.idx, 1).setUsage(THREE.DynamicDrawUsage));
    this.geometry = g;
    this.material = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */ `
        attribute float aAlpha; attribute float aKind; varying float vA; varying float vK; varying vec2 vUv; varying vec3 vW;
        void main() { vA = aAlpha; vK = aKind; vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: /* glsl */ `
        varying float vA; varying float vK; varying vec2 vUv; varying vec3 vW;
        float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
        void main() {
          float across = abs(vUv.x * 2.0 - 1.0), a;
          if (vK < 0.5) {
            // a crisp foam line, a little ragged along its length
            a = smoothstep(1.0, 0.35, across) * (0.6 + 0.4 * n(vec2(vUv.y * 2.3, vW.x * 0.7 + vW.z * 0.7)));
          } else {
            // churned water behind the fins: broken patches of bubbles, densest down the middle
            float m = n(vW.xz * 2.2 + vUv.y * 0.3) * n(vW.xz * 0.8 - vUv.y * 0.15);
            a = smoothstep(1.0, 0.2, across) * smoothstep(0.12, 0.45, m) * 0.8;
          }
          a *= vA;
          if (a < 0.01) discard;
          gl_FragColor = vec4(vec3(0.94, 0.97, 0.99), a);
        }`,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 2;
  }

  reset() { this.pts.length = 0; this.last = null; this.wasEmitting = false; this._build(); }

  // emitting: is the hull planing right now? (x, z) = tail position, speed m/s, (fx, fz) heading
  update(dt, emitting, x, z, speed, sample, heightAt, fx = 0, fz = 1) {
    const o = this.o, P = this.pts, s = this.s;
    for (const p of P) {
      p.age += dt;
      sample(p.x, p.z, s);
      p.x += (s.su ?? s.u ?? 0) * dt * 0.9; p.z += (s.sv ?? s.v ?? 0) * dt * 0.9;
    }
    while (P.length && P[0].age > o.life) P.shift();
    if (P.length && P[0].brk === false) P[0].brk = true;
    if (emitting && speed > 2.5) {
      const L = this.last;
      if (!L || Math.hypot(x - L.x, z - L.z) > o.spacing) {
        const jump = L && Math.hypot(x - L.x, z - L.z) > o.spacing * 6;
        const hl = Math.hypot(fx, fz) || 1;
        P.push({ x, z, age: 0, s: Math.min(1, (speed - 2.5) / 9) * o.strength, rx: -fz / hl, rz: fx / hl, v: speed * o.tan, brk: !this.wasEmitting || jump });
        if (P.length > MAX) P.shift();
        this.last = { x, z };
      }
    } else this.last = null;
    this.wasEmitting = emitting && speed > 2.5;
    this._build(heightAt, sample);
  }

  _build(heightAt, sample) {
    const o = this.o, P = this.pts, pos = this.pos, uv = this.uv, al = this.al, idx = this.idx, s = this.s;
    let ni = 0, dist = 0;
    const y0 = (x, z) => (heightAt ? heightAt(x, z) : sample ? sample(x, z, s).eta : 0) + 0.06;
    for (let i = 0; i < P.length; i++) {
      const p = P[i], a = P[Math.max(0, i - 1)], b = P[Math.min(P.length - 1, i + 1)];
      let tx = b.x - a.x, tz = b.z - a.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      if (i > 0) dist += Math.hypot(p.x - P[i - 1].x, p.z - P[i - 1].z);
      // how far each arm has spread from the track: the V opens at the hull's angle, then slows
      const off = Math.min(o.maxOff, 0.22 + p.v * o.spreadT * (1 - Math.exp(-p.age / o.spreadT)));
      const life = 1 - p.age / o.life, fadeIn = Math.min(1, p.age * 8), tail = P.length - i < 2 ? 0 : 1;
      const armA = p.brk ? 0 : p.s * fadeIn * life * life * tail;
      const cenA = p.brk ? 0 : p.s * fadeIn * Math.max(0, 1 - p.age / (o.life * 0.45)) * tail;
      for (let k = 0; k < STRIPS; k++) {
        let cx = p.x, cz = p.z, w;
        if (k < 2) { const sg = k ? 1 : -1; cx += p.rx * off * sg; cz += p.rz * off * sg; w = o.arm * (1 + 0.25 * p.age); }
        else w = o.centre + 0.18 * p.age;
        const y = y0(cx, cz), v = (k * MAX + i) * 2;
        pos.set([cx - tz * w, y, cz + tx * w, cx + tz * w, y, cz - tx * w], v * 3);
        uv.set([0, dist, 1, dist], v * 2);
        al[v] = al[v + 1] = k < 2 ? armA : cenA;
        if (i > 0 && !p.brk) { idx.set([v - 2, v, v - 1, v - 1, v, v + 1], ni); ni += 6; }
      }
    }
    const g = this.geometry;
    g.setDrawRange(0, ni);
    g.attributes.position.needsUpdate = g.attributes.uv.needsUpdate = g.attributes.aAlpha.needsUpdate = true;
    g.index.needsUpdate = true;
  }
}
