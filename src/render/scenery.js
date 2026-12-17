// Sky dome and a stylized Pillar Point headland (cliffs + the radar dome) for context.
import * as THREE from 'three';
import { SKY_GLSL, NOISE_GLSL } from './shaders.js';
import { mulberry32 } from '../sim/config.js';
import { DEM_META, DEM_TERRAIN_B64 } from '../data/mavericks_dem.js';

export function makeSky(sunDir) {
  const m = new THREE.ShaderMaterial({
    uniforms: { uSunDir: { value: sunDir } },
    vertexShader: `varying vec3 vDir; void main(){ vDir = normalize((modelMatrix * vec4(position,1.0)).xyz - cameraPosition); vec4 p = projectionMatrix * viewMatrix * modelMatrix * vec4(position,1.0); gl_Position = p.xyww; }`,
    fragmentShader: `varying vec3 vDir; ${SKY_GLSL}
      void main(){ gl_FragColor = vec4(skyColor(normalize(vDir)), 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      }`,
    side: THREE.BackSide, depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(9000, 48, 24), m);
  mesh.frustumCulled = false;
  mesh.onBeforeRender = (r, s, cam) => mesh.position.copy(cam.position);
  return mesh;
}

export function makeHeadland(sunDir) {
  const group = new THREE.Group();
  const rnd = mulberry32(11);
  // terrain patch inshore (-z). Shoreline wiggles; cliffs rise steeply then plateau.
  const W = 5200, D = 1800, nx = 260, nz = 90;
  const g = new THREE.PlaneGeometry(W, D, nx, nz); g.rotateX(-Math.PI / 2);
  const p = g.attributes.position;
  const z0 = -1050; // approximate shoreline
  const nseed = Array.from({ length: 6 }, () => rnd() * 1000);
  const n1 = (x) => Math.sin(x * 0.0021 + nseed[0]) * 120 + Math.sin(x * 0.0057 + nseed[1]) * 50 + Math.sin(x * 0.019 + nseed[2]) * 14;
  const colors = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), zl = p.getZ(i) + z0 - D / 2 + 450;
    // Pillar Point juts seaward on the left side of the view
    const point = 260 * Math.exp(-Math.pow((x + 650) / 420, 2));
    const shore = z0 + n1(x) + point;
    const inland = shore - zl; // >0 is land
    let h = -6 + inland * 0.04;
    if (inland > 0) h = Math.min(55 + 18 * Math.sin(x * 0.004 + nseed[3]), 4 + inland * 0.9) + 6 * Math.sin(x * 0.03 + zl * 0.02);
    if (inland > 0 && inland < 45 && Math.abs(x + 650) > 600) h = Math.min(h, 2 + inland * 0.08); // beach in the bay
    p.setY(i, h); p.setZ(i, zl);
    const rock = [0.42, 0.37, 0.31], grass = [0.36, 0.42, 0.24], sand = [0.76, 0.69, 0.55];
    const c = h < 3 ? sand : h < 30 && inland < 120 ? rock : grass;
    colors.set(c, i * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  g.computeVertexNormals();
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true });
  group.add(new THREE.Mesh(g, mat));
  // radar dome on the point
  const dome = new THREE.Mesh(new THREE.SphereGeometry(16, 24, 16), new THREE.MeshLambertMaterial({ color: 0xf2f2ee }));
  dome.position.set(-640, 72, z0 + 140);
  group.add(dome);
  const tower = new THREE.Mesh(new THREE.CylinderGeometry(6, 8, 14, 12), new THREE.MeshLambertMaterial({ color: 0xd8d8d0 }));
  tower.position.set(-640, 60, z0 + 140);
  group.add(tower);
  return group;
}

// Real coastline: Pillar Point, the harbor breakwaters and the bluffs, from the NOAA DEM.
export function makeTerrain() {
  const m = DEM_META, W = m.tw, H = m.th;
  const bin = Uint8Array.from(atob(DEM_TERRAIN_B64), (c) => c.charCodeAt(0));
  const hdm = new Int16Array(bin.buffer, 0, W * H);
  const pos = new Float32Array(W * H * 3), col = new Float32Array(W * H * 3);
  let best = { h: -1e9 };
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const k = i + j * W, h = hdm[k] / 10;
    const x = m.t00[0] + i * m.tdx[0] + j * m.tdz[0], z = m.t00[1] + i * m.tdx[1] + j * m.tdz[1];
    const y = h > 0 ? h : Math.min(h, -6);
    pos[k * 3] = x; pos[k * 3 + 1] = y; pos[k * 3 + 2] = z;
    // slope from neighbours for cliff colouring
    const hr = i < W - 1 ? hdm[k + 1] / 10 : h, hd = j < H - 1 ? hdm[k + W] / 10 : h;
    const sl = Math.hypot(hr - h, hd - h) / 18;
    let c;
    if (h < 0.5) c = [0.62, 0.57, 0.46];
    else if (h < 3.5) c = [0.78, 0.71, 0.56];                       // beach sand
    else if (sl > 0.45) c = [0.52, 0.44, 0.34];                     // eroded bluff
    else c = h > 25 ? [0.40, 0.45, 0.27] : [0.47, 0.49, 0.31];      // coastal scrub
    const n = 0.92 + 0.16 * Math.sin(x * 0.07 + z * 0.05);
    col[k * 3] = c[0] * n; col[k * 3 + 1] = c[1] * n; col[k * 3 + 2] = c[2] * n;
    if (h > best.h && Math.hypot(x + 559, z + 1014) < 420) best = { h, x, z };
  }
  const idx = [];
  for (let j = 0; j < H - 1; j++) for (let i = 0; i < W - 1; i++) {
    const a = i + j * W, b = a + 1, c = a + W, d = c + 1;
    if (hdm[a] < -60 && hdm[b] < -60 && hdm[c] < -60 && hdm[d] < -60) continue; // deep water: skip
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(idx); g.computeVertexNormals();
  const group = new THREE.Group();
  const mesh = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));
  // winding depends on the frame's handedness; double-sided keeps it simple
  group.add(mesh);
  // Pillar Point Air Force Station radome on the high ground of the point
  if (best.h > 0) {
    const dome = new THREE.Mesh(new THREE.SphereGeometry(9, 24, 16), new THREE.MeshLambertMaterial({ color: 0xf4f4f0 }));
    dome.position.set(best.x, best.h + 9, best.z); group.add(dome);
    const base = new THREE.Mesh(new THREE.CylinderGeometry(5, 6, 9, 12), new THREE.MeshLambertMaterial({ color: 0xd8d8d0 }));
    base.position.set(best.x, best.h + 3, best.z); group.add(base);
  }
  group.userData.pointTop = best;
  return group;
}

export function makeLights(scene, sunDir) {
  const hemi = new THREE.HemisphereLight(0xbcd4ec, 0x2a3a40, 1.1);
  const sun = new THREE.DirectionalLight(0xfff0dd, 2.2);
  sun.position.copy(sunDir).multiplyScalar(1000);
  scene.add(hemi, sun);
  return { hemi, sun };
}
export { NOISE_GLSL };
