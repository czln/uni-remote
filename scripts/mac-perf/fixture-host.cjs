'use strict';
// Test host for the encrypted application path. No desktop capture or OS input.
// Accept a single temporary test identity over a loopback or SSH-pinned LAN
// endpoint. Never open a wildcard listener or use the user's trust directory.
const {makePairing}=require('../../src/main/pairing.cjs');
const {Controller}=require('../../src/main/session.cjs');
const {loadVideo}=require('../../src/main/native-video.cjs');
const {isIPv4}=require('node:net');
const {privateIP,allowed,interfaces}=require('../../src/main/discovery.cjs');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');

async function generator(peer,ip,host,ownWindow=0,replay) {
  const local=host==='127.0.0.1' && ip===host;
  if (replay && (!local || ownWindow || !['normal','controlled'].includes(replay.scenario) ||
      !['uni','sunshine'].includes(replay.encoder))) throw Error('Invalid offline replay');
  if (ownWindow && (!local || !Number.isSafeInteger(ownWindow) || ownWindow<1)) throw Error('Local test window only');
  if (!/^[a-f0-9]{64}$/.test(peer) || !isIPv4(ip) || !isIPv4(host) ||
      host==='0.0.0.0' || ip==='0.0.0.0') throw Error('Fixture peer required');
  const lab=!local && !ownWindow && !replay && require.main===module;
  if (!local && !lab) throw Error('Use the isolated LAN fixture');
  let base=os.tmpdir();
  if (lab) {
    base=fs.realpathSync(path.resolve(__dirname,'../..'));
    const st=fs.lstatSync(base);
    if (!/^\/private\/tmp\/uni-remote-perf\.[a-zA-Z0-9]+$/.test(base) || !st.isDirectory() ||
        st.uid!==process.getuid() || st.mode&0o077 || !privateIP(host) ||
        !allowed(ip,interfaces().filter(i=>i.address===host)))
      throw Error('Isolated, same-subnet laboratory endpoint required');
  }
  const dir=fs.mkdtempSync(path.join(base,'ur-gen-'));
  const cleanup=()=>fs.rmSync(dir,{recursive:true,force:true});
  process.once('exit',cleanup);
  const pairing=await makePairing({dir,name:'画面发生器',platform:'darwin',nativeVideo:true,heartbeatMs:1000});
  const compare=lab && process.env.UR_SYNTHETIC_REF==='1';
  if (compare && (process.env.UR_MOTION!=='1' || process.env.UR_CONSTANT_TARGET!=='1' || process.env.UR_RETINA))
    throw Error('Synthetic reference requires the fixed high-motion test');
  const reference=compare || replay?.encoder==='sunshine';
  const options=lab ? {onServiceClass:v=>console.error('Sender responsive class',v)} : {};
  const bridge=reference ? loadVideo(path.resolve(__dirname,'../../work/ref-synthetic/Reference.dylib'),null,104,options)
    : ownWindow ? loadVideo(path.resolve(__dirname,'../../work/bench/Window.dylib'),null,102)
    : loadVideo(path.resolve(__dirname,'../../work/bench/Fixture.dylib'),null,101,options);
  const native=!replay?bridge:options=>{
    if (options.authentication || options.role!=='host' || options.displayId!==1)
      throw Error('Synthetic replay only');
    const {shapeLoopback}=require('./replay-delay.cjs');
    const socket=shapeLoopback(options.socket,replay.scenario);
    return bridge({...options,socket});
  };
  const state={enabled:true,devices:[],error:''};
  // Never instrument the imported loopback/replay generator.
  const observe=!local && !ownWindow && !replay && require.main===module && process.env.UR_LOOP_OBSERVE==='1';
  const start=observe ? require('./event-loop-sampler.cjs').observeHost(native,()=>controller.active?.hostSampleId) : native;
  const controller=new Controller({pairing,state,native:start,isLocal:addr=>addr===ip,
    update(){},onEnd(){},emit(){},
    onPair(){
      const session=state.session;
      if (session?.phase!=='pairing') return;
      if (session.peer.id!==peer) return controller.stop();
      controller.command(session.id,'approve',false);
    },
    prepare:async (useNative,settings,authentication)=>{
      if (!useNative || authentication || settings.virtual) throw Error('Fixture requires ordinary native video');
      if (compare && (settings.fps!==120 || ![[2560,1600],[3520,1980],[3840,2160]].some(
        ([w,h])=>settings.width===w && settings.height===h))) throw Error('Unexpected reference size');
      const retina=process.env.UR_RETINA==='1';
      if (retina && (ownWindow || ![[2560,1600],[3024,1964]].some(([w,h])=>
        settings.width===w && settings.height===h))) throw Error('Unexpected synthetic display format');
      // Only synthetic frames. No OS display is read or created.
      const bounds=retina?{width:settings.width/2,height:settings.height/2}:{width:1920,height:1080};
      return {display:{id:ownWindow||1,bounds,scaleFactor:2,displayFrequency:120},
        input:{handle(event){return event?.type==='probe'||event?.type==='reset';},releaseAll(){return true;}}};
    }});
  const server=await pairing.listen({host,port:0,allowAddress:addr=>addr===ip,
    onSession(session,address){
      // The control session reports the peer certificate at the pair event.
      // onPair above checks the expected temporary ID before consenting.
      controller.incoming(session,address);
    }});
  return {port:server.address().port,id:pairing.id,stop(){
    controller.stop();
    server.close();
    cleanup();
    process.off('exit',cleanup);
  }};
}
if (require.main===module) {
  const [peerIp,,localIp]=(process.env.SSH_CONNECTION||'').split(' ');
  let endpoint;
  function finish(status) { endpoint?.stop();process.exit(status); }
  for (const stream of [process.stdout,process.stderr]) stream.on('error',()=>finish(1));
  for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.once(signal,()=>finish(0));
  process.stdin.on('end',()=>finish(0));
  process.stdin.resume();
  setTimeout(()=>finish(124),210000);
  generator(process.argv[2],peerIp,localIp).then(x=>{
    endpoint=x;
    console.log(JSON.stringify({port:x.port,id:x.id}));
  }).catch(e=>{console.error(e.message);finish(1);});
}
module.exports={generator};
