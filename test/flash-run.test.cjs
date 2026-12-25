'use strict';
// In-memory protocol endpoints. No listener, network, GUI, monitor, keys,
// real control link, user profile or input path is opened by these tests.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const transports=require('../src/main/flash-transport.cjs');
const resolve=require.resolve('./../src/main/flash-run.cjs');
const tick=()=>new Promise(done=>setImmediate(done));
const trial=(path='node',mode=0,fps=60)=>({path,mode,fps,warmupMs:100,durationMs:250});
const pin=side=>(side?'a':'b').repeat(64);
const secret='DO_NOT_EXPORT';
const geometry=[0,51,1920,1029,0,0,0,0];

function setup(t,overrides={}) {
  t.mock.timers.enable({apis:['setInterval','setTimeout']});
  const pipes=new Map(),sides=[],lines=[];
  function make(server) {
    const log={server,port:[],phase:[],results:[],marks:[],ready:0,end:0,errors:[],video:[],
      streamClosed:0,wireClosed:0,enabled:true,started:0,stopped:0,scenes:[],events:[],layouts:[],
      liveChecks:0,phaseTags:[],errorTags:[],endTags:[],retries:[],retryTags:[]};
    const control=Object.assign(new EventEmitter(),{
      writable:true,writableLength:0,resume(){},
      write(data) {
        lines.push(data);
        if (overrides.drop?.(data,server)) return true;
        const text=overrides.replace?.(data,server)??data;
        queueMicrotask(()=>{
          if (this.peer.destroyed) return;
          // Split a line at arbitrary byte boundaries, or coalesce two lines.
          for (const chunk of [text.slice(0,3),text.slice(3)]) this.peer.emit('data',Buffer.from(chunk));
        });
        return true;
      }
    });
    const wire={
      fingerprint:pin(server),close(){++log.wireClosed;},
      open({trial,index,path,port,peerFingerprint}) {
        if (overrides.openError) throw Error(overrides.openError);
        assert.equal(index,undefined);
        assert.equal(peerFingerprint,pin(!server));
        assert.equal(port,server?0:5000+trial);
        assert.equal(log.port.length,log.streamClosed,'no overlapping streams');
        log.port.push({trial,path});
        const socket=new EventEmitter();
        socket.destroy=()=>{socket.destroyed=true;};
        let closed=false;
        const entry={connection:Promise.withResolvers(),socket};
        if (server) pipes.set(trial,entry);
        else if (!overrides.stalled) {
          const previous=pipes.get(trial);
          previous.peer=entry;
          entry.peer=previous;
          previous.connection.resolve(previous.socket);
          entry.connection.resolve(socket);
        }
        return {listening:Promise.resolve(5000+trial),connected:entry.connection.promise,
          close(){
            assert(!closed);
            closed=true;
            ++log.streamClosed;
            // A peer EOF can race both stop() and the last retired message.
            entry.peer?.socket.emit('close');
            socket.emit('close');
          }};
      }
    };
    const lib={func(declaration){
      assert(server);
      const name=declaration.match(/ur_flash_scene_([a-z]+)/)[1];
      return {
        start(id,phase,hz){
          ++log.started;
          if (overrides.startScene && !overrides.startScene(log)) return false;
          log.scenes.push(phase);
          return id===47 && hz===120 && log.enabled;
        },
        set(phase){log.scenes.push(phase);return log.enabled;},
        event(id){log.events.push(id);return log.enabled && !overrides.failEvent;},
        live(){++log.liveChecks;return log.enabled && (overrides.live?.(log)??true);},
        stop(){log.stopped++;}
      }[name];
    }};
    const config={
      server,control,lib,displayId:server?47:undefined,sourceHz:server?119.88:undefined,
      plan:(server?overrides.hostPlan:overrides.clientPlan)??overrides.plan??[trial()],
      onPhase(x,tag){log.phase.push(x);log.phaseTags.push(tag);overrides.onPhase?.(log);},
      onRetry(x,tag){log.retries.push(x);log.retryTags.push(tag);overrides.onRetry?.(log);},
      onResult(x){log.results.push(x);},
      onReady(){++log.ready;},onEnd(_,tag){++log.end;log.endTags.push(tag);},
      onError(e,tag){log.errors.push(e.message);log.errorTags.push(tag);},
      openVideo({ready,error,socket,mode,fps}){
        assert.equal(log.video.length,log.streamClosed);
        const v={socket,error,ready,mode,fps,resets:0,reports:0,stops:0};
        log.video.push(v);
        if (!overrides.noFrame) {ready();ready();}
        return {
          ...(!server && overrides.visibility?{visibility:()=>overrides.visibility(log)}:{}),
          stop(){++v.stops;error(Error(secret));},
          reset(){v.resets++;},
          layout(rect){assert(!server);log.layouts.push(rect.slice());},
          mark(id){assert(!server);log.marks.push(id);},
          report(){
            ++v.reports;
            log.atReport=lines.at(-1);
            if (overrides.report) return overrides.report(log,v);
            return overrides.metrics??{ms:250,counts:{presented:9},samples:{frameAgeMs:{n:9,p50:3}}};
          }
        };
      }
    };
    return Object.assign(log,{config,control,wire});
  }
  const host=make(true),client=make(false);
  sides.push(host,client);
  host.control.peer=client.control;
  client.control.peer=host.control;
  t.mock.method(transports,'createTrialTransport',async({server})=>{
    if (overrides.delay) await overrides.delay.promise;
    if (overrides.factoryError) throw Error(secret);
    return server?host.wire:client.wire;
  });
  delete require.cache[resolve];
  const {runTrials}=require(resolve);
  t.after(()=>{
    for (const side of sides) {
      side.session?.stop();
      assert.equal(side.control.listenerCount('data'),0);
      assert.equal(side.control.listenerCount('error'),0);
      assert.equal(side.control.listenerCount('close'),0);
      assert.equal(side.streamClosed,side.port.length);
      assert(side.stopped<=1);
      assert(side.wireClosed<=1);
      assert(side.video.every(v=>v.stops===1));
      assert(!JSON.stringify([...side.errors,...side.results]).includes(secret));
    }
    delete require.cache[resolve];
  });
  const start=()=>{
    for (const side of sides) side.session=runTrials(side.config);
  };
  async function drive(ms) {
    await tick();
    while (ms>0) {
      const step=Math.min(50,ms);
      t.mock.timers.tick(step);
      await tick();
      ms-=step;
    }
  }
  return {host,client,sides,start,drive,runTrials,lines};
}

test('two authenticated roles traverse all paths and four phases per round without carrying video over',async t=>{
  const plan=[trial(),trial('tls',1,120),trial('quic',2,60),trial('node',3,120)];
  const {start,host,client,drive,lines,sides}=setup(t,{plan});
  start();
  const original=geometry.slice();
  client.session.layout(original);
  original[2]=1234;
  assert.equal(client.session.input(42),0);
  client.session.sync(true);
  await drive(4*4*350+500);
  for (const side of sides) {
    assert.deepEqual(side.errors,[]);
    assert.equal(side.end,1);
    assert.equal(side.ready,1);
    assert.equal(side.wireClosed,1);
    assert.deepEqual(side.port,plan.map(({path},i)=>({trial:i+1,path})));
    assert.deepEqual(side.video.map(v=>[v.mode,v.fps,v.resets,v.reports,v.stops]),
      plan.map(r=>[r.mode,r.fps,4,4,1]));
    assert.equal(side.results.length,16);
    assert.deepEqual(side.endTags,[side.results[0].runTag]);
    assert.deepEqual(side.phaseTags,side.results.map(row=>row.runTag));
    for (const [i,x] of side.results.entries()) {
      assert.equal(x.phase,i%4+1);
      assert.equal(x.trial,Math.floor(i/4)+1);
      assert.equal(x.role,side.server?'host':'viewer');
      assert.match(x.runTag,/^[0-9a-f]{16}$/);
      assert.equal(x.runTag,host.results[0].runTag);
      assert.deepEqual([x.width,x.height],[3840,2160]);
      const {path,fps,mode}=plan[x.trial-1];
      assert.deepEqual(side.phase[i],{phase:x.phase,trial:x.trial,path,fps,mode,total:4});
      assert(Number.isFinite(x.cpuPct) && x.elapsedMs>0);
      assert.deepEqual(x.metrics.counts,{presented:9,[side.server?'pulseApplied':'pulseSent']:3,
        pulseMissedSlots:0,pulseFailures:0});
    }
  }
  assert.equal(host.started,1);
  assert.equal(host.stopped,1);
  assert.deepEqual(host.events,client.marks);
  assert.deepEqual(host.events,Array.from({length:64},(_,i)=>i+1));
  assert.deepEqual(host.scenes,Array.from({length:16},(_,i)=>i%4+1));
  assert.deepEqual(client.layouts,plan.map(()=>geometry));
  assert(lines.every(line=>/^UFT2 [HPRWEBFKYDAZ] [a-zA-Z0-9 ]+\n$/.test(line)));
  assert(!lines.join('').includes('presented'));
  t.mock.timers.tick(35*60*1000);
  assert.deepEqual(sides.map(x=>x.errors),[[],[]]);
});

test('unsupported configurations rejected before any control or desktop activity',t=>{
  const {host,runTrials,lines}=setup(t);
  for (const invalid of [{authentication:true},{displayId:0},{sourceHz:0},
    {plan:[trial('node',0,120)],sourceHz:60},{plan:[]},{plan:Array(257).fill(trial())},
    {plan:[{...trial(),durationMs:0}]},{plan:[{...trial(),unknown:1}]},
    {plan:[trial('http')]},{plan:[trial('tls',4)]},{plan:[trial('quic',1,90)]}]) {
    assert.throws(()=>runTrials({...host.config,...invalid}),/对照已停止/);
  }
  assert.equal(lines.length,0);
});

test('different plan commitments fail before opening a scene or accepting a port',async t=>{
  const {start,host,sides}=setup(t,{clientPlan:[trial('quic')]});
  start();
  await tick();
  assert.equal(host.started,0);
  for (const s of sides) {
    assert.equal(s.errors.length,1);
    assert.deepEqual(s.errorTags,[undefined]);
    assert.equal(s.port.length,0);
    assert.equal(s.wireClosed,1);
  }
});

for (const [label,message] of [
  ['wrong version','UFT0 R 1\n'],['oversized','X'.repeat(181)],['non-ASCII',Buffer.from([255])],
  ['extra field','UFT2 R 1 '+secret+'\n'],['unknown operation','UFT2 INPUT 1 2\n'],
  ['reordered phase','UFT2 B 1 4\n'],['unbounded input',Buffer.alloc(8193)]
]) test(label+' cannot escape the phase protocol',async t=>{
  const {start,host}=setup(t,{noFrame:true});
  start();
  await tick();
  host.control.emit('data',typeof message==='string'?Buffer.from(message):message);
  assert.equal(host.errors.length,1);
  assert.equal(host.stopped,1);
  assert.equal(host.results.length,0);
  assert.deepEqual(host.events,[]);
});

test('duplicate event in a coalesced control record fails closed',async t=>{
  const {start,host}=setup(t,{replace:line=>line.startsWith('UFT2 E ')?line+line:line});
  start();
  await tick();
  assert.deepEqual(host.events,[1]);
  assert.equal(host.errors.length,1);
  assert.equal(host.stopped,1);
});

test('cancellation while waiting for the temporary identity releases the late result',async t=>{
  const delay=Promise.withResolvers();
  const {start,host,sides,lines}=setup(t,{delay});
  start();
  await tick();
  for (const s of sides) {s.session.stop();s.session.stop();}
  delay.resolve();
  await tick();
  assert.equal(lines.length,0);
  assert.equal(host.started,0);
  assert.deepEqual(sides.map(s=>s.wireClosed),[1,1]);
});

test('wait for the first visible test panel before opening either media endpoint',async t=>{
  const {start,drive,host,client}=setup(t,{startScene:x=>x.started>=3,live:x=>x.liveChecks>=4});
  start();
  await drive(200);
  assert.equal(host.started,3);
  assert.equal(host.liveChecks,3);
  assert.equal(host.port.length,0);
  assert.equal(client.port.length,0);
  assert.deepEqual(host.events,[]);
  await drive(50);
  assert.equal(host.liveChecks,4);
  assert.equal(host.ready,1);
  assert.equal(client.ready,1);
  await drive(1500);
  assert.equal(host.end,1);
  assert.equal(host.stopped,1);
  assert.equal(host.started,3);
  assert.deepEqual(host.scenes,[1,2,3,4]);
});

for (const [stage,setupOptions,code,stops] of [
  ['start',{startScene:()=>false},13,0],
  ['visibility',{live:()=>false},14,1]
]) {
  test('bounded scene '+stage+' failure does not open video or present results',async t=>{
    const {start,drive,host}=setup(t,setupOptions);
    start();
    await drive(950);
    assert.equal(host.errors.length,0);
    await drive(50);
    assert.deepEqual(host.errors,['无屏性能对照已停止（'+code+'）。']);
    assert.match(host.errorTags[0],/^[0-9a-f]{16}$/);
    assert.equal(host.port.length,0);
    assert.equal(host.wireClosed,1);
    assert.equal(host.stopped,stops);
    assert.equal(host.results.length,0);
    assert.equal(host.end,0);
  });
  test('cancel during scene '+stage+' leaves no polling or media callbacks',async t=>{
    const {start,drive,host}=setup(t,setupOptions);
    start();
    await drive(100);
    const seen=[host.started,host.liveChecks];
    host.session.stop();
    host.session.stop();
    await drive(2500);
    assert.deepEqual([host.started,host.liveChecks],seen);
    assert.equal(host.stopped,stops);
    assert.equal(host.wireClosed,1);
    assert.equal(host.port.length,0);
    assert.equal(host.end,0);
    assert.deepEqual(host.errors,[]);
  });
}

test('scene wait rejects another hello before any listener is created',async t=>{
  const {start,drive,host,lines}=setup(t,{live:()=>false});
  start();
  await drive(50);
  host.control.emit('data',Buffer.from(lines.find(line=>line.startsWith('UFT2 H V '))));
  await drive(1100);
  assert.deepEqual(host.errors,['无屏性能对照已停止（9）。']);
  assert.equal(host.port.length,0);
  assert.equal(host.stopped,1);
});

test('start and first visibility have independent bounded waits',async t=>{
  const {start,drive,host}=setup(t,{startScene:x=>x.started===20,live:x=>x.liveChecks>=20});
  start();
  await drive(1850);
  assert.equal(host.port.length,0);
  await drive(50);
  assert.equal(host.started,20);
  assert.equal(host.liveChecks,20);
  assert.equal(host.ready,1);
  assert.deepEqual(host.errors,[]);
});

test('cancel re-entering the native start call releases a late successful panel',async t=>{
  const {start,drive,host}=setup(t,{startScene:x=>{x.session.stop();return true;}});
  start();
  await drive(1250);
  assert.equal(host.started,1);
  assert.equal(host.stopped,1);
  assert.equal(host.liveChecks,0);
  assert.equal(host.port.length,0);
  assert.deepEqual(host.errors,[]);
});

test('scene exceptions stop immediately and never disclose native diagnostics',async t=>{
  const {start,drive,host}=setup(t,{live:()=>{throw Error(secret);}});
  start();
  await drive(100);
  assert.deepEqual(host.errors,['无屏性能对照已停止（14）。']);
  assert.equal(host.liveChecks,1);
  assert.equal(host.port.length,0);
  assert.equal(host.stopped,1);
});

test('server scene loss shuts down even during a stalled media handshake',async t=>{
  const {start,drive,host}=setup(t,{stalled:true});
  start();
  await tick();
  host.enabled=false;
  await drive(250);
  assert.equal(host.errors.length,1);
  assert.equal(host.stopped,1);
  assert.equal(host.streamClosed,1);
});

test('timeout waiting for a frame invalidates stale callbacks without emitting results',async t=>{
  const {start,host}=setup(t,{noFrame:true});
  start();await tick();
  t.mock.timers.tick(21000);
  assert.deepEqual(host.errors,[]);
  t.mock.timers.tick(39000);
  const v=host.video[0];
  v.ready();v.error(Error(secret));await tick();
  assert.deepEqual(host.errors,['无屏性能对照已停止（16）。']);
  assert.equal(host.ready,0);
  assert.equal(host.stopped,1);
});

test('control close cancels immediately and cleans up the only scene',async t=>{
  const {start,host}=setup(t);
  start();
  await tick();
  host.control.emit('close');
  assert.equal(host.errors.length,1);
  assert.equal(host.stopped,1);
  assert.equal(host.wireClosed,1);
});

test('a declined scene event aborts capture',async t=>{
  const {start,host}=setup(t,{failEvent:true});
  start();
  await tick();
  assert.equal(host.errors.length,1);
  assert.equal(host.stopped,1);
  assert.equal(host.results.length,0);
});

test('aggregate values must be numeric and exceptions cannot reach the caller',async t=>{
  const {start,client,drive}=setup(t,{metrics:{ms:250,counts:{secret}}});
  start();
  await drive(400);
  assert.equal(client.errors.length,1);
  assert.deepEqual(client.results,[]);
});

for (const [detail,expected] of [
  ['实验视频通道不可用（107）。',1107],
  ['实验视频通道不可用（129）。',1129],
  ['实验视频通道不可用（130）。',5],
  ['实验视频通道不可用（999）。',5],
  [secret,5]
]) test('transport errors are enumerated locally '+expected+' '+detail.length,async t=>{
  const {start,host}=setup(t,{openError:detail});
  start();
  await tick();
  assert.deepEqual(host.errors,['无屏性能对照已停止（'+expected+'）。']);
  assert.equal(host.stopped,1);
  assert.equal(host.wireClosed,1);
});

test('the peer stop marker is written before deriving a local report',async t=>{
  const {start,drive,client,host}=setup(t);
  start();
  await drive(350);
  assert.equal(client.atReport,'UFT2 F 1 1\n');
  assert.equal(client.results.length,1);
  assert.equal(host.results.length,1);
});

test('late video failure in an active scene does not claim a full set of results',async t=>{
  const {start,drive,host}=setup(t);
  start();
  await drive(500);
  host.video[0].error(Error(secret));
  await drive(500);
  assert.equal(host.errors.length,1);
  assert.equal(host.end,0);
  assert.equal(host.results.length,1);
  assert.deepEqual(host.errorTags,[host.results[0].runTag]);
});

test('zero warmup still orders the steady boundary before sending the first marker',async t=>{
  const {start,drive,lines,host,client}=setup(t,{plan:[{...trial(),warmupMs:0}]});
  start();
  await drive(1200);
  const begin=lines.indexOf('UFT2 B 1 1\n');
  assert(begin>=0);
  assert.equal(lines[begin+1],'UFT2 E 1 1 1\n');
  assert.equal(host.end,1);
  assert.equal(client.end,1);
});

for (const [durationMs,expected] of [[499,5],[500,3],[1500,13],[4250,41]]) {
  test('steady marker slots with '+durationMs+'ms keep the warmup and account for drain time',async t=>{
    const warmupMs=650;
    const {start,drive,host,client}=setup(t,{plan:[{...trial(),warmupMs,durationMs}]});
    start();
    await drive(warmupMs+durationMs-1);
    assert.equal(host.events.length,7+expected);
    assert.deepEqual(client.marks,host.events);
    assert.equal(host.results.length,0);
    await drive(1);
    assert.equal(host.results[0].metrics.counts.pulseApplied,expected);
    assert.equal(client.results[0].metrics.counts.pulseSent,expected);
    for (const s of [host,client]) {
      assert.equal(s.results[0].metrics.counts.pulseMissedSlots,0);
      assert.deepEqual(s.errors,[]);
    }
  });
}

test('host rejects a marker over the steady limit even before the finish message',async t=>{
  const {start,drive,host}=setup(t,{plan:[{...trial(),durationMs:500}]});
  start();
  await drive(400);
  assert.deepEqual(host.events,[1,2,3,4]);
  host.control.emit('data',Buffer.from('UFT2 E 1 1 5\n'));
  assert.deepEqual(host.errors,['无屏性能对照已停止（9）。']);
  assert.deepEqual(host.events,[1,2,3,4]);
  assert.equal(host.results.length,0);
});

test('a delayed timer inside the drain window is counted as a miss, with no catch-up pulse',async t=>{
  const {start,drive,host,client}=setup(t,{plan:[{...trial(),durationMs:500}]});
  const now=performance.now.bind(performance);
  let slip=0;
  t.mock.method(performance,'now',()=>now()+slip);
  start();
  await drive(100);
  assert.deepEqual(host.events,[1,2]);
  slip=310;
  await drive(450);
  assert.deepEqual(host.events,[1,2]);
  await drive(50);
  for (const s of [host,client]) {
    const counts=s.results[0].metrics.counts;
    assert.equal(counts[s.server?'pulseApplied':'pulseSent'],1);
    assert.equal(counts.pulseMissedSlots,2);
    assert.deepEqual(s.errors,[]);
  }
});

test('hidden viewer pauses both peers, retains the same round, and rewarms the same phase',async t=>{
  let token=1;
  const {host,client,start,drive,sides,lines}=setup(t,{visibility:()=>token});
  start();
  await drive(150);
  token=2;
  await drive(100);
  const pausedAt=lines.length;
  await drive(15000);
  assert.equal(lines.length,pausedAt);
  for (const s of sides) {
    assert.equal(s.phase.at(-1).paused,true);
    assert.deepEqual(s.retries,[{trial:1,phase:1,attempt:1,reason:'hidden'}]);
    assert.equal(s.video.length,1);
    assert.equal(s.video[0].resets,1);
    assert.equal(s.results.length,0);
    assert.deepEqual(s.errors,[]);
  }
  token=5;
  await drive(1650);
  assert.deepEqual(host.events,client.marks);
  assert.deepEqual(host.scenes,[1,1,2,3,4]);
  for (const s of sides) {
    assert.equal(s.end,1);
    assert.equal(s.ready,1);
    assert.equal(s.video.length,1);
    assert.equal(s.video[0].resets,5);
    assert.deepEqual(s.phase.map(x=>x.phase),[1,1,1,2,3,4]);
    assert.deepEqual(s.phase.filter(x=>'paused' in x),[s.phase[1]]);
    assert.deepEqual(s.results.map(x=>x.phase),[1,2,3,4]);
    assert.deepEqual(s.retryTags,[s.results[0].runTag]);
  }
});

test('a visibility generation change during warmup retries without waiting for another visibility event',async t=>{
  let token=1;
  const {start,drive,sides}=setup(t,{visibility:()=>token});
  start();
  await drive(50);
  token=5;
  await drive(1550);
  for (const s of sides) {
    assert.deepEqual(s.retries,[{trial:1,phase:1,attempt:1,reason:'changed'}]);
    assert.equal(s.phase.some(x=>x.paused),false);
    assert.equal(s.video[0].resets,4);
    assert.equal(s.results.length,4);
    assert.equal(s.end,1);
  }
});

test('a generation change during report vetoes the provisional host result',async t=>{
  let token=1;
  const {start,drive,sides}=setup(t,{visibility:()=>token,report(log,v){
    if (!log.server && v.reports===1) token=5;
    return {counts:{decoded:1,presented:1,snapshot:v.reports}};
  }});
  start();
  await drive(2000);
  for (const s of sides) {
    assert.deepEqual(s.retries,[{trial:1,phase:1,attempt:1,reason:'changed'}]);
    assert.deepEqual(s.results.map(x=>x.metrics.counts.snapshot),[2,3,4,5]);
    assert.equal(s.end,1);
  }
});

test('zero presentation with decoding retries the last phase twice before retirement, never low FPS or missing echoes',async t=>{
  const {start,drive,sides,host}=setup(t,{plan:[trial(),trial('quic',1,120)],report(log,v){
    const blank=log.video.length===1 && v.reports>=4 && v.reports<=5;
    return {counts:{decoded:v.reports===1?0:300,presented:v.reports===1||(!log.server&&blank)?0:1,
      marks:10,echoed:0,snapshot:v.reports}};
  }});
  start();
  await drive(4000);
  assert.deepEqual(host.scenes,[1,2,3,4,4,4,1,2,3,4]);
  for (const s of sides) {
    assert.deepEqual(s.retries,[1,2].map(attempt=>({trial:1,phase:4,reason:'noPresent',attempt})));
    assert.deepEqual(s.results.map(x=>x.metrics.counts.snapshot),[1,2,3,6,1,2,3,4]);
    assert.deepEqual(s.results.map(x=>x.phase),[1,2,3,4,1,2,3,4]);
    assert.equal(s.video.length,2);
    assert.equal(s.end,1);
  }
});

test('exhausted retries fail without reporting a blank or advancing to the next scene',async t=>{
  const {start,drive,client,host}=setup(t,{metrics:{counts:{decoded:8,presented:0}}});
  start();
  await drive(2000);
  assert.deepEqual(client.errors,['无屏性能对照已停止（18）。']);
  assert.equal(client.retries.length,2);
  assert.deepEqual(host.scenes,[1,1,1]);
  for (const s of [host,client]) {
    assert.equal(s.end,0);
    assert.equal(s.results.length,0);
    assert.equal(s.video.length,1);
  }
});

test('a hidden viewer times out in 60 seconds without allowing a new frame or another trial',async t=>{
  const {start,client,lines}=setup(t,{visibility:()=>0});
  start();
  await tick();
  t.mock.timers.tick(59999);
  assert.deepEqual(client.errors,[]);
  t.mock.timers.tick(1);
  assert.deepEqual(client.errors,['无屏性能对照已停止（17）。']);
  assert.equal(client.results.length,0);
  assert(!lines.some(x=>x.includes(' E ')||x.includes(' C ')));
});

test('cancel during pause prevents every later timer, message and callback',async t=>{
  let token=0,checks=0;
  const {start,drive,sides,lines}=setup(t,{visibility:()=>{++checks;return token;}});
  start();
  await drive(300);
  const before=[lines.length,checks];
  for (const s of sides) s.session.stop();
  token=3;
  t.mock.timers.tick(35*60*1000);
  await tick();
  assert.deepEqual([lines.length,checks],before);
  for (const s of sides) {
    assert.equal(s.end,0);
    assert.equal(s.results.length,0);
    assert.equal(s.wireClosed,1);
  }
});

test('scene loss while paused immediately terminates the host',async t=>{
  const {start,drive,host}=setup(t,{visibility:()=>0});
  start();
  await drive(100);
  host.enabled=false;
  await drive(250);
  assert.deepEqual(host.errors,['无屏性能对照已停止（4）。']);
  assert.equal(host.stopped,1);
  assert.deepEqual(host.results,[]);
});

test('invalid visibility readings abort without being logged as occlusion',async t=>{
  const {start,drive,client}=setup(t,{visibility:()=>-1});
  start();
  await drive(150);
  assert.deepEqual(client.errors,['无屏性能对照已停止（19）。']);
  assert.deepEqual(client.retries,[]);
});

for (const [op,target] of [
  ['X 1 1 '+secret,'host'],['X 1 1 hidden 1','host'],['X 1 1 noPresent','host'],
  ['K 1 1','host'],['C 1 1','host'],['W 1 1','client'],['W 1 2','client'],['Y 1 1','client'],
  ['Z 1','client'],['D 1','client']
]) test('cannot forge an early decision or retry: '+op.slice(0,7),async t=>{
  const pair=setup(t);
  pair.start();
  await pair.drive(50);
  const s=pair[target];
  s.control.emit('data',Buffer.from('UFT2 '+op+'\n'));
  assert.deepEqual(s.errors,['无屏性能对照已停止（9）。']);
  assert.deepEqual(s.results,[]);
});

test('a missing commit never advances the phase or publishes a partial pair',async t=>{
  const {start,drive,sides}=setup(t,{drop:line=>line.startsWith('UFT2 K ')});
  start();
  await drive(500);
  for (const s of sides) {
    assert.equal(s.results.length,0);
    assert.equal(s.phase.length,1);
  }
  t.mock.timers.tick(13000);
  assert(sides.every(s=>s.errors.length===1));
});

test('pre-presentation waiting is visible to the UI without spending a retry or claiming readiness',async t=>{
  let token=0;
  const {start,drive,client,sides}=setup(t,{noFrame:true,visibility:()=>token});
  start();
  await drive(500);
  assert.equal(client.phase.length,1);
  assert.equal(client.phase[0].paused,true);
  assert.equal(client.phase[0].phase,1);
  assert.equal(client.ready,0);
  assert.deepEqual(client.retries,[]);
  assert.deepEqual(client.marks,[]);
  token=3;
  for (const s of sides) s.video[0].ready();
  await drive(1500);
  assert.equal(client.phase[1].phase,1);
  assert(!('paused' in client.phase[1]));
  for (const s of sides) {
    assert.deepEqual(s.retries,[]);
    assert.equal(s.results.length,4);
    assert.equal(s.end,1);
  }
});

test('a hidden client cannot be forced to resume or commit by a peer message',async t=>{
  const {start,drive,client}=setup(t,{visibility:()=>0});
  start();
  await drive(300);
  client.control.emit('data',Buffer.from('UFT2 W 1 1\nUFT2 Y 1 1\n'));
  assert.deepEqual(client.errors,['无屏性能对照已停止（9）。']);
  assert.deepEqual(client.results,[]);
  assert.deepEqual(client.marks,[]);
});

test('re-entrant cancellation during retry sends no resume and arms no additional timers',async t=>{
  let token=1;
  const {start,drive,client,lines}=setup(t,{visibility:()=>token,
    onRetry:log=>{if (!log.server) log.session.stop();}});
  start();
  await drive(150);
  token=5;
  await drive(100);
  const before=lines.length;
  t.mock.timers.tick(61000);
  await tick();
  assert.equal(lines.length,before);
  assert(!lines.some(x=>x.includes(' C ')));
  assert.equal(client.wireClosed,1);
  assert.equal(client.retries.length,1);
  assert.deepEqual(client.errors,[]);
  assert.deepEqual(client.results,[]);
});

test('old version rejected even with a valid plan and pin',async t=>{
  const {start,drive,sides}=setup(t,{replace:line=>line.replace(/^UFT2 /,'UFT1 ')});
  start();
  await drive(100);
  for (const s of sides) {
    assert.deepEqual(s.errors,['无屏性能对照已停止（9）。']);
    assert.equal(s.started,0);
    assert.deepEqual(s.port,[]);
  }
});

test('per-phase retry allowance is renewed only on advancement',async t=>{
  const {start,drive,sides}=setup(t,{report(log,v){
    return {counts:{decoded:20,presented:log.server||v.reports%3===0?20:0}};
  }});
  start();
  await drive(4300);
  for (const s of sides) {
    assert.equal(s.end,1);
    assert.deepEqual(s.errors,[]);
    assert.deepEqual(s.retries.map(x=>x.attempt),[1,2,1,2,1,2,1,2]);
    assert.deepEqual(s.results.map(x=>x.phase),[1,2,3,4]);
  }
});

test('24 rounds keep 96 ordered samples after blank 16.3 and 16.4, then an occluded 17th viewer',async t=>{
  // Advance the protocol rate limiter on the same clock as the mock timers.
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const plan=Array.from({length:24},(_,i)=>trial(['node','quic','tls'][i%3],i%4,i%2?120:60));
  const {start,drive,host,client,sides}=setup(t,{plan,
    visibility:log=>log.video.length===17 && log.phase.length && !log.retries.some(x=>x.trial===17)?2:5,
    report(log,v) {
      const blank=!log.server && log.video.length===16 && [3,5].includes(v.reports);
      return {counts:{decoded:60,presented:blank?0:59}};
    }});
  start();
  await tick();
  for (now=50;now<=36000;now+=50) await drive(50);
  const order=Array.from({length:96},(_,i)=>[1+Math.floor(i/4),i%4+1]);
  assert.deepEqual(host.events,client.marks);
  for (const s of sides) {
    assert.deepEqual(s.errors,[]);
    assert.equal(s.end,1);
    assert.equal(s.video.length,24);
    assert.deepEqual(s.retries.map(x=>[x.trial,x.phase,x.reason]),
      [[16,3,'noPresent'],[16,4,'noPresent'],[17,1,'hidden']]);
    assert.deepEqual(s.results.map(x=>[x.trial,x.phase]),order);
    assert(s.results.every(x=>x.metrics.counts.presented===59));
  }
});
