import { DOMAIN } from '../src/sim/config.js';
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { writePNG } from './png.mjs';
const {NX,NZ}=DOMAIN; const depth = buildDepthGrid(); const sim = new SWE(depth, new Swell(JSON.parse(process.env.SWELL||'{}')));
const maxE = new Float32Array(NX*NZ), brkF = new Float32Array(NX*NZ);
const T=+(process.argv[2]||90), snapAt=+(process.argv[3]||40);
let snap=null;
for (let n=0;n<T*60;n++){ sim.step(1/60); for(let k=0;k<NX*NZ;k++){ if(sim.eta[k]>maxE[k])maxE[k]=sim.eta[k]; if(sim.brk[k]>0.5) brkF[k]++; } if (n===snapAt*60) snap={eta:sim.eta.slice(),foam:sim.foam.slice(),brk:sim.brk.slice()}; }
// image 1: max eta (color) w/ depth contours, breaking freq overlay. z offshore at top.
const img = (fn, name) => { const rgb=new Uint8Array(NX*NZ*3); for(let y=0;y<NZ;y++)for(let x=0;x<NX;x++){const j=NZ-1-y,k=x+j*NX;const c=fn(k,x,j);rgb.set(c,(x+y*NX)*3);} writePNG(name,NX,NZ,rgb); };
const contour = k => { const d=depth[k]; return Math.abs(d/2 - Math.round(d/2))<0.06; };
img((k)=>{ const e=Math.min(1,maxE[k]/8); const b=Math.min(1,brkF[k]/200); if(contour(k)) return [255,255,255]; return [Math.round(255*e), Math.round(180*b), Math.round(255*(1-e)*0.7)]; }, 'test/maxeta.png');
img((k)=>{ const e=snap.eta[k]; const f=Math.min(1,snap.foam[k]); const v=Math.max(0,Math.min(1,(e+4)/10)); if(contour(k)) return [90,90,90]; const base=[20+v*60, 60+v*120, 110+v*120]; return base.map(c=>Math.round(c*(1-f)+255*f)); }, 'test/snap.png');
console.log('done');
