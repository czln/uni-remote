'use strict';
// A short-lived fixture run for two Macs. Two fresh identities learn each
// other's public fingerprints over the user's existing, pinned SSH route.
// The window variant selects only its own process's synthetic window.
// No desktop access, real host approvals or event injection are involved.
const {spawn}=require('node:child_process');
const readline=require('node:readline');
const {once}=require('node:events');
const path=require('node:path');
const {privateIP}=require('../../src/main/discovery.cjs');
const {launch}=require('./session.cjs');
const destination=process.env.UR_DESTINATION;
const work=process.env.UR_TEST_DIR;
if (!/^[a-zA-Z0-9_]+@[\d.]+$/.test(destination) || !privateIP(destination.split('@')[1]) ||
    !/^\/private\/tmp\/uni-remote-perf\.[A-Za-z0-9]+$/.test(work)) throw Error('Specify an isolated test directory and pinned Mac LAN destination');
const host=destination.split('@')[1];
const motion=process.env.UR_MOTION==='1';
const ownWindow=process.env.UR_OWN_WINDOW==='1';
const near=process.env.UR_NEAR_4K==='1';
const observeLoop=process.env.UR_LOOP_OBSERVE==='1';
const retina=process.env.UR_RETINA==='1';
if (near && (retina || ownWindow)) throw Error('Near-4K compares only synthetic 16:9 sources');
if (retina && ownWindow) throw Error('Retina profiles use only the synthetic pixel generator');
const reference=ownWindow && process.env.UR_REFERENCE_ENCODER==='1';
const constant=reference || process.env.UR_CONSTANT_TARGET==='1';
const ordinary=process.env.UR_DEFAULT_SERVICE==='1';
const main=ownWindow && process.env.UR_REQUIRE_PRIMARY==='1';
const oversample=ownWindow && process.env.UR_WINDOW_OVERSAMPLE==='1';
const displayLink=ownWindow && process.env.UR_WINDOW_DISPLAY_LINK==='1';
const continuous=process.env.UR_WINDOW_CA_ANIMATION==='1';
if (Number(displayLink)+Number(oversample)+Number(continuous)>1) throw Error('Choose one window animation clock');
if (continuous && (!main || !ownWindow)) throw Error('Continuous animation requires the primary test window');
const high=ownWindow && process.env.UR_WINDOW_120==='1';
const interval=process.env.UR_WINDOW_INTERVAL||'auto';
if (!['auto','0','50','80','90','95','100'].includes(interval)) throw Error('Invalid fixture interval');
if (motion && ownWindow) throw Error('Choose one synthetic source');
async function connect(id) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid fixture identity');
  const remote=spawn('/usr/bin/ssh',['-T','-o','StrictHostKeyChecking=yes','-o','BatchMode=yes',
    '-o','ForwardAgent=no','-o','ClearAllForwardings=yes','-o','UpdateHostKeys=no','-o','ConnectTimeout=5',
    destination,'cd '+work+' && NODE_PATH="$HOME/Applications/Uni Remote.app/Contents/Resources/app/node_modules" '+
    (observeLoop?'UR_LOOP_OBSERVE=1 ':'')+
    (retina?'UR_RETINA=1 ':'')+(ordinary?'UR_DEFAULT_SERVICE=1 ':'')+(reference?'UR_REFERENCE_ENCODER=1 ':'')+
    (continuous?'UR_WINDOW_CA_ANIMATION=1 ':'')+(displayLink?'UR_WINDOW_DISPLAY_LINK=1 ':'')+(constant?'UR_CONSTANT_TARGET=1 ':'')+(main?'UR_REQUIRE_PRIMARY=1 ':'')+(oversample?'UR_WINDOW_OVERSAMPLE=1 ':'')+(high?'UR_WINDOW_120=1 ':'')+(ownWindow && interval!=='auto'?'UR_WINDOW_INTERVAL='+interval+' ':'')+(motion?'UR_MOTION=1 ':'')+'/opt/homebrew/bin/node scripts/mac-perf/'+
      (ownWindow?'window-host.cjs ':'fixture-host.cjs ')+id],
    {stdio:['pipe','pipe','inherit']});
  remote.stdin.on('error',()=>{});
  const rl=readline.createInterface({input:remote.stdout});
  const timeout=setTimeout(()=>remote.stdin.end(),12000);
  const [message]=await Promise.race([once(rl,'line'),once(remote,'exit').then(()=>{throw Error('Test SSH channel closed');})]);
  clearTimeout(timeout);
  const peer=JSON.parse(message);
  if (!/^[a-f0-9]{64}$/.test(peer.id) || !Number.isInteger(peer.port) || peer.port<1024 ||
      peer.port>65535) throw Error('Invalid fixture response');
  if (ownWindow) {
    const {width,height,hz}=peer.source||{};
    if ((continuous && peer.source?.continuous!==true) || ![width,height,hz].every(Number.isFinite) || (main && peer.source.primary!==true) ||
        (high ? (width!==2560 || height!==1600 || Math.abs(hz-120)>=1) : (width!==3840 || height!==2160 || Math.abs(hz-60)>=1))) {
      remote.stdin.end();throw Error('Test window does not provide the selected source mode');
    }
    console.log('Window cadence',continuous?'ca-animation':displayLink?'display-link':oversample?'double':'timer');
    console.log('Window encoder',reference?'sunshine':'uni',constant?'constant':'adaptive');
    console.log('Application-owned source',width,height,hz,peer.source.primary?'primary':'secondary');
  }
  return {...peer,stop(){remote.stdin.end();}};
}
const run=process.env.UR_RUN||'sample';
if (!/^[a-z0-9-]{1,24}$/.test(run)) throw Error('Invalid result label');
if (retina!==/^retina[1-9][0-9]*$/.test(run)) throw Error('Label desktop-size generator runs with a retina number');
if (near!==/^near[1-9][0-9]*$/.test(run)) throw Error('Near-4K profile requires its own run label');
const profiles=near?[['1440p120',2560,120,1440],['1980p120',3520,120,1980],['4k120',3840,120,2160]]:retina?[['1600p60',2560,60,1600],['1600p120',2560,120,1600],
  ['1964p60',3024,60,1964],['1964p120',3024,120,1964]]:high?[['1600p60',2560,60,1600],['1600p120',2560,120,1600]]:ownWindow?[['1440p60',2560,60],['4k60',3840,60]]:[['1440p60',2560,60],['1440p120',2560,120],['4k60',3840,60],['4k120',3840,120]];
if (process.env.UR_REVERSE==='1') profiles.reverse();
const observePath=process.env.UR_WINDOW_PATH_METRICS==='1';
if (observePath && (!ownWindow || !main)) throw Error('Independent RTT checks require the primary test window');
launch({host,connect,profiles,observePath,observeLoop,seconds:Number(process.env.UR_SECONDS||12),
  folder:path.resolve(__dirname,'../../work/bench',run+(ownWindow?'-window':motion?'-motion':'-text'))});
