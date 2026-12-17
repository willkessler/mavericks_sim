// Contact sheet of snapshots: eta shading + foam + breaking (red), depth contours
import { DOMAIN } from '../src/sim/config.js';
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { writePNG } from './png.mjs';
const {NX,NZ}=DOMAIN; const depth = buildDepthGrid(); const sim = new SWE(depth, new Swell(JSON.parse(process.env.SWELL||'{}')), JSON.parse(process.env.SWE||'{}'));
const t0=+(process.argv[2]||20), every=+(process.argv[3]||2), cols=6, rows=2, out=process.argv[4]||'test/strip.png';
const W=NX*cols, H=NZ*rows, rgb=new Uint8Array(W*H*3); let shot=0;
for (let n=0; shot<cols*rows; n++){ sim.step(1/60);
  if (sim.t>=t0+shot*every){ const ox=(shot%cols)*NX, oy=((shot/cols)|0)*NZ;
    for(let y=0;y<NZ;y++)for(let x=0;x<NX;x++){const j=NZ-1-y,k=x+j*NX; const e=sim.eta[k], f=Math.min(1,sim.foam[k]), b=sim.brk[k];
      const v=Math.max(0,Math.min(1,(e+4)/10)); let c=[20+v*90,50+v*140,100+v*150].map(q=>q*(1-f)+255*f);
      if (b>0.3) c=[255,60*(1-b),40]; const d=depth[k]; if(Math.abs(d/2-Math.round(d/2))<0.05) c=c.map(q=>q*0.5);
      if (x===0||y===0) c=[0,0,0];
      rgb.set(c.map(Math.round), ((ox+x)+(oy+y)*W)*3);}
    shot++; }
}
writePNG(out,W,H,rgb); console.log('ok');
