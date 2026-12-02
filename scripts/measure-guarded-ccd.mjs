// Reproduce the Betonudvar whoop stalls: seeded flips and dives inside every
// concrete frame, with the baked collisions and 60 Hz region updates of the
// browser. Reports single 240 Hz steps and 4-step (one 60 Hz frame) totals.
//   node scripts/measure-guarded-ccd.mjs rift-65 [trials]
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import RAPIER from '@dimforge/rapier3d-compat';
import {DronePhysics} from '../shared/physics/drone.js';
import {PrebakedCollisions} from '../web/game/prebaked-collisions.js';
import {decodeCollisionData} from '../shared/world/collision-data.js';
import {COLLISION_ASSETS} from '../shared/world/collision-assets.js';
import {CONSTRUCTION_BUILDINGS,constructionHeight} from '../shared/world/construction-layout.js';
await RAPIER.init();
const map=JSON.parse(await readFile(new URL('../data/maps/betonudvar.json',import.meta.url)));
const raw=gunzipSync(await readFile(new URL('../web'+COLLISION_ASSETS.betonudvar.url,import.meta.url)));
const records=decodeCollisionData(raw.buffer.slice(raw.byteOffset,raw.byteOffset+raw.byteLength),'betonudvar');
const config=JSON.parse(await readFile(new URL(`../data/drones/${process.argv[2]??'rift-65'}.json`,import.meta.url)));
const world=new RAPIER.World({x:0,y:-9.81,z:0}),collisions=new PrebakedCollisions(RAPIER,world,map,records);
const drone=new DronePhysics(RAPIER,world,config,map.spawn,{updateSceneQueries:false});
let seed=7;const rnd=()=>(seed=(seed*16807)%2147483647)/2147483647;
const steps=[],frames=[],warmup=3;
for(let trial=0;trial<Number(process.argv[3]??60);trial++){
  const b=CONSTRUCTION_BUILDINGS[trial%CONSTRUCTION_BUILDINGS.length],g=constructionHeight(b.x,b.z);
  const x=b.x+(rnd()-.5)*b.width*.7,z=b.z+(rnd()-.5)*b.depth*.7,y=g+1.5+rnd()*(b.levels*b.storey);
  drone.reset([x,y,z]);drone.armed=true;
  drone.body.setLinvel({x:(rnd()-.5)*30,y:-rnd()*25,z:(rnd()-.5)*30},true);
  const input={roll:rnd()>.5?1:-1,pitch:rnd()-.5,yaw:0,throttle:.2+rnd()*.5};
  for(let f=0;f<180;f++){
    const p=drone.pose;collisions.update(p.p,p.v);let frame=0;
    for(let s=0;s<4;s++){const t=performance.now();drone.step(input);const ms=performance.now()-t;frame+=ms;if(trial>=warmup)steps.push(ms);}
    if(trial>=warmup)frames.push(frame);
  }
}
const sorted=a=>a.toSorted((x,y)=>x-y),q=(a,p)=>+a[Math.floor(a.length*p)].toFixed(3);
const s=sorted(steps),f=sorted(frames);
console.log(JSON.stringify({drone:config.id,stepMeanMs:+(s.reduce((a,v)=>a+v,0)/s.length).toFixed(3),stepP999Ms:q(s,.999),stepsOver10Ms:s.filter(v=>v>10).length,
  frameP999Ms:q(f,.999),frameMaxMs:+f.at(-1).toFixed(2),framesOver16Ms:f.filter(v=>v>16).length,frames:f.length}));
drone.dispose();collisions.dispose();world.free();
