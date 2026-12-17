import { buildDepthGrid } from '../src/sim/bathymetry.js';
import { Swell } from '../src/sim/swell.js';
import { SWE } from '../src/sim/swe.js';
import { Board } from '../src/sim/board.js';
// flat water: zero swell
const sim = new SWE(buildDepthGrid(), new Swell({setAmp:0.0001}));
const b = new Board(sim); b.respawn(0, 100, Math.PI); b.setState('standing');
b.vel.set(0,0,-10);
const lean=+(process.argv[2]||0);
for (let n=0;n<60*6;n++){ sim.step(1/60); b.input.steer = n>60? lean:0; for(let k=0;k<8;k++) b.step(1/480,1/60);
 if(n%30===0){const f=b.forward(); console.log(`t=${(n/60).toFixed(1)} ${b.state} spd=${b.speed().toFixed(2)} y=${b.pos.y.toFixed(3)} hdg=${(Math.atan2(f.x,f.z)*57.3).toFixed(0)} pitch=${(Math.asin(f.y)*57.3).toFixed(1)} roll=${b.info.roll?.toFixed(2)} bal=${b.balance.roll.toFixed(2)} ${b.message}`); b.message='';}}
