'use strict';
// Transient, pinned loopback peers. A fixed synthetic motion source, real
// hardware encode + decode and Metal on the same Mac. No display capture.
const fs=require('node:fs');
const path=require('node:path');
const {generator}=require('./fixture-host.cjs');
const {launch}=require('./session.cjs');
const scenario=process.env.UR_REPLAY_SCENARIO;
const encoder=process.env.UR_REPLAY_ENCODER;
const run=process.env.UR_REPLAY_RUN;
const geometry=process.env.UR_REPLAY_GEOMETRY;
const seconds=Number(process.env.UR_SECONDS??18);
if(!['normal','controlled'].includes(scenario) || !['uni','sunshine'].includes(encoder) ||
    !['tall','wide'].includes(geometry) || !/^[1-9][0-9]?$/.test(run??'') ||
    !Number.isInteger(seconds) || seconds<14 || seconds>40 ||
    process.env.UR_DROP_FIRST || process.env.UR_SINGLE_FRAME) throw Error('Invalid replay mode');
const variable=process.env.UR_REPLAY_ADAPTIVE==='1';
if (variable && encoder!=='uni') throw Error('The reference requires fixed rate control');
if (variable) delete process.env.UR_CONSTANT_TARGET;
else process.env.UR_CONSTANT_TARGET='1';
process.env.UR_MOTION='1';
process.env.UR_RETINA=geometry==='tall'?'1':'0';
const host='127.0.0.1';
const profiles=geometry==='tall'?[['1600p60',2560,60,1600],['1600p120',2560,120,1600]]:
  [['1440p60',2560,60],['4k60',3840,60]];
if (process.env.UR_REVERSE==='1') profiles.reverse();
const name=['replay'+run,scenario,geometry,variable?'adaptive':encoder].join('-');
const folder=path.resolve(__dirname,'../../work/bench',name);
if (fs.existsSync(folder)) throw Error('Refuse to overwrite replay results');
console.log('Loopback test',name,seconds);
launch({host,folder,profiles,seconds,connect:id=>generator(id,host,host,0,{scenario,encoder})});
