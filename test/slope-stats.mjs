import { DOMAIN } from '../src/sim/config.js';
import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
const opts = JSON.parse(process.argv[2]||'{}');
const sim = new SWE(buildDepthGrid(), new Swell(), opts); const {NX,NZ}=DOMAIN;
const bins=[0.2,0.4,0.6,0.8,1.0,1.5]; const cnt=new Array(bins.length+1).fill(0); let maxE=0;
for (let n=0;n<60*60;n++){ sim.step(1/60); if(n%30) continue;
  for (let k=0;k<NX*NZ;k++){ const s=sim.steep[k]; if(s<0.2) continue; let b=bins.findIndex(v=>s<v); if(b<0)b=bins.length; cnt[b]++; } maxE=Math.max(maxE,sim.stats.maxEta); }
console.log(JSON.stringify(opts), 'steep hist', bins.map((b,i)=>`<${b}:${cnt[i]}`).join(' '), `>1.5:${cnt[bins.length]}`, 'maxEta', maxE.toFixed(2));
