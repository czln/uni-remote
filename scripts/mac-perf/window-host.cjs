'use strict';
// Isolated test host, launched via the same pinned SSH channel as lan-fixture.
// stdin is the lease. stdout contains only the fresh public ID, port and
// actual source dimensions. No reading of application profiles or real input.
const {makePairing}=require('../../src/main/pairing.cjs');
const {Controller}=require('../../src/main/session.cjs');
const {loadVideo}=require('../../src/main/native-video.cjs');
const {allowed,interfaces,privateIP}=require('../../src/main/discovery.cjs');
const path=require('node:path');
const fs=require('node:fs');
const {setTimeout:wait}=require('node:timers/promises');

function endpoint(peer,connection) {
  const [ip,src,host,dst,...tail]=(connection||'').trim().split(/\s+/);
  const port=n=>/^[1-9]\d{0,4}$/.test(n) && Number(n)<=65535;
  if (typeof peer!=='string' || !/^[a-f0-9]{64}$/.test(peer) || tail.length ||
      !port(src) || !port(dst) || !privateIP(ip) || !privateIP(host) || ip===host ||
      !allowed(ip,interfaces().filter(i=>i.address===host))) throw Error('Private SSH test endpoint required');
  return {ip,host};
}

function openSource(root) {
  const continuous=process.env.UR_WINDOW_CA_ANIMATION==='1';
  if (continuous && (process.env.UR_WINDOW_DISPLAY_LINK || process.env.UR_WINDOW_OVERSAMPLE ||
      process.env.UR_REQUIRE_PRIMARY!=='1')) throw Error('Conflicting animation options');
  const test=require('koffi').load(path.join(root,continuous?'work/window-diagnostic/TestWindow.dylib':'work/bench/TestWindow.dylib'));
  const open=test.func('uint32_t ur_test_window_open(void *,uint32_t)');
  const tick=test.func('int ur_test_window_tick()');
  const close=test.func('void ur_test_window_close()');
  const updates=test.func('uint64_t ur_test_window_updates()');
  const values=new Float64Array(7);
  const id=open(values,values.length);
  const [width,height,pointWidth,pointHeight,scaleFactor,hz,isPrimary]=values;
  if (!id || ![width,height,pointWidth,pointHeight].every(n=>Number.isInteger(n) && n>0) ||
      !Number.isFinite(hz) || hz<1 || width!==pointWidth*scaleFactor || height!==pointHeight*scaleFactor ||
      (process.env.UR_WINDOW_120==='1' ? (width!==2560 || height!==1600 || Math.abs(hz-120)>=1) :
       (width*9!==height*16 || width>3840 || height>2160))) {
    close();
    throw Error('Cannot confirm native dimensions of the generated AppKit window');
  }
  const source={width,height,pointWidth,pointHeight,scaleFactor,hz,primary:isPrimary===1,continuous};
  const display={id,bounds:{width:pointWidth,height:pointHeight},scaleFactor,displayFrequency:hz};
  return {display,source,tick,updates,close};
}

async function main() {
  if (process.platform!=='darwin' || process.arch!=='arm64' || process.argv.length!==3)
    throw Error('Expected Apple silicon and one ephemeral viewer ID');
  const peer=process.argv[2];
  const {ip,host}=endpoint(peer,process.env.SSH_CONNECTION);
  const root=fs.realpathSync(path.join(__dirname,'../..'));
  const stat=fs.statSync(root);
  if (!/^\/private\/tmp\/uni-remote-perf\.[a-zA-Z0-9]+$/.test(root) ||
      stat.uid!==process.getuid() || stat.mode&0o077) throw Error('Use an isolated private test directory');
  const dir=fs.mkdtempSync(path.join(root,'window-peer-'));
  let controller,server,timer,window;
  process.once('exit',()=>{
    clearInterval(timer);
    try {
      controller?.stop();
      server?.close();
    } finally {
      try {window?.close();} finally {fs.rmSync(dir,{recursive:true,force:true});}
    }
  });
  const pairing=await makePairing({dir,name:'滚动文字窗口',platform:'darwin',nativeVideo:true,heartbeatMs:1000});
  // ABI 102 has only the getCurrentProcessShareableContent + exact owned
  // window path. Never load the production display library as a fallback.
  const reference=process.env.UR_REFERENCE_ENCODER==='1';
  const media=loadVideo(path.join(root,reference?'work/ref-window/Reference.dylib':'work/bench/Window.dylib'),
    null,reference?103:102,{responsive:process.env.UR_DEFAULT_SERVICE!=='1',
      onServiceClass:value=>console.error('Sender responsive class',value)});
  window=openSource(root);
  const {display,source}=window;
  let last=performance.now(),previous=Number(window.updates());
  const counts=setInterval(()=>{
    const now=performance.now(), value=Number(window.updates());
    console.error('source-update',value-previous,(now-last).toFixed(2));
    last=now; previous=value;
  },1000);
  counts.unref();
  function checkSource() {
    if (source.continuous && Number(window.updates())!==1) throw Error('Continuous scroll was not activated');
    if (window.tick()!==0) throw Error('The generated window or current monitor changed');
  }
  const linked=process.env.UR_WINDOW_DISPLAY_LINK==='1';
  timer=setInterval(()=>{
    try {checkSource();} catch {process.exit(1);}
  },linked || process.env.UR_WINDOW_OVERSAMPLE==='1'?1:3);
  await wait(linked?1000:450);
  checkSource();
  if (linked && Number(window.updates())<2)
    throw Error('The OS did not refresh the test view with CADisplayLink');
  const state={enabled:true,devices:[],error:''};
  const native=options=>{
    if (options.role!=='host' || options.authentication || options.displayId!==display.id)
      throw Error('Only this process test window is allowed');
    return media(options);
  };
  const start=process.env.UR_LOOP_OBSERVE==='1'
    ? require('./event-loop-sampler.cjs').observeHost(native,()=>controller.active?.hostSampleId) : native;
  controller=new Controller({pairing,state,native:start,isLocal:addr=>addr===ip,
    update(){},onEnd(){},emit(){},
    onPair(){
      const session=state.session;
      if (session?.phase!=='pairing') return;
      if (session.peer.id!==peer) return controller.stop();
      controller.command(session.id,'approve',false);
    },
    prepare:async (useNative,settings,authentication)=>{
      if (!useNative || authentication || settings?.virtual || state.session?.peer.id!==peer)
        throw Error('Window test requires the expected temporary native viewer');
      checkSource();
      if (![2560,3840].includes(settings.width) || settings.width>source.width ||
          settings.width*9/16>source.height) throw Error('The test window is smaller than the requested source');
      return {display,input:{handle:e=>e?.type==='probe'||e?.type==='reset',releaseAll:()=>true}};
    }});
  server=await pairing.listen({host,port:0,allowAddress:addr=>addr===ip,
    onSession(link,address){
      if (address!==ip || link.peerId!==peer) return link.close();
      controller.incoming(link,address);
    }});
  server.on('error',()=>process.exit(1));
  console.log(JSON.stringify({port:server.address().port,id:pairing.id,source}));
}

if (require.main===module) {
  for (const output of [process.stdout,process.stderr]) output.on('error',()=>process.exit(1));
  for (const signal of ['SIGHUP','SIGTERM','SIGINT']) process.once(signal,()=>process.exit(0));
  process.stdin.once('end',()=>process.exit(0));
  process.stdin.once('error',()=>process.exit(1));
  process.stdin.resume();
  setTimeout(()=>process.exit(124),190000);
  main().catch(e=>{console.error(e.message);process.exit(1);});
}
