'use strict';
// In-memory only. No certificates, child processes, network interfaces,
// device permissions or test artifacts are accessed.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {Duplex,PassThrough}=require('node:stream');
const {options,sshArgs,peerInfo,protocol,sample}=require('./protocol.cjs');
const {receive,exitLabel}=require('./receiver.cjs');
const {hostLease}=require('./run.cjs');
const {CSV_COLUMNS}=require('../../../src/main/report.cjs');
const env={UR_DESTINATION:'sample@192.168.7.2',UR_TEST_DIR:'/private/tmp/uni-remote-perf.Lab01'};
const id='a'.repeat(64),peer={id,port:54121,hz:120};
const args=['utest01','uni','moonlight','1600p120','12'];
const config=(list=args,e=env)=>options(list,e,()=>true);
const o=config();

function stats() {
  return {intervalMs:1000,width:2560,height:1600,drawableWidth:2560,drawableHeight:1600,codec:'H265',
    transport:'metal',powerEfficientDecoder:true,receiveFps:120,fps:120,presentFps:119.9,mbps:55,
    frames:120,presentIntervalSamples:119,presentIntervalMs:8.3,presentIntervalP95Ms:8.4,
    presentIntervalMaxMs:10,rtt:1,clockBoundMs:1,rttP50Ms:1,rttP95Ms:2,rttMaxMs:2,rttSamples:10,
    inputFrameMs:19,inputFrameP95Ms:23,inputSamples:4,inputMatched10s:5,inputSuperseded10s:0,
    inputExpired10s:0,inputPending:1,ageSamples:119,dropped:1,lastFrameAgoMs:3,frameAgeMs:12,
    frameAgeP95Ms:18,visibleAgeP95Ms:null,visibleAgeOver50Pct:null,visibleAgeOver100Pct:null,
    visibleAgeDurationMs:null,presentWaitMs:4,renderMs:1,transitMs:2,transitP95Ms:3,assemblyMs:1,
    decodeMs:2,processingMs:3,ackWaitP95Ms:null,videoRttMaxMs:2};
}
const row=JSON.stringify(stats());
test('only isolated numeric LAN targets, fixed modes and strictly bounded durations',()=>{
  for (const [index,value] of [[0,'a-b'],[0,'../x'],[0,'a'.repeat(23)],[0,'A'],[1,'x'],[2,'x'],
    [3,'__proto__'],[3,'1080p60'],[4,'11'],[4,'41'],[4,'1e1'],[4,'12\n'],[5,'extra']])
    assert.throws(()=>config(args.with(index,value)));
  for (const destination of ['x@localhost','@10.0.0.1','x@127.0.0.1','x@8.8.8.8','-n@10.0.0.1','x@10.0.0.1;pwd'])
    assert.throws(()=>config(args,{...env,UR_DESTINATION:destination}));
  for (const dir of ['/tmp/foo',env.UR_TEST_DIR+'/..',env.UR_TEST_DIR+';pwd'])
    assert.throws(()=>config(args,{...env,UR_TEST_DIR:dir}));
  assert.throws(()=>options(args,env,()=>false));
  assert.throws(()=>sshArgs(o,'a'.repeat(63)));
  assert.equal(config(args.with(4,'40')).seconds,40);
});
test('all profile, encoder and renderer combinations bind a single source and rate',()=>{
  for (const profile of ['1600p60','1600p120','1440p60','4k60','1440p120','1980p120','4k120']) {
    for (const encoder of ['uni','sunshine']) for (const renderer of ['uni','moonlight']) {
      const t=config(['trial',encoder,renderer,profile,'15']);
      const opts=sshArgs(t,id),cmd=opts.at(-1);
      assert(opts.includes('StrictHostKeyChecking=yes') && opts.includes('BatchMode=yes'));
      assert.equal(opts.at(-2),env.UR_DESTINATION);
      assert(cmd.endsWith(' '+id) && cmd.includes('UR_CONSTANT_TARGET=1'));
      const own=/^1600|60$/.test(profile),ref=encoder==='sunshine';
      for (const flag of ['UR_REQUIRE_PRIMARY','UR_WINDOW_CA_ANIMATION'])
        assert.equal(cmd.includes(flag+'=1'),own);
      assert.equal(cmd.includes('UR_WINDOW_120=1'),profile.startsWith('1600'));
      assert.equal(cmd.includes('UR_REFERENCE_ENCODER=1'),own && ref);
      assert.equal(cmd.includes('UR_SYNTHETIC_REF=1'),!own && ref);
      assert.equal(cmd.includes('UR_MOTION=1'),!own);
      assert.equal(cmd.includes('window-host.cjs'),own);
      assert.equal(cmd.includes('fixture-host.cjs'),!own);
    }
  }
});
test('require continuous own primary source and matching pixel mode',()=>{
  const source={width:2560,height:1600,pointWidth:1280,pointHeight:800,scaleFactor:2,
    primary:true,continuous:true,hz:120};
  const parse=(s,p=54121)=>peerInfo(o,JSON.stringify({id,port:p,source:s}));
  assert.deepEqual(parse(source),peer);
  for (const edit of [{hz:60},{primary:false},{continuous:false},{pointWidth:2560},{width:3840}])
    assert.throws(()=>parse({...source,...edit}));
  assert.throws(()=>parse(source,22));
  assert.throws(()=>parse(source,65536));
});
test('reject unrecognized, forged or missing local fields before merging host data',()=>{
  assert.deepEqual(sample(o,row),stats());
  for (const edit of [{width:2561},{drawableHeight:1440},{codec:'H264'},{rtt:'1'},{hostSampleId:1},
    {inputSamples:0.5},{frames:-1},{dropped:null},{rtt:undefined},{transport:'webrtc'},{mbps:1e9},
    {powerEfficientDecoder:1},{visibleAgeP95Ms:30},{inputMatched10s:0},
    {ackWaitP95Ms:'0.5'},{videoRttMaxMs:60001},{videoRttMaxMs:undefined}])
    assert.throws(()=>sample(o,JSON.stringify({...stats(),...edit})));
  assert.throws(()=>sample(o,'{"fps":120,'+row.slice(1)));
});
test('reject truncation, duplicate events, extra samples, malformed markers and nonzero exit',()=>{
  const p=()=>protocol(o,{ready(){},mark(){},sample(){}});
  const full='READY\nMARK 4294967295\n'+('SAMPLE '+row+'\n').repeat(12);
  for (const bad of ['DONE\n','READY\nREADY\n','READY\nMARK 0\n','READY\nMARK 4294967296\n',
    'READY\nMARK 1\nMARK 1\n','READY\n'+('x'.repeat(4104)),full+'SAMPLE '+row+'\n',full+'DONE\nextra\n'])
    assert.throws(()=>p().feed(Buffer.from(bad)));
  for (const end of ['', 'DON','DONE','DONE\nX']) {
    const r=p();r.feed(Buffer.from(full+end));assert.throws(()=>r.close(0,null));
  }
  const r=p();
  for (const ch of full+'DONE\n') r.feed(Buffer.from(ch));
  assert.throws(()=>r.close(1,null));
  assert.throws(()=>r.close(0,'SIGTERM'));
  assert.equal(r.close(0,null),1);
});
function duplex() {
  const received=[];
  const pipe=new Duplex({read(){},write(b,enc,done){received.push(b.toString());done();}});
  return Object.assign(pipe,{received});
}

test('Controller forwards only probe marks, drains terminal stdout after media EOF, writes ordinary CSV',
  {timeout:2000},async()=>{
  const {createHistory}=await import('../../../src/renderer/history.mjs');
  const socket=Object.assign(duplex(),{encrypted:true,remoteAddress:o.host,remotePort:peer.port,_handle:{fd:7}});
  const pipe=duplex(),stdout=new PassThrough(),stderr=new PassThrough();
  const child=Object.assign(new EventEmitter(),{stdout,stderr,stdio:[null,stdout,stderr,pipe],exitCode:null});
  const sent=[],errors=[];
  const link=Object.assign(new EventEmitter(),{peer:{id,platform:'darwin'},peerId:id,nativeVideo:true,
    approve(remember){assert.equal(remember,false);return true;},
    send(msg){sent.push(msg);return true;},
    openVideo(use){use(socket);return true;},
    close(){link.ready=false;link.emit('close');}});
  const pairing={dial({host,port,expectedId}){
    assert.deepEqual([host,port,expectedId],[o.host,peer.port,id]);return link;
  }};
  const echoes='ordinal,replyElapsedMs,rttMs\n0,12.123,1.9\n';
  const viewer=receive(o,peer,pairing,{cwd:'local',createHistory,fail:e=>errors.push(e),
    classify:fd=>fd===7,observe(host,epoch,duration){
      assert(host===o.host && epoch instanceof Date && duration===12);
      return {async finish(){return echoes;},stop(){}};
    },
    spawn(file,argv,opts){
      assert.equal(file,'./PairViewer');
      assert.deepEqual(argv,['moonlight','1600p120','12']);
      assert.deepEqual(opts,{cwd:'local',stdio:['ignore','pipe','pipe','pipe']});
      return child;
    }});
  try {
    const measurement=viewer.measure();
    link.emit('pair',{peer:link.peer});
    link.ready=true;
    link.emit('ready');
    link.emit('message',{type:'videoReady',format:o.format});
    pipe.push('test-ping');socket.push('test-video');pipe.push('test-ack');
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(pipe.received,['test-video']);assert.deepEqual(socket.received,['test-ping','test-ack']);
    stdout.write('REA');stdout.write('DY\n');
    link.emit('latency',{ms:2});
    link.emit('message',{type:'hostStats',sample:{captureFps:120,hostSampleId:1,hostIntervalMs:1000,
      targetKbps:o.format.kbps}});
    for(let i=1;i<=12;i++) stdout.write('MARK '+i+'\nSAMPLE '+row+'\n');
    // Deliberately close media/control before stdout, even before the 80 ms timer.
    pipe.destroy();link.close();
    await new Promise(resolve=>setImmediate(resolve));
    stdout.end('DONE\n');
    await new Promise(resolve=>stdout.once('end',resolve));
    child.exitCode=0;child.emit('close',0,null);
    assert.deepEqual(errors,[]);
    const {samples,echo,info}=await measurement;
    assert.equal(echo,echoes);
    assert.equal(info.marks,12);
    assert.equal(info.viewerResponsive,true);
    assert.equal(info.width,2560);
    assert(!JSON.stringify(info).includes(id) && !JSON.stringify(info).includes(o.host));
    const rows=samples.trimEnd().split('\r\n');
    assert.equal(rows.length,13);
    assert.equal(CSV_COLUMNS.length,94);
    assert.equal(CSV_COLUMNS.at(-1),'controlRttCount');
    for (const data of rows.slice(1)) {
      const fields=data.split(',');
      assert.equal(fields.length,CSV_COLUMNS.length);
      assert.equal(fields[CSV_COLUMNS.indexOf('displaySync')],''); // No native UI setting.
    }
    assert.equal(rows[0],CSV_COLUMNS.join(','));
    assert.equal(rows[1].split(',')[CSV_COLUMNS.indexOf('captureFps')],'120');
    assert.equal(rows[2].split(',')[CSV_COLUMNS.indexOf('captureFps')],'');
    assert.equal(rows[1].split(',')[CSV_COLUMNS.indexOf('controlRtt')],'2');
    assert.deepEqual(sent.map(m=>m.type),['start','watching',...Array(12).fill('input')]);
    for (const [i,m] of sent.slice(2).entries()) assert.deepEqual(m,{type:'input',event:{type:'probe'},mark:i+1});
    assert.equal(viewer.exit(),'0');
  } finally {await viewer.stop();}
});

test('only bounded exit codes or known process signals appear in diagnostics',()=>{
  assert.equal(exitLabel(65,null),'65');
  assert.equal(exitLabel(null,'SIGALRM'),'SIGALRM');
  for (const args of [[256,null],[-1,null],[0,'arbitrary'],[null,'other'],['1',null],[null,null]])
    assert.equal(exitLabel(...args),'unknown');
});
test('host lease drains split service markers without retaining stderr, then stops on stdin EOF',
  {timeout:1000},async()=>{
  const configSynthetic=config(args.with(3,'4k120'));
  const remote=new EventEmitter(),errors=[];
  const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
  Object.assign(remote,{stdin,stdout,stderr,stdio:[stdin,stdout,stderr]});
  const lease=hostLease(remote,configSynthetic,'b'.repeat(64),code=>errors.push(code));
  stdin.resume();
  stdin.on('end',()=>{
    stdout.end();
    stderr.end('ue\n');
    setImmediate(()=>remote.emit('close',0,null));
  });
  const line=JSON.stringify({id,port:peer.port})+'\n';
  stdout.write(line.slice(0,16));stdout.write(line.slice(16));
  stderr.write('irrelevant diagnostics\nSender responsive cl');
  stderr.write('ass tr');
  assert.deepEqual(await lease.peer,peer);
  assert(!stdin.writableEnded);
  assert.equal(await lease.stop(),true);
  assert.deepEqual(errors,[]);
});
test('native failure before READY preserves the exit code even if fd3 closes first',
  {timeout:1000},async()=>{
  const socket=Object.assign(duplex(),{encrypted:true,remoteAddress:o.host,remotePort:peer.port,_handle:{fd:7}});
  const pipe=duplex(),stdout=new PassThrough(),stderr=new PassThrough();
  const child=Object.assign(new EventEmitter(),{stdout,stderr,stdio:[null,stdout,stderr,pipe],exitCode:null});
  const link=Object.assign(new EventEmitter(),{peer:{id,platform:'darwin'},nativeVideo:true,
    approve(){return true;},send(){return true;},openVideo(use){use(socket);return true;},
    close(){link.ready=false;link.emit('close');}});
  const errors=[];
  const viewer=receive(o,peer,{dial:()=>link},{cwd:'local',fail:e=>errors.push(e),classify:()=>true,spawn:()=>child});
  void viewer.measure();
  link.emit('pair',{peer:link.peer});link.ready=true;link.emit('ready');
  link.emit('message',{type:'videoReady',format:o.format});
  stderr.write('never part of a user-facing message');
  pipe.destroy();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(errors,['viewer-first-frame']);
  const stop=viewer.stop();
  child.exitCode=65;child.emit('close',65,null);
  await stop;
  assert.equal(viewer.exit(),'65');
});
