// Tow / water-patrol personal watercraft with a rescue sled. Hull is lofted from
// cross-sections (deep-V planing hull, flared chines, raised deck, hood + seat), driver
// sits with hands on the bars. While towing, a rope runs to the surfer's hands; on a
// pickup the surfer lies on the sled behind the stern.
import * as THREE from 'three';
import { SKI } from '../sim/ski.js';
const SKI_ROPE = SKI.rope; // rope length, hitch to handle (m)

const V = THREE.Vector3;

function hullGeometry() {
  // stations along x (stern -> bow): [x, halfBeam, keelDepth, deckHeight]
  const st = [[-1.55, 0.50, 0.18, 0.42], [-1.2, 0.56, 0.24, 0.46], [-0.6, 0.6, 0.30, 0.50], [0.0, 0.6, 0.32, 0.52], [0.6, 0.55, 0.30, 0.54], [1.1, 0.44, 0.24, 0.55], [1.5, 0.28, 0.14, 0.52], [1.75, 0.06, 0.02, 0.45]];
  // section profile (half), from keel up the right side to deck centre: [u along beam, v height]
  const prof = (hb, kd, dh) => [[0, -kd], [hb * 0.55, -kd * 0.45], [hb * 0.92, -0.02], [hb, 0.12], [hb * 0.96, dh * 0.85], [hb * 0.55, dh], [0, dh + 0.04]];
  const pos = [], idx = [], nP = 7;
  for (const [x, hb, kd, dh] of st) {
    const p = prof(hb, kd, dh);
    for (let i = 0; i < nP; i++) pos.push(x, p[i][1], p[i][0]); // right side
    for (let i = nP - 2; i >= 1; i--) pos.push(x, p[i][1], -p[i][0]); // left side (no keel/deck dup)
  }
  const ring = nP + (nP - 2);
  for (let a = 0; a < st.length - 1; a++) for (let i = 0; i < ring; i++) {
    const i1 = (i + 1) % ring, p0 = a * ring + i, p1 = a * ring + i1, q0 = p0 + ring, q1 = p1 + ring;
    idx.push(p0, q0, p1, p1, q0, q1);
  }
  // transom
  const c0 = pos.length / 3; pos.push(st[0][0], 0.15, 0);
  for (let i = 0; i < ring; i++) idx.push(c0, i, (i + 1) % ring);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
  return g;
}

function capsule(r, a, b, mat) {
  const d = new V().subVectors(b, a), m = new THREE.Mesh(new THREE.CapsuleGeometry(r, Math.max(0.01, d.length() - 2 * r), 4, 10), mat);
  m.position.copy(a).addScaledVector(d, 0.5); m.quaternion.setFromUnitVectors(new V(0, 1, 0), d.normalize());
  return m;
}

export class JetSki {
  constructor() {
    this.g = new THREE.Group();
    const white = new THREE.MeshStandardMaterial({ color: 0xeef0f2, roughness: 0.35, metalness: 0.05 });
    const red = new THREE.MeshStandardMaterial({ color: 0xc81e2a, roughness: 0.45 });
    const black = new THREE.MeshStandardMaterial({ color: 0x141618, roughness: 0.7 });
    const grey = new THREE.MeshStandardMaterial({ color: 0x5a6068, roughness: 0.5, metalness: 0.4 });
    const hull = new THREE.Mesh(hullGeometry(), white); hull.side = THREE.DoubleSide; this.g.add(hull);
    // red rub rail along the chine
    const rail = new THREE.Mesh(new THREE.TorusGeometry(1, 0.035, 6, 40), red); rail.scale.set(1.62, 0.6, 1); rail.rotation.x = Math.PI / 2; rail.position.set(0.05, 0.12, 0); this.g.add(rail);
    // hood / cowling ahead of the bars
    const hood = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2), red);
    hood.scale.set(0.62, 0.22, 0.42); hood.position.set(0.72, 0.52, 0); this.g.add(hood);
    // seat (long saddle)
    const seat = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, 1.1, 4, 10), black); seat.rotation.z = Math.PI / 2; seat.scale.set(1, 1, 0.9); seat.position.set(-0.45, 0.62, 0); this.g.add(seat);
    // handlebar pole + bars + grips
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, 0.32, 8), grey); pole.position.set(0.32, 0.72, 0); pole.rotation.z = 0.35; this.g.add(pole);
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.78, 8), grey); bar.rotation.x = Math.PI / 2; bar.position.set(0.27, 0.88, 0); this.g.add(bar);
    for (const zz of [-0.39, 0.39]) { const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.12, 8), black); grip.rotation.x = Math.PI / 2; grip.position.set(0.27, 0.88, zz); this.g.add(grip); }
    // footwells (dark strips) and stern step
    for (const zz of [-0.47, 0.47]) { const fw = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.03, 0.14), black); fw.position.set(-0.35, 0.42, zz); this.g.add(fw); }
    // rescue sled: flat foam board with grab handles, hitched behind the stern
    const sledMat = new THREE.MeshStandardMaterial({ color: 0xf2c21a, roughness: 0.6 });
    const sled = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.12, 1.25), sledMat); sled.position.set(-2.55, 0.17, 0); this.g.add(sled);
    const sledNose = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.62, 0.12, 20, 1, false, 0, Math.PI), sledMat); sledNose.rotation.y = Math.PI / 2; sledNose.position.set(-1.68, 0.17, 0); sledNose.scale.set(0.35, 1, 1); this.g.add(sledNose);
    for (const zz of [-0.55, 0.55]) { const h = new THREE.Mesh(new THREE.TorusGeometry(0.12, 0.02, 6, 12, Math.PI), black); h.position.set(-2.55, 0.24, zz); this.g.add(h); }
    // driver: seated, leaning into the bars; helmet + PFD
    const suit = new THREE.MeshStandardMaterial({ color: 0x1b1d20, roughness: 0.7 });
    const pfd = new THREE.MeshStandardMaterial({ color: 0xff5a1f, roughness: 0.6 });
    const helm = new THREE.MeshStandardMaterial({ color: 0xf4f4f4, roughness: 0.3 });
    const hip = new V(-0.45, 0.82, 0), chest = new V(-0.18, 1.32, 0), head = new V(-0.08, 1.58, 0);
    this.g.add(capsule(0.17, hip, chest, pfd));
    const hd = new THREE.Mesh(new THREE.SphereGeometry(0.13, 14, 10), helm); hd.position.copy(head); this.g.add(hd);
    for (const sd of [-1, 1]) {
      const sh = new V(-0.2, 1.3, sd * 0.2), el = new V(0.05, 1.08, sd * 0.32), hand = new V(0.27, 0.9, sd * 0.38);
      this.g.add(capsule(0.05, sh, el, suit), capsule(0.045, el, hand, suit));
      const kn = new V(-0.05, 0.86, sd * 0.3), ft = new V(-0.4, 0.45, sd * 0.47), hp = new V(-0.45, 0.8, sd * 0.12);
      this.g.add(capsule(0.07, hp, kn, suit), capsule(0.06, kn, ft, suit));
    }
    this.ropePts = Array.from({ length: 25 }, () => new V()); this.sag = 0.5;
    this.rope = new THREE.Line(new THREE.BufferGeometry().setFromPoints(this.ropePts), new THREE.LineBasicMaterial({ color: 0xffe9a0 }));
    this.rope.frustumCulled = false;
    this.g.visible = false; this.rope.visible = false;
  }
  addTo(scene) { scene.add(this.g, this.rope); }

  // k: the Ski simulation (position, heading, speed, attitude)
  // dy: shift from the physics' water to the water as drawn; hAt(x, z): height of the drawn water
  update(k, board, surfer, dy = 0, hAt = null) {
    this.g.visible = true;
    this.g.position.set(k.x, k.y - 0.1 + dy, k.z);
    // yaw (hull +x is the bow), then sit on the local water slope, then bank into turns and lift the bow
    const yaw = new THREE.Quaternion().setFromAxisAngle(new V(0, 1, 0), k.h - Math.PI / 2);
    const tilt = new THREE.Quaternion().setFromUnitVectors(new V(0, 1, 0), new V(-k.gx, 1, -k.gz).normalize());
    const att = new THREE.Quaternion().setFromEuler(new THREE.Euler(k.bank, 0, k.pitch, 'XYZ'));
    this.g.quaternion.copy(tilt).multiply(yaw).multiply(att);
    // where the surfer is: on the seat behind the driver, on the sled, or out on the rope
    surfer.setOnSki(board.attach, this.g);
    const towing = board.input.tow && !board.ropeDropped && !board.attach && (board.state === 'standing' || board.state === 'popping');
    this.rope.visible = towing;
    if (towing) {
      this.g.updateMatrixWorld();
      const hitch = new V(-1.6, 0.75, 0).applyMatrix4(this.g.matrixWorld);
      const hand = new V(); surfer.parts.handL.getWorldPosition(hand);
      // a rope hangs in a curve: the slack (rope length less the span) sets how deep (a shallow
      // parabola of that arc length sags sqrt(3·span·slack/8)); under load it pulls nearly straight
      const d = hitch.distanceTo(hand), slack = Math.max(0, SKI_ROPE - d);
      const want = board.ropeTaut ? 0.012 * d : Math.max(0.012 * d, Math.sqrt(3 * d * slack / 8));
      this.sag += (want - this.sag) * 0.25;
      const P = this.ropePts, n = P.length - 1;
      for (let i = 0; i <= n; i++) {
        const t = i / n; P[i].copy(hitch).lerp(hand, t); P[i].y -= 4 * this.sag * t * (1 - t);
        if (hAt) { const w = hAt(P[i].x, P[i].z) + 0.03; if (P[i].y < w) P[i].y = w; } // slack rope lies on the water
      }
      this.rope.geometry.setFromPoints(P);
    }
  }
}
