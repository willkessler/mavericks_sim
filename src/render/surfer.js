// Board mesh, the rider drawn from the body model's jointed skeleton, and the leash.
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
    // rider: one mesh per segment of the jointed skeleton (sim/skeleton.js), placed from the
    // joint positions the body model solves each frame
    this.rider = new THREE.Group();
    const suit = new THREE.MeshStandardMaterial({ color: 0x15171a, roughness: 0.6 });
    const skin = new THREE.MeshStandardMaterial({ color: 0xc89878, roughness: 0.7 });
    const vest = new THREE.MeshStandardMaterial({ color: 0xff5a1f, roughness: 0.6 }); // inflatable vest, Mavericks staple
    const bootie = new THREE.MeshStandardMaterial({ color: 0x0b0c0e, roughness: 0.8 });
    const cap = (r, m) => { const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(r, 1, 4, 10), m); this.rider.add(mesh); return mesh; };
    this.parts = {
      torso: cap(0.14, vest), pelvis: cap(0.11, suit), neck: cap(0.05, suit), head: new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), suit),
      uArmL: cap(0.05, suit), lArmL: cap(0.045, suit), uArmR: cap(0.05, suit), lArmR: cap(0.045, suit),
      thighL: cap(0.075, suit), shinL: cap(0.06, suit), thighR: cap(0.075, suit), shinR: cap(0.06, suit),
      footL: cap(0.045, bootie), footR: cap(0.045, bootie),
      handL: new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), skin), handR: new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), skin),
    };
    this.rider.add(this.parts.head, this.parts.handL, this.parts.handR);
    this.root = new THREE.Group();
    this.root.add(this.boardGroup);
    this.boardGroup.add(this.rider); // rider posed in board-local space
    this.where = 'board';
    this.t = 0;
    // the leash: tail plug to his back ankle, a thin tube rebuilt each frame
    this.leashMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.5 });
    this.leash = new THREE.Mesh(new THREE.BufferGeometry(), this.leashMat);
    this.leash.frustumCulled = false;
    for (const m of Object.values(this.parts)) m.castShadow = false;
  }

  addTo(scene) { scene.add(this.root, this.leash); }

  // which frame the rider is posed in: the board's, the ski's (doubled up behind the driver),
  // or the world's (in the water after a fall)
  _parent(where, ski) {
    if (where === this.where) return;
    this.rider.parent && this.rider.parent.remove(this.rider);
    if (where === 'seat') { ski.add(this.rider); this.rider.position.set(-0.98, 0.5, 0); this.rider.quaternion.identity(); }
    else if (where === 'water') this.root.add(this.rider);
    else { this.boardGroup.add(this.rider); this.rider.position.set(0, 0, 0); this.rider.quaternion.identity(); }
    this.where = where;
  }
  setOnSki(mode, skiGroup) { this._ski = skiGroup; if (mode === 'seat') this._parent('seat', skiGroup); else if (this.where === 'seat') this._parent('board'); }

  _limb(mesh, a, b) {
    const d = new V3().subVectors(b, a), len = d.length();
    mesh.position.copy(a).addScaledVector(d, 0.5);
    if (len > 1e-6) mesh.quaternion.setFromUnitVectors(new V3(0, 1, 0), d.multiplyScalar(1 / len));
    const r = mesh.geometry.parameters.radius;
    mesh.scale.set(1, Math.max(0.01, len), 1); // the rounded ends overlap the joints, like flesh over a joint
  }

  // dy: vertical shift from the physics' water to the water as drawn (see main.js)
  update(board, dt, dy = 0) {
    this.t += dt;
    this.root.position.y = dy; this.leash.position.y = dy;
    const P = this.parts, body = board.body;
    // place board: physics pos is the board+rider COM; board origin = pos - R*com
    const com = board.comLocal || new V3(0, 0.1, 0);
    this.boardGroup.quaternion.copy(board.q);
    this.boardGroup.position.copy(board.pos).sub(com.clone().applyQuaternion(board.q));
    const W = board.state === 'wiped' && board.wipe;
    if (W) { this._parent('water'); this.rider.position.copy(W.rider); this.rider.quaternion.copy(W.rq); }
    else if (board.attach !== 'seat') this._parent('board');

    const J = body.joints();
    // trunk: hips across, then pelvis to the base of the neck; neck up into the head
    this._limb(P.pelvis, J.hipL.clone().lerp(J.hipR, 0.15), J.hipR.clone().lerp(J.hipL, 0.15));
    this._limb(P.torso, J.pelvis.clone().lerp(J.spine, 0.6), J.chest.clone().lerp(J.spine, 0.2));
    this._limb(P.neck, J.chest, J.head.clone().lerp(J.chest, 0.35));
    P.head.position.copy(J.head);
    this._limb(P.uArmL, J.shL, J.elL); this._limb(P.lArmL, J.elL, J.hdL); P.handL.position.copy(J.hdL);
    this._limb(P.uArmR, J.shR, J.elR); this._limb(P.lArmR, J.elR, J.hdR); P.handR.position.copy(J.hdR);
    this._limb(P.thighL, J.hipL, J.kneeL); this._limb(P.shinL, J.kneeL, J.ankleL); this._limb(P.footL, J.heelL, J.toeL);
    this._limb(P.thighR, J.hipR, J.kneeR); this._limb(P.shinR, J.kneeR, J.ankleR); this._limb(P.footR, J.heelR, J.toeR);
    this._drawLeash(board);
  }

  // tail plug to back ankle: straight when it's pulling, hanging slack otherwise; on the board
  // the slack lies looped on the deck beside his back foot
  _drawLeash(board) {
    if (board.attach === 'seat') { this.leash.visible = false; return; }
    this.leash.visible = true;
    const { ankle, plug } = board.leashEnds();
    const W = board.state === 'wiped' && board.wipe, L0 = W ? BOARD.leash * W.reel : BOARD.leash;
    const d = ankle.distanceTo(plug), slack = Math.max(0, L0 - d);
    const mid = plug.clone().lerp(ankle, 0.5);
    let ctrl;
    if (W) ctrl = mid.add(new V3(0, -0.55 * slack, 0)); // in the water it hangs (or trails) in a belly
    else {
      const right = new V3(0, 0, 1).applyQuaternion(board.q), up = new V3(0, 1, 0).applyQuaternion(board.q);
      ctrl = mid.addScaledVector(right, -0.45 * Math.min(1.2, slack)).addScaledVector(up, -0.02); // looped on the deck, heel side
    }
    const pts = []; for (let i = 0; i <= 16; i++) { const t = i / 16, a = (1 - t) * (1 - t), b = 2 * t * (1 - t), c = t * t; pts.push(new V3(plug.x * a + ctrl.x * b + ankle.x * c, plug.y * a + ctrl.y * b + ankle.y * c, plug.z * a + ctrl.z * b + ankle.z * c)); }
    this.leash.geometry.dispose();
    this.leash.geometry = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 20, 0.006, 5, false);
  }
}
