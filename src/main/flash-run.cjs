'use strict';

const {createHash}=require('node:crypto');
const {createTrialTransport}=require('./flash-transport.cjs');
const {t}=require('../shared/i18n-main.mjs');

// Both ends explicitly enable a paired desktop experiment. The already
// authenticated media TLS socket carries only this finite protocol. No
// paths, input, pixels, results or ad-hoc commands are accepted over it.
const VERSION='UFT2', PERIOD=100, WAIT=12000, LIMIT=30*60*1000;
const VISIBLE_WAIT=60000, RETRIES=2;
const retryReasons=['hidden','changed','noPresent'];
const SCENE_WAIT=1000, SCENE_POLL=50;
// Leave time for late presentations before the snapshot. The warmup and
// sub-500ms protocol checks keep their original pulse cadence.
const pulseWindow=(ms,measuring)=>measuring && ms>=500 ? ms-200 : ms;
const pulseSlots=(ms,measuring)=>Math.ceil(pulseWindow(ms,measuring)/PERIOD);
const PIN=/^[0-9a-f]{64}$/;
const failure=code=>{
  const err=Error(t('main.flashRun.stopped',{code}));
  err.code='FLASH_TRIAL_STOPPED';
  err.reason=code;
  return err;
};
// Preserve only the transport's own enumerated codes. In particular, a
// socket error string can contain a LAN address or other private metadata.
function transportCode(error,fallback) {
  if (error?.code==='FLASH_TRANSPORT_UNAVAILABLE' && Number.isInteger(error.reason) &&
      ((error.reason>=1 && error.reason<=31) || (error.reason>=100 && error.reason<=129))) {
    return 1000+error.reason;
  }
  const match=typeof error?.message==='string' &&
    (/^实验视频通道不可用（([1-9]|[12][0-9]|3[01]|1[0-2][0-9])）。$/.exec(error.message) ||
     /^Experimental video channel unavailable \(([1-9]|[12][0-9]|3[01]|1[0-2][0-9])\)\.$/.exec(error.message));
  return match ? 1000+Number(match[1]) : fallback;
}
function check(ok) {if (!ok) throw failure(1);}
function integer(value,min,max) {return Number.isSafeInteger(value) && value>=min && value<=max;}
function checkedPlan(plan) {
  check(Array.isArray(plan) && integer(plan.length,1,256));
  let ms=0;
  const checked=Array.from(plan,entry=>{
    check(entry && Object.keys(entry).sort().join(',')==='durationMs,fps,mode,path,warmupMs');
    const {mode,path,fps,warmupMs,durationMs}=entry;
    check(integer(mode,0,3) && ['node','tls','quic'].includes(path) && [60,120].includes(fps) &&
      integer(warmupMs,0,30000) && integer(durationMs,100,60000));
    ms+=4*(warmupMs+durationMs);
    return {mode,path,fps,warmupMs,durationMs};
  });
  check(ms<=25*60*1000);
  return checked;
}
function sceneAPI(lib) {
  return {
    start:lib.func('bool ur_flash_scene_start(uint32_t,uint32_t,uint32_t)'),
    set:lib.func('bool ur_flash_scene_set(uint32_t)'),
    apply:lib.func('bool ur_flash_scene_event(uint32_t)'),
    stop:lib.func('void ur_flash_scene_stop(void)'),
    live:lib.func('bool ur_flash_scene_live(void)')
  };
}

// Only numeric aggregates may leave the coordinator. Never forward the
// underlying TLS exception, Koffi diagnostics or peer-supplied strings.
function numbers(object,depth=0) {
  check(object && Object.getPrototypeOf(object)===Object.prototype && depth<=2);
  const entries=Object.entries(object);
  check(entries.length<=96);
  for (const [key,value] of entries) {
    check(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key));
    if (Number.isFinite(value)) continue;
    check(depth===1 || (depth===0 && (key==='samples' || key==='counts')));
    numbers(value,depth+1);
  }
  return object;
}

function runTrials({server,control,lib,plan,sourceHz,displayId,authentication=false,
                    openVideo,onReady,onError,onPhase,onResult,onEnd,onRetry}) {
  const rounds=checkedPlan(plan);
  const hz=[60,120].find(rate=>Number.isFinite(sourceHz) && Math.abs(sourceHz-rate)<1);
  check(typeof server==='boolean' && authentication===false && control && !control.destroyed &&
    [openVideo,onReady,onError,onPhase,onResult,onEnd].every(f=>typeof f==='function'));
  if (server) check(integer(displayId,1,0xffffffff) && hz && rounds.every(x=>x.fps<=hz));
  const digest=createHash('sha256').update(JSON.stringify(rounds)).digest('hex');
  let wire,peer,scene,round,layout,epoch,cpu,deadline,watch,pulses,clock,limit,runTag;
  let stopped=false,ready=false,trial=0,phase=0,ordinal=0,events=0,missing=0;
  let attempt=0,visibleGeneration,pending;
  let state='hello',line='',receivedAt=0,messages=0;

  function closeRound() {
    const old=round;
    round=undefined;
    if (!old) return;
    old.retiring=true;
    try {old.video?.stop();} finally {old.stream?.close();}
  }
  function finish(reason) {
    if (stopped) return;
    stopped=true;
    pending=undefined;
    clearTimeout(limit);
    clearTimeout(deadline);
    clearTimeout(clock);
    clearInterval(watch);
    clearInterval(pulses);
    control.off('data',receive);
    for (const key of ['end','error','close']) control.off(key,disconnected);
    let failed=false;
    try {closeRound();} catch {failed=true;}
    try {scene?.stop();} catch {failed=true;}
    try {wire?.close();} catch {failed=true;}
    if (reason==='cancel') return;
    if (failed || reason) onError(failure(reason||15),runTag);
    else onEnd(undefined,runTag);
  }
  function disconnected() {finish(2);}
  function advance(next,timeout=WAIT,code=3) {
    if (stopped) return;
    state=next;
    clearTimeout(deadline);
    deadline=setTimeout(()=>finish(code),timeout);
  }
  function guarded(code,fn) {
    if (stopped) return;
    try {fn();} catch {finish(code);}
  }
  function send(...tokens) {
    check(!stopped && !control.destroyed && control.writable && control.writableLength<8192);
    control.write(VERSION+' '+tokens.join(' ')+'\n');
    // A synchronous stream failure can re-enter finish from write().
    check(!stopped);
  }
  function descriptor() {
    const {mode,path,fps}=rounds[trial-1];
    return {trial,phase,mode,path,fps};
  }

  // The first native orderFront may precede the WindowServer visibility
  // notification. Until live() succeeds, no media listener or capture exists.
  // After that point loss of the scene always terminates the experiment.
  function waitForScene(name,code,probe,success) {
    advance(name,SCENE_WAIT,code);
    const until=performance.now()+SCENE_WAIT;
    function poll() {
      guarded(code,()=>{
        if (performance.now()>=until) return finish(code);
        const result=probe();
        if (stopped) return;
        if (performance.now()>=until) return finish(code);
        if (result===true) return success();
        check(result===false);
        clock=setTimeout(poll,SCENE_POLL);
      });
    }
    poll();
  }

  // One new native endpoint and persistent media stream for all four
  // scenes of a trial. Do not carry references or GPU callbacks across runs.
  function startRound() {
    check(!round && trial<rounds.length && wire.fingerprint!==peer);
    // Unique per run. Both leaves are ephemeral and never reused. This
    // correlates local aggregates without logging a stable peer identifier.
    if (!runTag) runTag=createHash('sha256').update('trial-metrics-v1/')
      .update(server?wire.fingerprint+peer:peer+wire.fingerprint).digest('hex').slice(0,16);
    ++trial;
    phase=0;
    round={ready:false,peerReady:false,retiring:false};
    if (!server) return advance('port');
    if (!scene) {
      const api=sceneAPI(lib);
      // A refused start did not transfer ownership. Never stop somebody
      // else's already-open native panel on cancel or startup timeout.
      return waitForScene('starting',13,()=>{
        const started=api.start(displayId,1,hz);
        if (started===true) {
          // AppKit may run a nested callback while ordering its panel.
          if (stopped) api.stop();
          else scene=api;
        }
        return started;
      },()=>waitForScene('visibility',14,()=>scene.live(),()=>{
        watch=setInterval(()=>guarded(4,()=>check(scene.live()===true)),250);
        connect(0);
      }));
    }
    check(scene.set(1)===true);
    if (stopped) return;
    connect(0);
  }
  function connect(port) {
    // A newly created viewer cannot present its first drawable while hidden.
    advance('video',VISIBLE_WAIT,16);
    const current=round;
    const {mode,fps,path}=rounds[trial-1];
    let stream;
    try {stream=current.stream=wire.open({peerFingerprint:peer,path,trial,port});}
    catch (error) {return finish(transportCode(error,5));}
    const live=()=>!stopped && round===current && !current.retiring;
    if (server) stream.listening.then(value=>{
      if (!live()) return;
      check(integer(value,1024,65535));
      send('P',trial,value);
    }).catch(error=>{if (live()) finish(transportCode(error,5));});
    stream.connected.then(socket=>{
      if (!live()) return socket.destroy();
      const error=()=>{if (live()) finish(7);};
      socket.once('close',error);
      socket.once('error',error);
      const video=openVideo({socket,mode,fps,error,
        ready:()=>queueMicrotask(()=>guarded(7,()=>{
          if (!live() || current.ready) return;
          current.ready=true;
          if (!ready) {ready=true;onReady();}
          if (!live()) return;
          send('R',trial);
          if (server && current.peerReady) warmup();
        }))});
      if (!live()) return video.stop();
      current.video=video;
      if (!server && layout) video.layout(layout);
      if (!server && live() && !watch) watch=setInterval(()=>guarded(19,()=>{
        if (state==='warm' || state==='measure') invalidated();
        else if (state==='video' && round?.video && !round.ready && !round.waitingVisible &&
            !(visibility()&1) && !stopped) {
          // No attempt has started. Show the wait without consuming a
          // retry, or pretending we have already presented the first frame.
          round.waitingVisible=true;
          stage(true);
        }
      }),PERIOD);
    }).catch(error=>{if (live()) finish(transportCode(error,6));});
  }

  function visibility() {
    const video=round.video;
    const token=video.visibility===undefined ? 1 : video.visibility();
    check(Number.isSafeInteger(token) && token>=0);
    return token;
  }
  function stage(paused=false) {
    onPhase({...descriptor(),phase:phase||1,total:rounds.length,...(paused?{paused:true}:{})},runTag);
  }
  // X invalidates this attempt on both peers. C explicitly asks to resume
  // it, and only the host's matching W can begin a fresh warmup. Keep the
  // stream and event ordinal, but never reuse counts from a discarded run.
  function retry(reason) {
    check(retryReasons.includes(reason));
    clearTimeout(clock);
    clearInterval(pulses);
    pending=undefined;
    if (!server) send('X',trial,phase,reason);
    if (++attempt>RETRIES) return finish(18);
    advance('paused',VISIBLE_WAIT,17);
    onRetry?.({trial,phase,reason,attempt},runTag);
    if (stopped) return;
    if (reason==='hidden') stage(true);
    if (server || stopped) return;
    function resume() {
      guarded(19,()=>{
        if (!(visibility()&1)) {
          if (!stopped) clock=setTimeout(resume,PERIOD);
          return;
        }
        if (stopped) return;
        advance('again');
        send('C',trial,phase);
      });
    }
    resume();
  }
  function invalidated(first=false) {
    if (server) return false;
    let token;
    try {token=visibility();} catch {finish(19);return true;}
    if (stopped) return true;
    if (first) visibleGeneration=token;
    if ((token&1) && token===visibleGeneration) return false;
    retry((token&1)?'changed':'hidden');
    return true;
  }
  function pulse() {
    check(!server && (state==='warm' || state==='measure'));
    const id=++ordinal;
    if (round.video.mark(id)===false) ++missing;
    send('E',trial,phase,id);
    ++events;
  }
  function schedule(ms,then) {
    // No catch-up bursts. Timer slippage is visible in the missed slot count.
    const measuring=state==='measure';
    const slots=pulseSlots(ms,measuring);
    const until=performance.now()+pulseWindow(ms,measuring);
    clock=setTimeout(()=>guarded(8,()=>{
      clearInterval(pulses);
      then();
    }),ms);
    if (!slots) return;
    pulse();
    pulses=setInterval(()=>guarded(8,()=>{
      if (events>=slots || performance.now()>=until) return clearInterval(pulses);
      pulse();
    }),PERIOD);
  }
  function warmup(repeating=false) {
    check(round.ready && round.peerReady && (repeating?phase>=1:phase<4));
    if (!repeating) {++phase;attempt=0;}
    const {warmupMs}=rounds[trial-1];
    if (server && (phase!==1 || repeating)) check(scene.set(phase)===true);
    if (stopped) return;
    advance('warm',warmupMs+WAIT);
    events=missing=0;
    if (invalidated(true)) return;
    stage();
    if (stopped) return;
    if (server) send('W',trial,phase);
    else schedule(warmupMs,measure);
  }
  function measure() {
    if (invalidated()) return;
    const {durationMs}=rounds[trial-1];
    advance('measure',durationMs+WAIT);
    events=missing=0;
    check(round.video.reset()!==false);
    epoch=performance.now();
    cpu=process.cpuUsage();
    if (!server) {
      send('B',trial,phase);
      schedule(durationMs,report);
    }
  }
  function report() {
    if (invalidated()) return;
    const elapsedMs=performance.now()-epoch;
    const {user,system}=process.cpuUsage(cpu);
    check(elapsedMs>0);
    // Mark the boundary on the control stream before deriving percentiles
    // or writing local diagnostics. A slow export must not lengthen the
    // peer's measurement window. F seals the measurement but does not
    // publish it. Only the viewer knows whether any presentation happened.
    advance('verdict');
    if (!server) send('F',trial,phase);
    const cpuPct=(user+system)/(10*elapsedMs);
    const metrics={...numbers(round.video.report())};
    metrics.counts={...metrics.counts,[server?'pulseApplied':'pulseSent']:events,
      pulseFailures:missing,pulseMissedSlots:Math.max(0,pulseSlots(rounds[trial-1].durationMs,true)-events)};
    if (stopped || invalidated()) return;
    if (!server && metrics.counts.decoded>0 && metrics.counts.presented===0)
      return retry('noPresent');
    pending={...descriptor(),runTag,role:server?'host':'viewer',width:3840,height:2160,
      metrics,cpuPct,elapsedMs};
    if (!server) send('K',trial,phase);
  }
  function commit() {
    check(pending);
    if (phase===4) {
      round.retiring=true;
      advance('retire');
    } else advance('next');
    const sample=pending;
    pending=undefined;
    onResult(sample);
    if (stopped || !server) return;
    send('Y',trial,phase);
    if (phase===4) send('D',trial);
    else warmup();
  }

  function packet(message) {
    const t=performance.now();
    if (t-receivedAt>=1000) {receivedAt=t;messages=0;}
    check(++messages<=128);
    const tokens=message.split(' ');
    const [version,op,index,value,extra]=tokens;
    check(version===VERSION);
    if (state==='hello') {
      check(op==='H' && !peer && tokens.length===5 && index===(server?'V':'S') &&
        value===digest && PIN.test(extra) && extra!=='0'.repeat(64));
      peer=extra;
      if (wire) startRound();
      return;
    }
    check(index===String(trial));
    if (op==='P' && !server && state==='port' && tokens.length===4) {
      const port=Number(value);
      check(integer(port,1024,65535) && String(port)===value);
      return connect(port);
    }
    if (op==='R' && state==='video' && tokens.length===3 && !round.peerReady) {
      round.peerReady=true;
      if (server && round.ready) warmup();
      return;
    }
    if (!server && op==='W' && tokens.length===4 && value===String(phase+1) &&
        (state==='video' || state==='next')) return warmup();
    if (!server && op==='W' && tokens.length===4 && value===String(phase) && state==='again')
      return warmup(true);
    if (op===(server?'K':'Y') && tokens.length===4 && value===String(phase) && state==='verdict')
      return commit();
    if (server && value===String(phase)) {
      if (op==='X' && tokens.length===5 && ['warm','measure','verdict'].includes(state) &&
          (extra!=='noPresent' || state==='verdict')) return retry(extra);
      if (op==='C' && tokens.length===4 && state==='paused') return warmup(true);
      if (op==='E' && tokens.length===5 && (state==='warm' || state==='measure')) {
        const spec=rounds[trial-1];
        check(extra===String(ordinal+1) &&
          events<pulseSlots(state==='warm' ? spec.warmupMs : spec.durationMs,state==='measure'));
        check(scene.apply(++ordinal)===true);
        ++events;
        return;
      }
      if (op==='B' && state==='warm' && tokens.length===4) return measure();
      if (op==='F' && state==='measure' && tokens.length===4) return report();
    }
    if (op===(server?'A':'D') && state==='retire' && tokens.length===3) {
      closeRound();
      if (!server) send('A',trial);
      if (trial<rounds.length) return startRound();
      if (!server) return advance('done');
      // Control belongs to the caller. Let it flush the final confirmation.
      send('Z',trial);
      return finish();
    }
    if (op==='Z' && !server && state==='done' && tokens.length===3) return finish();
    throw failure(9);
  }
  function receive(chunk) {
    guarded(9,()=>{
      check(Buffer.isBuffer(chunk) && chunk.length<=8192);
      for (const byte of chunk) {
        if (byte===10) {
          const record=line;
          line='';
          packet(record);
          if (stopped) break;
        } else {
          check(line.length<180 && byte>=32 && byte<=126);
          line+=String.fromCharCode(byte);
        }
      }
    });
  }
  advance('hello');
  limit=setTimeout(()=>finish(10),LIMIT);
  for (const key of ['end','error','close']) control.once(key,disconnected);
  control.on('data',receive);
  control.resume();
  Promise.resolve().then(()=>{
    if (stopped) return;
    return createTrialTransport({control,server,lib});
  }).then(created=>{
    if (!created) return;
    if (stopped) return created.close();
    wire=created;
    check(typeof wire.fingerprint==='string' && PIN.test(wire.fingerprint) &&
      wire.fingerprint!=='0'.repeat(64) && wire.fingerprint!==peer);
    send('H',server?'S':'V',digest,wire.fingerprint);
    if (peer) startRound();
  }).catch(error=>finish(transportCode(error,11)));

  return {
    stop:()=>finish('cancel'),
    layout(rect) {
      if (server || stopped || !Array.isArray(rect) || rect.length!==8 ||
          !rect.every(n=>Number.isFinite(n) && n>=0 && n<=32768)) return;
      layout=rect.slice();
      if (!round?.retiring) guarded(12,()=>round?.video?.layout(layout));
    },
    input:()=>0,sync:()=>{}
  };
}
module.exports={runTrials};
