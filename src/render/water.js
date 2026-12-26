import * as THREE from 'three';
import { DOMAIN, cellX, cellZ } from '../sim/config.js';
import { WATER_FRAG, NOISE_GLSL } from './shaders.js';

// analytic far-field swell, shared by the open ocean and the blended rim of the sim patch
const RIM = 22; // cells

const FAR_GLSL = /* glsl */ `
        uniform vec4 uComp[16]; uniform vec4 uKz[16]; uniform sampler2D uPhiTex; uniform int uNC;
        uniform float uDTop, uZTop, uZBot, uZTopCell, uTime;
        const float LZ = ${DOMAIN.LZ.toFixed(1)};
        const float NZf = ${DOMAIN.NZ.toFixed(1)};
        uniform float uBaseBot, uBaseTop;
        float baseDepth(float z) { return mix(uBaseBot, uBaseTop, clamp((z + LZ * 0.5) / LZ, 0.0, 1.0)); }
        float phiAt(int c, float t) {
          float fj = clamp(t, 0.0, 1.0) * (NZf - 1.0), j0 = floor(fj), f = fj - j0, u = (float(c) + 0.5) / 16.0;
          float a = texture2D(uPhiTex, vec2(u, (j0 + 0.5) / NZf)).r;
          float b = texture2D(uPhiTex, vec2(u, (min(j0 + 1.0, NZf - 1.0) + 0.5) / NZf)).r;
          return mix(a, b, f);
        }
        // analytic open-ocean swell: returns (eta, d eta/dx, d eta/dz)
        vec3 farWave(vec3 p) {
          float d = baseDepth(p.z);
          float shoal = pow(uDTop / d, 0.25);
          // inshore of the domain the waves have broken: fade (matches the sponge)
          float fade = smoothstep(uZBot + 4.0, uZBot + 56.0, p.z);
          float eta = 0.0, dex = 0.0, dez = 0.0;
          for (int c = 0; c < 16; c++) {
            if (c >= uNC) break;
            vec4 C = uComp[c]; vec4 K = uKz[c];
            float phiZ, kz;
            if (p.z >= uZTopCell) { phiZ = -(p.z - uZTopCell) * K.x + phiAt(c, 1.0); kz = K.x; }
            else if (p.z <= uZBot) { phiZ = K.y + (uZBot - p.z) * K.z; kz = K.z; }
            else {
              float t = (p.z - uZBot) / (uZTopCell - uZBot);
              phiZ = phiAt(c, t);
              float k = C.x / sqrt(9.81 * d); kz = sqrt(max(k * k - C.y * C.y, 1e-8));
            }
            float th = C.y * p.x + phiZ - C.x * uTime + C.w;
            float A = C.z * shoal * fade;
            eta += A * cos(th);
            dex += -A * sin(th) * C.y;
            dez += A * sin(th) * kz; // dphi/dz = -kz
          }
          return vec3(eta, dex, dez);
        }
`;

export function makeWaterUniforms(sunDir) {
  const { LZ, DX } = DOMAIN;
  return {
    uComp: { value: Array.from({ length: 16 }, () => new THREE.Vector4()) },
    uKz: { value: Array.from({ length: 16 }, () => new THREE.Vector4()) }, // kzTop, phiBot, kzBot, _
    uPhiTex: { value: null }, uNC: { value: 0 }, uDTop: { value: 30 }, uBaseBot: { value: 16 }, uBaseTop: { value: 30 },
    uZTop: { value: LZ / 2 }, uZBot: { value: -LZ / 2 + DX / 2 }, uZTopCell: { value: LZ / 2 - DX / 2 },
    uSunDir: { value: sunDir },
    uTime: { value: 0 },
    uContours: { value: 0 },
    uChop: { value: 1 },
    uLerp: { value: 1 },
    uFogColor: { value: new THREE.Color(0.66, 0.74, 0.82) },
    uFogDensity: { value: 1 / 2600 },
  };
}

// ---------------- simulated domain ----------------
export class SimWater {
  constructor(depth, uniforms) {
    const { NX, NZ } = DOMAIN, N = NX * NZ;
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(N * 3); this.nrm = new Float32Array(N * 3); this.prevY = new Float32Array(N); this.prev = new Float32Array(N * 3);
    this.foam = new Float32Array(N); this.curl = new Float32Array(N);
    for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) { const k = i + j * NX; this.pos[k * 3] = cellX(i); this.pos[k * 3 + 2] = cellZ(j); this.prev[k * 3] = cellX(i); this.prev[k * 3 + 2] = cellZ(j); this.nrm[k * 3 + 1] = 1; }
    const idx = new Uint32Array((NX - 1) * (NZ - 1) * 6); let p = 0;
    for (let j = 0; j < NZ - 1; j++) for (let i = 0; i < NX - 1; i++) {
      const a = i + j * NX, b = a + 1, c = a + NX, d = c + 1;
      idx[p++] = a; idx[p++] = c; idx[p++] = b; idx[p++] = b; idx[p++] = c; idx[p++] = d;
    }
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    const dyn = (arr, n) => { const at = new THREE.BufferAttribute(arr, n); at.setUsage(THREE.DynamicDrawUsage); return at; };
    g.setAttribute('position', dyn(this.pos, 3));
    g.setAttribute('normal', dyn(this.nrm, 3));
    g.setAttribute('aFoam', dyn(this.foam, 1));
    g.setAttribute('aCurl', dyn(this.curl, 1));
    g.setAttribute('aDepth', new THREE.BufferAttribute(Float32Array.from(depth), 1));
    // rim weight: 0 on the outer cells (pure analytic swell, identical to the open ocean beyond)
    // ramping to 1 (pure simulation) RIM cells in — removes any step or shading seam at the patch edge
    this.edge = new Float32Array(N);
    for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
      const e = Math.min(i, NX - 1 - i, j, NZ - 1 - j), t = Math.min(1, Math.max(0, (e - 3) / RIM));
      this.edge[i + j * NX] = t * t * (3 - 2 * t);
    }
    g.setAttribute('aEdge', new THREE.BufferAttribute(this.edge, 1));
    // previous solver frame's height: the shader blends prev -> current between solver steps
    g.setAttribute('aPrev', dyn(this.prev, 3)); // whole vertex (height and chop), so both blend
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), Math.hypot(DOMAIN.W, DOMAIN.LZ));
    this.geometry = g;
    this.material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: /* glsl */ `
        attribute float aFoam; attribute float aCurl; attribute float aDepth; attribute float aEdge; attribute vec3 aPrev;
        uniform float uLerp;
        varying vec3 vWorld; varying vec3 vNormal; varying float vFoam; varying float vCurl; varying float vDepth;
        ${FAR_GLSL}
        ${NOISE_GLSL}
        void main() {
          vec3 p = mix(aPrev, position, uLerp); vec3 nn = normal; float fo = aFoam, cu = aCurl;
          if (aEdge < 1.0) {
            vec3 F = farWave(p);
            p.y = mix(F.x, p.y, aEdge);
            nn = normalize(mix(normalize(vec3(-F.y, 1.0, -F.z)), nn, aEdge));
            fo *= aEdge; cu *= aEdge;
          }
          vec4 w = modelMatrix * vec4(p, 1.0);
          // aerated whitewater stands proud of the surface and boils
          float f = clamp(fo, 0.0, 1.4);
          // only thick, freshly broken whitewater boils up proud of the surface; a wake's thin foam
          // lies flat on it (lifting that would draw the water over the board)
          w.y += smoothstep(0.7, 1.2, f) * f * (0.5 + 1.8 * fbm(w.xz * 0.12 + vec2(uTime * 0.45, -uTime * 0.33))) * (0.6 + 0.4 * clamp(cu + f, 0.0, 1.0));
          vWorld = w.xyz; vNormal = nn; vFoam = fo; vCurl = cu; vDepth = mix(baseDepth(p.z), aDepth, aEdge);
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: WATER_FRAG,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
  }

  // height of the surface as drawn (blend of the last two solver frames), for things laid on it
  heightAt(x, z, lerp = 1) {
    const { NX, NZ, DX, W, LZ } = DOMAIN;
    const fi = Math.min(NX - 1.001, Math.max(0, (x + W / 2) / DX - 0.5)), fj = Math.min(NZ - 1.001, Math.max(0, (z + LZ / 2) / DX - 0.5));
    const i = fi | 0, j = fj | 0, ti = fi - i, tj = fj - j, k = i + j * NX, p = this.pos, q = this.prevY;
    const h = (kk) => q[kk] + (p[kk * 3 + 1] - q[kk]) * lerp;
    return (h(k) * (1 - ti) + h(k + 1) * ti) * (1 - tj) + (h(k + NX) * (1 - ti) + h(k + NX + 1) * ti) * tj;
  }

  // height of the surface as drawn at a point: the mesh is shifted sideways by the chop, so find
  // the grid point that lands at (x, z) first (a couple of fixed-point steps), then blend
  drawnHeight(x, z, lerp = 1) {
    const { NX, NZ, DX, W, LZ } = DOMAIN, p = this.pos, q = this.prev;
    let sx = x, sz = z;
    for (let it = 0; it < 3; it++) {
      const fi = Math.min(NX - 1.001, Math.max(0, (sx + W / 2) / DX - 0.5)), fj = Math.min(NZ - 1.001, Math.max(0, (sz + LZ / 2) / DX - 0.5));
      const i = fi | 0, j = fj | 0, ti = fi - i, tj = fj - j, k = i + j * NX;
      const at = (kk, o) => q[kk * 3 + o] + (p[kk * 3 + o] - q[kk * 3 + o]) * lerp;
      const bl = (o) => (at(k, o) * (1 - ti) + at(k + 1, o) * ti) * (1 - tj) + (at(k + NX, o) * (1 - ti) + at(k + NX + 1, o) * ti) * tj;
      const gx = bl(0), gz = bl(2), cx = (i + ti + 0.5) * DX - W / 2, cz = (j + tj + 0.5) * DX - LZ / 2;
      if (it === 2) return bl(1);
      sx = x - (gx - cx); sz = z - (gz - cz);
    }
    void NZ;
  }

  update(f) {
    const { NX, NZ } = DOMAIN, N = NX * NZ, pos = this.pos, nrm = this.nrm;
    const { eta, dispX, dispZ, nrmX, nrmY, nrmZ } = f;
    for (let j = 0; j < NZ; j++) {
      const z = cellZ(j);
      for (let i = 0; i < NX; i++) {
        const k = i + j * NX, k3 = k * 3;
        const we = this.edge[k]; // rim blends to the analytic swell in the shader; no horizontal chop there
        this.prevY[k] = pos[k3 + 1]; this.prev[k3] = pos[k3]; this.prev[k3 + 1] = pos[k3 + 1]; this.prev[k3 + 2] = pos[k3 + 2];
        pos[k3] = cellX(i) + dispX[k] * we; pos[k3 + 1] = eta[k]; pos[k3 + 2] = z + dispZ[k] * we;
        nrm[k3] = nrmX[k]; nrm[k3 + 1] = nrmY[k]; nrm[k3 + 2] = nrmZ[k];
      }
    }
    this.foam.set(f.foam.subarray(0, N)); this.curl.set(f.curl.subarray(0, N));
    const a = this.geometry.attributes;
    a.position.needsUpdate = a.normal.needsUpdate = a.aFoam.needsUpdate = a.aCurl.needsUpdate = a.aPrev.needsUpdate = true;
  }
}

// ---------------- analytic far-field ocean ----------------
// Same spectral components as the wavemaker, evaluated in the vertex shader, on a ring
// mesh with a hole where the simulated domain is. Spacing grows with distance.
export class FarOcean {
  constructor(uniforms, swellInfo) {
    const { W, LZ, DX } = DOMAIN;
    const inset = 2 * DX; // overlap the sim's rim, where both surfaces are the same analytic swell
    const x0 = -W / 2 + DX / 2 + inset, x1 = W / 2 - DX / 2 - inset, z0 = -LZ / 2 + DX / 2 + inset, z1 = LZ / 2 - DX / 2 - inset;
    const axis = (a0, a1, far) => {
      const inner = []; const n = Math.ceil((a1 - a0) / 6);
      for (let i = 0; i <= n; i++) inner.push(a0 + ((a1 - a0) * i) / n);
      const lo = [], hi = []; let s = 6, d = 0;
      while (d < far) { s *= 1.12; d += s; lo.unshift(a0 - d); hi.push(a1 + d); }
      return lo.concat(inner, hi);
    };
    const xs = axis(x0, x1, 4500), zs = axis(z0, z1, 4500);
    const pos = [], idx = [];
    for (let j = 0; j < zs.length; j++) for (let i = 0; i < xs.length; i++) pos.push(xs[i], 0, zs[j]);
    const nx = xs.length;
    for (let j = 0; j < zs.length - 1; j++) for (let i = 0; i < nx - 1; i++) {
      const cx = (xs[i] + xs[i + 1]) / 2, cz = (zs[j] + zs[j + 1]) / 2;
      if (cx > x0 && cx < x1 && cz > z0 && cz < z1) continue; // hole
      const a = i + j * nx, b = a + 1, c = a + nx, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    this.uniforms = uniforms; // shared with SimWater (its rim blends into this swell)
    this.setSwell(swellInfo);
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: /* glsl */ `
        varying vec3 vWorld; varying vec3 vNormal; varying float vFoam; varying float vCurl; varying float vDepth;
        ${FAR_GLSL}
        void main() {
          vec3 p = position;
          float d = baseDepth(p.z);
          vec3 F = farWave(p); float eta = F.x, dex = F.y, dez = F.z;
          p.y = eta - 0.08; // tucked just under the sim's (blended) edge
          vec4 w = modelMatrix * vec4(p, 1.0);
          vWorld = w.xyz; vNormal = normalize(vec3(-dex, 1.0, -dez)); vFoam = 0.0; vCurl = 0.0; vDepth = d; // same depth tint as the sim edge: no colour seam
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: WATER_FRAG,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
  }

  setSwell(info) {
    const { NZ } = DOMAIN, n = Math.min(16, info.comps.length);
    const data = new Float32Array(16 * NZ);
    for (let c = 0; c < n; c++) {
      const C = info.comps[c];
      this.uniforms.uComp.value[c].set(C.w, C.kx, C.a, C.phase0);
      this.uniforms.uKz.value[c].set(C.kzTop, C.phiZ[0], C.kzRow[0], 0);
      for (let j = 0; j < NZ; j++) data[j * 16 + c] = C.phiZ[j];
    }
    if (this.uniforms.uPhiTex.value) this.uniforms.uPhiTex.value.dispose();
    const tex = new THREE.DataTexture(data, 16, NZ, THREE.RedFormat, THREE.FloatType);
    tex.minFilter = tex.magFilter = THREE.NearestFilter; // linear float filtering isn't universal
    tex.needsUpdate = true;
    this.uniforms.uPhiTex.value = tex;
    this.uniforms.uNC.value = n;
    this.uniforms.uDTop.value = info.dTop;
    if (info.base) { this.uniforms.uBaseBot.value = info.base.bot; this.uniforms.uBaseTop.value = info.base.top; }
  }
}
