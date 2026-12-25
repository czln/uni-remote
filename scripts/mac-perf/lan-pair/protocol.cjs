'use strict';
// Only names from these tables may be used for child arguments and artifacts.
const {privateIP,allowed}=require('../../../src/main/discovery.cjs');
const {resolveFormat}=require('../../../src/main/native-video.cjs');
const {sanitizeMetrics}=require('../../../src/main/metrics.cjs');

const profiles=new Map([
  ['1600p60',[2560,1600,60]], ['1600p120',[2560,1600,120]],
  ['1440p60',[2560,1440,60]], ['4k60',[3840,2160,60]],
  ['1440p120',[2560,1440,120]], ['1980p120',[3520,1980,120]], ['4k120',[3840,2160,120]]
]);
const idOK=id=>typeof id==='string' && /^[0-9a-f]{64}$/.test(id);
const check=ok=>{if (!ok) throw Error('Invalid experiment data');};
function options(argv,env,local=allowed) {
  const [tag,encoder,renderer,profile,span]=argv;
  check(argv.length===5 && argv.every(v=>typeof v==='string') && /^[a-z0-9]{1,22}$/.test(tag) &&
    ['uni','sunshine'].includes(encoder) && ['uni','moonlight'].includes(renderer) &&
    profiles.has(profile) && /^([1-3]\d|40)$/.test(span) && +span>=12);
  const {UR_DESTINATION:destination,UR_TEST_DIR:dir}=env;
  check(typeof destination==='string' && /^[a-zA-Z0-9_]+@[0-9.]+$/.test(destination) &&
    typeof dir==='string' && /^\/private\/tmp\/uni-remote-perf\.[A-Za-z0-9]+$/.test(dir));
  const host=destination.split('@')[1];
  check(privateIP(host) && local(host));
  const [width,height,fps]=profiles.get(profile);
  const retina=height===1600, window=retina || fps===60;
  const requested={width,height:width===2560?1600:height,fps};
  const sourceWidth=retina?2560:3840,sourceHeight=retina?1600:2160,sourceHz=retina || !window?120:60;
  const format=resolveFormat(requested,{bounds:{width:sourceWidth,height:sourceHeight},
    scaleFactor:1,displayFrequency:sourceHz});
  check(format.width===width && format.height===height && format.fps===fps);
  return {tag,encoder,renderer,profile,seconds:+span,destination,dir,host,window,requested,format,
    sourceWidth,sourceHeight,sourceHz};
}

function sshArgs(o,id) {
  check(idOK(id));
  const flags=['UR_CONSTANT_TARGET=1'];
  if (o.window) {
    flags.push('UR_REQUIRE_PRIMARY=1','UR_WINDOW_CA_ANIMATION=1');
    if (o.sourceHz===120) flags.push('UR_WINDOW_120=1');
    if (o.encoder==='sunshine') flags.push('UR_REFERENCE_ENCODER=1');
  } else {
    flags.push('UR_MOTION=1');
    if (o.encoder==='sunshine') flags.push('UR_SYNTHETIC_REF=1');
  }
  // Use the same non-interactive, already pinned SSH route as lan-fixture.
  // stdin stays open as a lease on exactly one disposable test host.
  return ['-T','-o','StrictHostKeyChecking=yes','-o','BatchMode=yes','-o','ForwardAgent=no',
    '-o','ClearAllForwardings=yes','-o','UpdateHostKeys=no','-o','ConnectTimeout=5',
    '-o','PermitLocalCommand=no','-o','ControlMaster=no','-o','ControlPath=none',
    '-o','ProxyCommand=none','-o','Hostname='+o.host,o.destination,
    'cd '+o.dir+' && NODE_PATH="$HOME/Applications/Uni Remote.app/Contents/Resources/app/node_modules" '+
      flags.join(' ')+' /opt/homebrew/bin/node scripts/mac-perf/'+
      (o.window?'window-host.cjs ':'fixture-host.cjs ')+id];
}

function peerInfo(o,text) {
  const peer=JSON.parse(text);
  check(idOK(peer?.id) && Number.isInteger(peer.port) && peer.port>=1024 && peer.port<=65535 &&
    Object.keys(peer).length===(o.window?3:2));
  let hz=o.sourceHz;
  if (o.window) {
    const s=peer.source;
    check(s?.primary===true && s.continuous===true && s.width===o.sourceWidth && s.height===o.sourceHeight &&
      Number.isFinite(s.hz) && Math.abs(s.hz-hz)<1 && Number.isInteger(s.pointWidth) && s.pointWidth>0 &&
      Number.isInteger(s.pointHeight) && s.pointHeight>0 && [1,2].includes(s.scaleFactor) &&
      s.pointWidth*s.scaleFactor===s.width && s.pointHeight*s.scaleFactor===s.height);
    hz=s.hz;
  }
  return {port:peer.port,id:peer.id,hz};
}

// Bounded, LF-delimited ASCII only. Avoid turning an invalid byte into a valid
// token via Buffer.toString('ascii'). A truncated final record is never valid.
function lines(onLine,limit) {
  let pending='',left=limit;
  return {
    feed(chunk) {
      left-=chunk.length;
      check(left>=0);
      const parts=(pending+chunk.toString('latin1')).split('\n');
      pending=parts.pop();
      check(pending.length<=4103);
      for (const line of parts) {
        check(line.length>0 && line.length<=4103 && !/[^ -~]/.test(line));
        onLine(line);
      }
    },
    finish() { check(!pending); }
  };
}

const counts=['frames','dropped','ageSamples','presentIntervalSamples','rttSamples','inputSamples',
  'inputMatched10s','inputSuperseded10s','inputExpired10s','inputPending'];
const required=['intervalMs','width','height','drawableWidth','drawableHeight','receiveFps','fps',
  'presentFps','mbps',...counts];
const optional=['presentIntervalMs','presentIntervalP95Ms','presentIntervalMaxMs','rtt','clockBoundMs',
  'rttP50Ms','rttP95Ms','rttMaxMs','inputFrameMs','inputFrameP95Ms','lastFrameAgoMs','frameAgeMs',
  'frameAgeP95Ms','visibleAgeP95Ms','visibleAgeOver50Pct','visibleAgeOver100Pct','visibleAgeDurationMs',
  'presentWaitMs','renderMs','transitMs','transitP95Ms','assemblyMs','decodeMs','processingMs',
  'ackWaitP95Ms','videoRttMaxMs'];
const fields=new Set([...required,...optional,'codec','transport','powerEfficientDecoder']);
function sample(o,json) {
  // The native emitter uses unescaped, unique field names in a flat object.
  // JSON.parse alone would silently collapse duplicate member names.
  const s=JSON.parse(json);
  check(s && Object.keys(s).length===fields.size && Object.keys(s).every(k=>fields.has(k)) &&
    !json.includes('\\') && json.split(':').length===fields.size+1 && sanitizeMetrics(s));
  check(s.codec==='H265' && s.transport==='metal' && s.powerEfficientDecoder===true &&
    s.width===o.format.width && s.height===o.format.height &&
    s.drawableWidth===2560 && s.drawableHeight===(o.format.height===1600?1600:1440));
  check(required.every(k=>Number.isFinite(s[k])) && counts.every(k=>Number.isSafeInteger(s[k])) &&
    s.intervalMs>=1 && s.intervalMs<=60000 && s.receiveFps<=1000 && s.fps<=1000 && s.presentFps<=1000 &&
    s.mbps<=10000 && s.ageSamples<=2048 && s.presentIntervalSamples<=2048 &&
    s.inputSamples<=s.inputMatched10s && s.frames>=1 && s.frames<=1000000 && s.dropped<=1000000 &&
    optional.every(k=>s[k]===null || s[k]<=60000));
  return s;
}

function protocol(o,events) {
  let ready=false,done=false,n=0,marks=0;
  const seen=new Set();
  let stage='viewer-ready';
  const input=lines(line=>{
    stage=done?'viewer-after-done':!ready?'viewer-ready':'viewer-protocol';
    check(!done);
    if (!ready) {
      check(line==='READY');
      ready=true;
      events.ready();
    } else if (/^MARK [1-9][0-9]{0,9}$/.test(line)) {
      stage='viewer-probe';
      const marker=Number(line.slice(5));
      check(marker<=0xffffffff && !seen.has(marker) && ++marks<=o.seconds*6+4);
      seen.add(marker);
      events.mark(marker);
    } else if (line.startsWith('SAMPLE ')) {
      stage='viewer-sample';
      check(++n<=o.seconds);
      events.sample(sample(o,line.slice(7)));
    } else {
      stage='viewer-done';
      check(line==='DONE' && n===o.seconds && marks>0);
      done=true;
    }
  },(4096+256)*o.seconds+128);
  return {
    feed:input.feed,stage:()=>stage,
    complete() { return n===o.seconds; },
    close(status,signal) {
      input.finish();
      check(done && status===0 && !signal);
      return marks;
    }
  };
}
module.exports={check,options,sshArgs,peerInfo,lines,sample,protocol};
