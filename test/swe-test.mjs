import { DOMAIN, cellX, cellZ } from '../src/sim/config.js';
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
const depth = buildDepthGrid();
let mn=1e9,mx=-1e9; for (const d of depth){mn=Math.min(mn,d);mx=Math.max(mx,d);} console.log('depth range',mn.toFixed(1),mx.toFixed(1));
const swell = new Swell();
console.log('comps', swell.comps.map(c=>`${c.T.toFixed(1)}s a=${c.a.toFixed(2)} th=${(c.th*180/Math.PI).toFixed(1)}`).join(' | '));
const sim = new SWE(depth, swell);
const dt = 1/60, {NX,NZ}=DOMAIN;
let t0=performance.now(), steps=0;
const T = +(process.argv[2]||150);
for (let n=0; n< T/dt; n++) {
  sim.step(dt); steps++;
  if (n % 300 === 0) {
    // breaking centroid & max eta location, nan check
    let bx=0,bz=0,bn=0, me=-1e9, mi=0, nan=false;
    for (let k=0;k<NX*NZ;k++){ const e=sim.eta[k]; if(!Number.isFinite(e)) nan=true; if(e>me){me=e;mi=k;} if(sim.brk[k]>0.5){bx+=cellX(k%NX);bz+=cellZ((k/NX)|0);bn++;} }
    let fs=0; for (const f of sim.foam) fs+=f;
    // buoy at offshore
    const b = sim.sample(0, 250);
    console.log(`t=${sim.t.toFixed(0)} maxEta=${me.toFixed(2)} @(${cellX(mi%NX).toFixed(0)},${cellZ((mi/NX)|0).toFixed(0)}) brkCells=${bn} ${bn?`centroid(${(bx/bn).toFixed(0)},${(bz/bn).toFixed(0)})`:''} foam=${fs.toFixed(0)} buoy=${b.eta.toFixed(2)} ${nan?'NaN!!':''}`);
  }
}
const ms=(performance.now()-t0)/steps; console.log('ms/step', ms.toFixed(2));
