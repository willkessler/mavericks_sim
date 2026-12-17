import { DOMAIN, cellX, cellZ } from '../src/sim/config.js';
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board } from '../src/sim/board.js';
const sim = new SWE(buildDepthGrid(), new Swell());
const b = new Board(sim); const {NX,NZ}=DOMAIN;
const ANG=+(process.argv[2]||40), minSteep=+(process.argv[3]||0.25);
// advance until a pre-breaking steep face appears near the peak
let found=null;
for (let n=0;n<60*120 && !found;n++){ sim.step(1/60);
  for (let j=1;j<NZ-1;j++) for (let i=1;i<NX-1;i++){ const k=i+j*NX, x=cellX(i), z=cellZ(j);
    if (Math.abs(x+50)<40 && z>20 && z<110 && sim.steep[k]>minSteep && sim.brk[k]<0.05 && sim.eta[k]>1.5) { found={x,z,t:sim.t,s:sim.steep[k],e:sim.eta[k]}; break; } if(found)break; }
}
console.log('face found', found);
const g=sim.sample(found.x,found.z); let dx=-g.gx,dz=-g.gz; const L=Math.hypot(dx,dz); dx/=L;dz/=L;
let ax=-dz,az=dx; if(ax<0){ax=-ax;az=-az;}
const A=ANG*Math.PI/180, hx=dx*Math.cos(A)+ax*Math.sin(A), hz=dz*Math.cos(A)+az*Math.sin(A);
b.respawn(found.x, found.z, Math.atan2(hx,hz)); b.setState('standing');
b.vel.set(g.u+hx*6, 0, g.v+hz*6);
for (let n=0;n<60*12;n++){ sim.step(1/60);
  const s=sim.sample(b.pos.x,b.pos.z); let dx=-s.gx,dz=-s.gz; const L=Math.hypot(dx,dz)||1; dx/=L;dz/=L; let ax=-dz,az=dx; if(ax<0){ax=-ax;az=-az;}
  const hx=dx*Math.cos(A)+ax*Math.sin(A), hz=dz*Math.cos(A)+az*Math.sin(A); const tgt=Math.atan2(hx,hz)*57.3; const f=b.forward(); const hdg=Math.atan2(f.x,f.z)*57.3;
  const e=((tgt-hdg+540)%360)-180; if (b.state!=='wiped') b.input.steer=Math.max(-1,Math.min(1,-e*0.04));
  for(let k=0;k<8;k++) b.step(1/480,1/60);
  if(n%15===0||b.message){ console.log(`t=${(n/60).toFixed(2)} ${b.state.padEnd(8)} pos=(${b.pos.x.toFixed(0)},${b.pos.y.toFixed(1)},${b.pos.z.toFixed(0)}) eta=${s.eta.toFixed(1)} slope=${L.toFixed(2)} spd=${b.speed().toFixed(1)} hdg=${hdg.toFixed(0)} tgt=${tgt.toFixed(0)} brk=${s.brk.toFixed(2)} wet=${b.info.wet} bal=${b.balance.roll.toFixed(2)}/${b.balance.pitch.toFixed(2)} ${b.message}`); b.message='';}
  if (b.state==='wiped' && b.stateT>0.3) break;
}
