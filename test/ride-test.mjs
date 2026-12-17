import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board } from '../src/sim/board.js';
const sim = new SWE(buildDepthGrid(), new Swell({seed:+(process.argv[3]||3)}));
const b = new Board(sim); const simDt=1/60, sub=8;
const TGT=+(process.argv[4]||45); // deg off straight-down, toward the right
const start = +(process.argv[2]||0);
for (let n=0;n<start*60;n++) sim.step(simDt);
b.respawn(-60, 110, Math.PI);
let towT=0, phase='wait', log=[], best=0, rideT=0;
const s={};
for (let n=0;n<60*40;n++){
  sim.step(simDt); const inp=b.input;
  const hdg=Math.atan2(b.forward().x,b.forward().z)*57.3;
  sim.sample(b.pos.x, b.pos.z+20, s);
  if (phase==='wait' && s.eta>1.0) { phase='tow'; towT=0; }
  inp.tow = phase==='tow';
  if (phase==='tow') { towT+=simDt; const here=sim.sample(b.pos.x,b.pos.z); if ((here.eta>2.0 && Math.hypot(here.gx,here.gz)>0.08 && towT>1.5) || towT>8) { phase='ride'; } }
  if (phase==='ride' && b.state!=='wiped') { const g=sim.sample(b.pos.x,b.pos.z); let dx=-g.gx, dz=-g.gz; const L=Math.hypot(dx,dz)||1; dx/=L; dz/=L;
  // along-line to the surfer's right (+x side): rotate downhill by angle toward +x
  const A=TGT*Math.PI/180; let ax=-dz, az=dx; if (ax<0){ax=-ax;az=-az;}
  const hx=dx*Math.cos(A)+ax*Math.sin(A), hz=dz*Math.cos(A)+az*Math.sin(A); const tgt=Math.atan2(hx,hz)*57.3;
  let e=((tgt-hdg+540)%360)-180; inp.steer=Math.max(-1,Math.min(1,-e*0.03)); rideT+=simDt; }
  if (b.state==='wiped') phase='done';
  for (let k=0;k<sub;k++) b.step(simDt/sub, simDt);
  if (b.state==='standing') best=Math.max(best,b.speed());
  if (n%20===0 || b.message) { log.push(`t=${sim.t.toFixed(1)} ${phase} ${b.state.padEnd(8)} pos=(${b.pos.x.toFixed(0)},${b.pos.y.toFixed(1)},${b.pos.z.toFixed(0)}) eta=${sim.sample(b.pos.x,b.pos.z).eta.toFixed(1)} spd=${b.speed().toFixed(1)} hdg=${hdg.toFixed(0)} upY=${b.up().y.toFixed(2)} roll=${(b.info.roll||0).toFixed(2)} brk=${(b.info.brk||0).toFixed(2)} steer=${inp.steer.toFixed(2)} ${b.message}`); b.message=''; }
  if (phase==='done' && b.stateT>0.5) break;
}
console.log(log.join('\n')); console.log('ride time', rideT.toFixed(1), 'max speed', best.toFixed(1));
