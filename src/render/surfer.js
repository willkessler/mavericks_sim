// Board mesh + a simple procedural rider rig (2-bone IK legs, posed torso/arms).
// The rider is purely visual for now; balance lives in Board (riderUp).
import * as THREE from 'three';
import { BOARD, halfWidth, rocker } from '../sim/board.js';

const V3 = THREE.Vector3;

function boardGeometry() {
  const L = BOARD.length, nu = 48, nv = 20, pos = [], idx = [];
  for (let a = 0; a <= nu; a++) {
    const x = -L / 2 + (L * a) / nu;
    const hw = Math.max(0.004, halfWidth(x)), t = Math.max(0.012, 0.085 * Math.pow(Math.max(0, 1 - Math.pow((x - 0.1) / (L / 2), 2)), 0.6));
    const yc = rocker(x) - 0.03 + t / 2;
    for (let b = 0; b <= nv; b++) {
      const th = (b / nv) * Math.PI * 2;
      const s = Math.sin(th), c = Math.cos(th);
      const y = yc + (s > 0 ? s * t * 0.5 : s * t * 0.5 * 0.55);
      pos.push(x, y, c * hw);
    }
  }
  for (let a = 0; a < nu; a++) for (let b = 0; b < nv; b++) {
    const i = a * (nv + 1) + b, j = i + nv + 1;
    idx.push(i, i + 1, j, j, i + 1, j + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
  return g;
}

export class SurferModel {
  constructor() {
    this.boardGroup = new THREE.Group();
    const boardMesh = new THREE.Mesh(boardGeometry(), new THREE.MeshStandardMaterial({ color: 0xf4f1ea, roughness: 0.35 }));
    boardMesh.side = THREE.DoubleSide;
    this.boardGroup.add(boardMesh); this.boardParts = [boardMesh];
    const stringer = new THREE.Mesh(new THREE.BoxGeometry(BOARD.length * 0.92, 0.012, 0.03), new THREE.MeshStandardMaterial({ color: 0xc23a2a }));
    stringer.position.set(0.05, 0.075, 0); this.boardGroup.add(stringer); this.boardParts.push(stringer);
    const finMat = new THREE.MeshStandardMaterial({ color: 0x222222 });
    for (const [x, z, h] of [[-1.42, 0, 0.14], [-1.2, 0.13, 0.12], [-1.2, -0.13, 0.12]]) {
      const fin = new THREE.Mesh(new THREE.BoxGeometry(0.12, h, 0.01), finMat); fin.position.set(x, -0.04 - h / 2, z); this.boardGroup.add(fin); this.boardParts.push(fin);
    }
    // rider
    this.rider = new THREE.Group();
    const suit = new THREE.MeshStandardMaterial({ color: 0x15171a, roughness: 0.6 });
    const skin = new THREE.MeshStandardMaterial({ color: 0xc89878, roughness: 0.7 });
    const vest = new THREE.MeshStandardMaterial({ color: 0xff5a1f, roughness: 0.6 }); // inflatable vest, Mavericks staple
    const cap = (r, m) => { const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(r, 1, 4, 10), m); this.rider.add(mesh); return mesh; };
    this.parts = {
      torso: cap(0.16, vest), head: new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), suit),
      uArmL: cap(0.05, suit), lArmL: cap(0.045, suit), uArmR: cap(0.05, suit), lArmR: cap(0.045, suit),
      thighL: cap(0.075, suit), shinL: cap(0.06, suit), thighR: cap(0.075, suit), shinR: cap(0.06, suit),
      handL: new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), skin), handR: new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), skin),
    };
    this.rider.add(this.parts.head, this.parts.handL, this.parts.handR);
    this.root = new THREE.Group();
    this.root.add(this.boardGroup);
    this.boardGroup.add(this.rider); // rider posed in board-local space
    this.wipeRider = false;
    this.t = 0;
    this.leash = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new V3(), new V3()]), new THREE.LineBasicMaterial({ color: 0x111111 }));
    this.leash.frustumCulled = false;
    for (const m of Object.values(this.parts)) m.castShadow = false;
  }

  addTo(scene) { scene.add(this.root, this.leash); }

  // on the ski: 'sled' = lying on his board on the rescue sled; 'seat' = doubled up behind the
  // driver (rider moves into the ski's frame, board stays on the sled)
  setOnSki(mode, skiGroup) {
    mode = mode || null;
    if (mode === this._skiMode) return;
    const wasSeat = this._skiMode === 'seat'; this._skiMode = mode;
    if (mode === 'seat') { this.rider.parent && this.rider.parent.remove(this.rider); skiGroup.add(this.rider); this.rider.position.set(-0.98, 0.5, 0); this.rider.quaternion.identity(); }
    else if (wasSeat) { this.rider.parent && this.rider.parent.remove(this.rider); this.boardGroup.add(this.rider); this.rider.position.set(0, 0, 0); this.rider.quaternion.identity(); }
  }

  _limb(mesh, a, b) {
    const d = new V3().subVectors(b, a), len = d.length();
    mesh.position.copy(a).addScaledVector(d, 0.5);
    mesh.quaternion.setFromUnitVectors(new V3(0, 1, 0), d.normalize());
    const r = mesh.geometry.parameters.radius;
    mesh.scale.set(1, Math.max(0.01, len - 0.0) / (1 + 2 * r) * 1.0 + 0.0001, 1);
  }

  // 2-bone IK: knee bends toward `pole`
  _ik(hip, foot, l1, l2, pole) {
    const d = new V3().subVectors(foot, hip), L = Math.min(d.length(), l1 + l2 - 1e-3);
    const dir = d.clone().normalize();
    const a = (l1 * l1 - l2 * l2 + L * L) / (2 * L), h = Math.sqrt(Math.max(0, l1 * l1 - a * a));
    const side = pole.clone().sub(dir.clone().multiplyScalar(pole.dot(dir))).normalize();
    return hip.clone().addScaledVector(dir, a).addScaledVector(side, h);
  }

  update(board, dt) {
    this.t += dt; this._dt = dt;
    const P = this.parts;
    // place board: physics pos is COM; board origin = pos - R*com
    const com = board.comLocal || new V3(0, 0.1, 0);
    this.boardGroup.quaternion.copy(board.q);
    this.boardGroup.position.copy(board.pos).sub(com.clone().applyQuaternion(board.q));

    const wiped = board.state === 'wiped' && board.wipe;
    if (wiped && !this.wipeRider) { this.boardGroup.remove(this.rider); this.root.add(this.rider); this.wipeRider = true; }
    if (!wiped && this.wipeRider) { this.root.remove(this.rider); this.boardGroup.add(this.rider); this.wipeRider = false; this.rider.position.set(0, 0, 0); this.rider.quaternion.identity(); }

    let J;
    if (this._skiMode === 'seat') { J = this._astride(); this._apply(J); return; }
    if (wiped) {
      const W = board.wipe;
      this.rider.position.copy(W.rider);
      const s = W.spin, k = this.t * 0.9;
      this.rider.quaternion.setFromEuler(new THREE.Euler(s.x * k, s.y * k, s.z * k));
      J = this._starfish();
      const lp = new V3(0.15, 0.95, 0).applyMatrix4(this.rider.matrixWorld);
      this.leash.geometry.setFromPoints([this.boardGroup.position.clone().add(new V3(-1.5, 0.05, 0).applyQuaternion(board.q)), lp]);
      this.leash.visible = true;
    } else {
      this.leash.visible = false;
      const standing = board.state === 'standing' || board.state === 'popping' || board.state === 'towing';
      const prone = this._prone(board);
      if (board.state === 'popping') {
        const u = Math.min(1, board.stateT / 0.45), e = u * u * (3 - 2 * u);
        const st = this._standing(board);
        J = {}; for (const key in st) J[key] = prone[key].clone().lerp(st[key], e);
      } else if (!standing && !board.carried && board.speed() < 1.2 && board.input.paddle === 0 && !board.input.duck && board.duckT <= 0) {
        // waiting in the lineup: sitting up, legs in the water
        this.sitBlend = Math.min(1, (this.sitBlend || 0) + dt * 1.5);
        const sit = this._sitting(); J = {}; for (const key in sit) J[key] = prone[key].clone().lerp(sit[key], this.sitBlend);
      } else { this.sitBlend = 0; J = standing ? this._standing(board) : prone; }
    }
    this._apply(J);
  }

  _apply(J) {
    const P = this.parts;
    this._limb(P.torso, J.pelvis, J.chest);
    P.head.position.copy(J.head);
    this._limb(P.uArmL, J.shL, J.elL); this._limb(P.lArmL, J.elL, J.hdL); P.handL.position.copy(J.hdL);
    this._limb(P.uArmR, J.shR, J.elR); this._limb(P.lArmR, J.elR, J.hdR); P.handR.position.copy(J.hdR);
    this._limb(P.thighL, J.hipL, J.knL); this._limb(P.shinL, J.knL, J.ftL);
    this._limb(P.thighR, J.hipR, J.knR); this._limb(P.shinR, J.knR, J.ftR);
  }

  _prone(board) {
    const y = 0.17, s = this.t * 7.5, paddling = board.input.paddle > 0 && board.info.wet;
    const J = {
      pelvis: new V3(-0.45, y, 0), chest: new V3(0.25, y + 0.06, 0), head: new V3(0.55, y + 0.2, 0),
      hipL: new V3(-0.45, y, 0.1), hipR: new V3(-0.45, y, -0.1),
      knL: new V3(-0.9, y + 0.02, 0.12), knR: new V3(-0.9, y + 0.02, -0.12),
      ftL: new V3(-1.3, y + 0.12, 0.12), ftR: new V3(-1.3, y + 0.12, -0.12),
      shL: new V3(0.25, y + 0.08, 0.2), shR: new V3(0.25, y + 0.08, -0.2),
    };
    const arm = (sh, ph, side) => {
      const a = paddling ? ph : 0.6;
      const hd = sh.clone().add(new V3(Math.cos(a) * 0.6, -Math.abs(Math.sin(a)) * 0.55 - 0.05, side * 0.18));
      const el = sh.clone().lerp(hd, 0.5).add(new V3(0, 0.12, side * 0.05));
      return [el, hd];
    };
    [J.elL, J.hdL] = arm(J.shL, s, 1); [J.elR, J.hdR] = arm(J.shR, s + Math.PI, -1);
    if (board.duckT > 0) { J.hdL.set(0.75, 0.05, 0.2); J.hdR.set(0.75, 0.05, -0.2); J.elL.set(0.5, 0.25, 0.25); J.elR.set(0.5, 0.25, -0.25); }
    return J;
  }

  _standing(board) {
    // Regular stance: left foot forward, chest toward +z (the right rail / the wave when going right)
    // smoothed body lean: muscles filter the balance controller's corrections
    const upRaw = board.riderUp.clone().applyQuaternion(board.q.clone().invert()); // in board local
    if (!this._up) this._up = upRaw.clone();
    this._up.lerp(upRaw, Math.min(1, (this._dt || 0.016) * 8)).normalize();
    const up = this._up.clone();
    this._lean = (this._lean || 0) + (board.lean - (this._lean || 0)) * Math.min(1, (this._dt || 0.016) * 6);
    const trim = board.trim || 0;
    const ftL = new V3(0.35, 0.08, 0.03), ftR = new V3(-0.62, 0.08, -0.02);
    const mid = ftL.clone().add(ftR).multiplyScalar(0.5);
    const crouch = 0.72 + 0.1 * Math.max(0, 1 - Math.abs(board.lean)) - 0.08 * Math.min(1, (board.info.speed || 0) / 15);
    const pelvis = mid.clone().addScaledVector(up, 0.92 * crouch).add(new V3(0.12 * trim, 0, 0.04));
    const face = new V3(0, 0, 1); // chest direction
    const spine = up.clone().multiplyScalar(0.55).addScaledVector(face, 0.18).addScaledVector(new V3(1, 0, 0), 0.08 * trim);
    const chest = pelvis.clone().add(spine);
    const head = chest.clone().addScaledVector(up, 0.24).addScaledVector(new V3(1, 0, 0), 0.08);
    const hipL = pelvis.clone().add(new V3(0.12, 0, 0)), hipR = pelvis.clone().add(new V3(-0.12, 0, 0));
    const knL = this._ik(hipL, ftL, 0.47, 0.46, face.clone().add(new V3(0.6, 0, 0)));
    const knR = this._ik(hipR, ftR, 0.47, 0.46, face.clone().add(new V3(0.3, 0, 0)));
    const shL = chest.clone().add(new V3(0.2, -0.02, 0)), shR = chest.clone().add(new V3(-0.2, -0.02, 0));
    const wob = Math.sin(this.t * 2.3) * 0.05, lean = this._lean;
    const hdL = shL.clone().add(new V3(0.55, -0.25 - 0.2 * lean + wob, 0.15 + 0.2 * lean));
    const hdR = shR.clone().add(new V3(-0.5, -0.3 + 0.2 * lean - wob, 0.1 - 0.15 * lean));
    if (board.input.tow) { hdL.copy(chest).add(new V3(0.45, -0.15, 0.25)); hdR.copy(hdL).add(new V3(0, 0, -0.08)); }
    const elL = shL.clone().lerp(hdL, 0.5).add(new V3(0, -0.08, 0.05)), elR = shR.clone().lerp(hdR, 0.5).add(new V3(0, -0.08, 0.05));
    return { pelvis, chest, head, hipL, hipR, knL, knR, ftL, ftR, shL, shR, elL, elR, hdL, hdR };
  }

  // astride the ski's seat behind the driver (ski frame: +x = bow), hands on the driver's PFD
  _astride() {
    const w = Math.sin(this.t * 1.3) * 0.02;
    return {
      pelvis: new V3(0, 0.22, 0), chest: new V3(0.12, 0.74, 0), head: new V3(0.16, 1.0 + w, 0),
      hipL: new V3(0, 0.2, 0.13), hipR: new V3(0, 0.2, -0.13),
      knL: new V3(0.38, 0.12, 0.3), knR: new V3(0.38, 0.12, -0.3),
      ftL: new V3(0.2, -0.12, 0.42), ftR: new V3(0.2, -0.12, -0.42),
      shL: new V3(0.12, 0.68, 0.2), shR: new V3(0.12, 0.68, -0.2),
      elL: new V3(0.36, 0.5, 0.26), elR: new V3(0.36, 0.5, -0.26), hdL: new V3(0.55, 0.62, 0.17), hdR: new V3(0.55, 0.62, -0.17),
    };
  }

  _sitting() {
    const w = Math.sin(this.t * 0.9) * 0.03;
    return {
      pelvis: new V3(-0.2, 0.16, 0), chest: new V3(-0.15, 0.72, 0), head: new V3(-0.1, 0.98 + w, 0),
      hipL: new V3(-0.2, 0.14, 0.12), hipR: new V3(-0.2, 0.14, -0.12),
      knL: new V3(0.15, 0.02, 0.32), knR: new V3(0.15, 0.02, -0.32),
      ftL: new V3(0.05, -0.42, 0.38), ftR: new V3(0.1, -0.42, -0.38),
      shL: new V3(-0.15, 0.66, 0.2), shR: new V3(-0.15, 0.66, -0.2),
      elL: new V3(0.0, 0.42, 0.28), elR: new V3(0.0, 0.42, -0.28), hdL: new V3(0.18, 0.2, 0.24), hdR: new V3(0.18, 0.2, -0.24),
    };
  }

  _starfish() {
    const w = Math.sin(this.t * 6) * 0.2;
    return {
      pelvis: new V3(0, 0.9, 0), chest: new V3(0, 1.45, 0), head: new V3(0, 1.72, 0),
      hipL: new V3(0.1, 0.9, 0), hipR: new V3(-0.1, 0.9, 0), knL: new V3(0.3, 0.5, 0.1), knR: new V3(-0.3, 0.5, -0.1),
      ftL: new V3(0.45, 0.1, w), ftR: new V3(-0.45, 0.1, -w),
      shL: new V3(0.2, 1.4, 0), shR: new V3(-0.2, 1.4, 0), elL: new V3(0.5, 1.6, w), elR: new V3(-0.5, 1.6, -w),
      hdL: new V3(0.75, 1.85, 0), hdR: new V3(-0.75, 1.85, 0),
    };
  }
}
