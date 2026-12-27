import * as THREE from 'three';

// Hull wake, laid on the water behind a planing board or ski: what you see from a drone.
// Two lines of bubbles peel off the rails/fins and spread into a narrow V (fast at first, then
// slowing as the wave they make runs out of push), with a patchy strip of churned water down the
// middle. It isn't a contrail: right behind the hull the lines are fairly dense, then they widen,
// blur and break into patches of fizz as the bubbles rise and the chop tears them up, and they're
// gone within a few seconds. Points drift with the surface water and follow its height, so you
// can still read the line he drew on the face for a moment, and how the water moves under it.
const MAX = 520, STRIPS = 3; // left arm, right arm, centre turbulence

export class Wake {
  // angle: half-angle of the V (deg) at speed; arm: line width (m); centre: churn width at the tail
  constructor({ angle = 9, arm = 0.14, centre = 0.35, spreadT = 3, maxOff = 5, life = 10, spacing = 0.6, strength = 1 } = {}) {
    this.o = { tan: Math.tan(angle * Math.PI / 180), arm, centre, spreadT, maxOff, life, spacing, strength };
    this.seed = Math.random() * 100;
    this.pts = []; // {x, z, age, s, rx, rz, v, brk}; brk=true starts a new segment
    this.last = null;
    this.s = {};
    const g = new THREE.BufferGeometry(), V = MAX * 2 * STRIPS;
    this.pos = new Float32Array(V * 3); this.uv = new Float32Array(V * 2); this.al = new Float32Array(V); this.kind = new Float32Array(V); this.ag = new Float32Array(V);
    this.kind.fill(1, 2 * MAX * 2); // the third strip is the churned centre
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('uv', new THREE.BufferAttribute(this.uv, 2).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(this.al, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aKind', new THREE.BufferAttribute(this.kind, 1));
    g.setAttribute('aAge', new THREE.BufferAttribute(this.ag, 1).setUsage(THREE.DynamicDrawUsage));
    this.idx = new Uint32Array((MAX - 1) * 6 * STRIPS);
    g.setIndex(new THREE.BufferAttribute(this.idx, 1).setUsage(THREE.DynamicDrawUsage));
    this.geometry = g;
    this.material = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */ `
        attribute float aAlpha; attribute float aKind; attribute float aAge; varying float vA; varying float vK; varying float vAge; varying vec2 vUv; varying vec3 vW;
        void main() { vA = aAlpha; vK = aKind; vAge = aAge; vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: /* glsl */ `
        varying float vA; varying float vK; varying float vAge; varying vec2 vUv; varying vec3 vW;
        float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
        void main() {
          float across = abs(vUv.x * 2.0 - 1.0), a;
          // fizz: fine bubble speckle; clumps: the patches the chop breaks the line into
          float fizz = n(vW.xz * 4.5) * 0.6 + n(vW.xz * 11.0) * 0.4;
          float clump = n(vW.xz * 0.55 + vUv.y * 0.05) * 0.65 + n(vW.xz * 1.6) * 0.35;
          float old = clamp(vAge / 2.5, 0.0, 1.0); // fresh line -> scattered patches
          if (vK < 0.5) {
            // a soft-edged band of bubbles (no crisp edge), thinning and breaking up as it ages
            float core = exp(-across * across * mix(4.0, 2.2, old));
            float patchy = smoothstep(mix(0.15, 0.5, old), mix(0.55, 0.85, old), clump);
            a = core * mix(0.75 + 0.25 * fizz, fizz * 1.3, old) * mix(1.0, patchy, 0.35 + 0.65 * old);
          } else {
            // churned water behind the fins: broken patches of bubbles, densest down the middle
            float m = clump * (0.55 + 0.45 * fizz);
            a = exp(-across * across * 2.5) * smoothstep(mix(0.2, 0.45, old), 0.7, m) * 0.75;
          }
          a *= vA;
          if (a < 0.01) discard;
          gl_FragColor = vec4(vec3(0.92, 0.96, 0.98), a);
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
      // (the lines wander a little: the bubbles ride the chop, they don't sit on a ruled line)
      const wob = 1 + 0.35 * Math.sin(dist * 0.21 + this.seed) * Math.min(1, p.age * 0.7);
      const off = Math.min(o.maxOff, 0.22 + p.v * o.spreadT * (1 - Math.exp(-p.age / o.spreadT))) * wob;
      // fading out fast at first (the big bubbles pop and rise), then a faint lingering trace
      const life = Math.max(0, 1 - p.age / o.life), fadeIn = Math.min(1, p.age * 8), tail = P.length - i < 2 ? 0 : 1;
      const armA = p.brk ? 0 : p.s * fadeIn * life * life * Math.exp(-p.age / (o.life * 0.3)) * tail;
      const cenA = p.brk ? 0 : p.s * fadeIn * Math.max(0, 1 - p.age / (o.life * 0.4)) * tail;
      for (let k = 0; k < STRIPS; k++) {
        let cx = p.x, cz = p.z, w;
        // the band widens as the bubbles disperse
        if (k < 2) { const sg = k ? 1 : -1; cx += p.rx * off * sg; cz += p.rz * off * sg; w = o.arm * (1.6 + 1.6 * p.age); }
        else w = o.centre + 0.45 * p.age;
        const y = y0(cx, cz), v = (k * MAX + i) * 2;
        pos.set([cx - tz * w, y, cz + tx * w, cx + tz * w, y, cz - tx * w], v * 3);
        uv.set([0, dist, 1, dist], v * 2);
        al[v] = al[v + 1] = k < 2 ? armA : cenA; this.ag[v] = this.ag[v + 1] = p.age;
        if (i > 0 && !p.brk) { idx.set([v - 2, v, v - 1, v - 1, v, v + 1], ni); ni += 6; }
      }
    }
    const g = this.geometry;
    g.setDrawRange(0, ni);
    g.attributes.position.needsUpdate = g.attributes.uv.needsUpdate = g.attributes.aAlpha.needsUpdate = g.attributes.aAge.needsUpdate = true;
    g.index.needsUpdate = true;
  }
}
