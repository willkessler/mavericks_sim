import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board } from '../src/sim/board.js';
const sim = new SWE(buildDepthGrid(), new Swell());
const b = new Board(sim);
const mode = process.argv[2]||'paddle';
const simDt=1/60, sub=8;
let lastState='', log=[];
b.respawn(-40, 55, Math.PI);
for (let n=0;n<60*70;n++){
  sim.step(simDt);
  const inp=b.input; const t=sim.t;
  // naive bot
  if (mode==='paddle') {
    const s=sim.sample(b.pos.x,b.pos.z+25); // wave behind?
    inp.paddle = b.state==='prone' && s.eta>1.0 ? 1 : 0;
    if (b.state==='prone' && b.speed()>3.2) inp.popup=true;
    inp.steer = b.state==='standing' && b.stateT>0.8 ? 0.35 : 0;
  } else if (mode==='tow') {
    inp.tow = t>2 && t<12 && b.state!=='wiped';
    inp.steer = b.state==='standing' && t>12 ? 0.3 : 0;
  } else if (mode==='idle') {}
  for (let k=0;k<sub;k++) b.step(simDt/sub, simDt);
  if (b.state!==lastState || n%60===0) {
    const f=b.forward();
    log.push(`t=${t.toFixed(1)} ${b.state.padEnd(8)} pos=(${b.pos.x.toFixed(0)},${b.pos.y.toFixed(1)},${b.pos.z.toFixed(0)}) spd=${b.speed().toFixed(1)} hdg=${(Math.atan2(f.x,f.z)*57.3).toFixed(0)} upY=${b.up().y.toFixed(2)} wet=${b.info.wet} brk=${(b.info.brk||0).toFixed(2)} ${b.message}`);
    lastState=b.state; b.message='';
  }
  if (!Number.isFinite(b.pos.x)) { log.push('NaN!'); break; }
}
console.log(log.join('\n'));
