'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {createHash,X509Certificate}=require('node:crypto');
const {EventEmitter,once}=require('node:events');
const {createInterface}=require('node:readline');
const {setTimeout:wait}=require('node:timers/promises');
const tls=require('node:tls');
const fs=require('node:fs');
const path=require('node:path');
const {makePairing}=require('../../src/main/pairing.cjs');
const {Controller}=require('../../src/main/session.cjs');
const {createControllerProfile}=require('../../src/main/controller-profile.cjs');
const {controllerMenu}=require('../../src/main/controller-menu.cjs');
const selfsigned=require('selfsigned');
const {mediaTransport,VIDEO_ALPN}=require('../../src/main/media-tls.cjs');
const executable=process.argv[2];
assert(/^work\/first-server\/build\.[A-Za-z0-9]+\/check-server$/.test(executable));
const digest=cert=>createHash('sha256').update(cert.raw).digest('hex');
const protocol='uni-remote/1';
const hello={type:'hello',name:'Fixture',platform:'darwin',known:true,video:VIDEO_ALPN,
  lockScreen:true,independentDisplay:true};
const start={type:'start',settings:{width:1920,height:1080,fps:30},
  authentication:true,stats:false,video:'metal'};
const confirmedWatching={type:'watching',loginControl:true};
const reset={type:'input',event:{type:'reset'}};
const move={type:'input',event:{type:'move',x:.25,y:.75}};
const encode=o=>JSON.stringify(o)+'\n';
async function until(predicate,label,limit=3000) {
  const deadline=performance.now()+limit;
  while (!predicate()) {
    if (performance.now()>=deadline) throw Error('Timeout in '+label);
    await wait(4);
  }
}
async function identity() {
  const cert=await selfsigned.generate([{name:'commonName',value:'Uni Remote'}],{
    keyType:'ec',curve:'P-256',algorithm:'sha256',
    notBeforeDate:new Date(Date.now()-86400000),notAfterDate:new Date(Date.now()+86400000),
    extensions:[{name:'basicConstraints',cA:false},{name:'keyUsage',digitalSignature:true}]
  });
  return {keys:{key:cert.private,cert:cert.cert},pin:digest(new X509Certificate(cert.cert))};
}

// The shipping pairing loader creates its own temporary identity. Only its
// public fingerprint crosses into the broker mock, never the viewer key.
async function pairedViewer(hostPin,selected=false,windows=false) {
  const home=fs.realpathSync.native(fs.mkdtempSync(path.join(path.dirname(executable),'mock-pair-')));
  const dir=selected ? path.join(home,'Fixture · 选择') : home;
  const opts={dir,name:windows?'Test PC':'Test Mac',platform:windows?'win32':'darwin',winLoginViewer:windows,nativeVideo:true,lockScreen:true,
    independentDisplay:true,heartbeatMs:200,timeoutMs:3000};
  const pin=(await makePairing(opts)).id;
  fs.writeFileSync(path.join(dir,'trusted.json'),JSON.stringify({owner:pin,
    peers:[{id:hostPin,name:'Test Host',platform:'darwin'}]}),{flag:'wx',mode:0o600});
  if (selected) {
    // A disposable local home and a new selection. Exercise the app's exact
    // viewer-only loader and revocation hooks, without any native dialogs.
    const defaultDir=path.join(home,'Library','Application Support','Uni Remote');
    fs.mkdirSync(defaultDir,{recursive:true,mode:0o700});
    const store=createControllerProfile({home,defaultDir});
    store.set(dir,pin);
    const menu=controllerMenu({dir:defaultDir,defaultDir,store,options:{...opts,dir:defaultDir},
      app:{},win:{isDestroyed:()=>true},dialog:{},idle:()=>true,local:()=>false});
    const {pairing,valid}=await menu.start();
    assert(valid() && pairing.id===pin && pairing.trusted().length===1);
    assert(!fs.existsSync(path.join(defaultDir,'identity.json')));
    return {pin,pairing,valid,revoke:()=>store.clear()};
  }
  const pairing=await makePairing(opts);
  assert(pairing.id===pin && pairing.trusted().length===1);
  return {pin,pairing};
}

async function fixture(test,application=false) {
  const host=await identity();
  const viewer=application ? await pairedViewer(host.pin,application==='selected',application==='windows') : await identity();
  const unknown=application ? null : await identity();
  const child=spawn(executable,[],{stdio:['pipe','pipe','inherit','pipe']});
  const done=once(child,'exit');
  const markers=[];
  const sockets=[];
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>markers.push(line));
  child.stdin.on('error',()=>{});
  child.stdio[3].on('error',()=>{});
  child.stdin.end(JSON.stringify({owner:host.pin,peer:viewer.pin,platform:application==='windows'?'win32':'darwin',identity:JSON.stringify(host.keys)}));
  const ended=()=>child.exitCode!==null || !!child.signalCode;
  async function expect(marker,ms) {
    await until(()=>markers.length || ended(),'fixture '+marker,ms);
    assert.equal(markers.shift(),marker);
  }
  try {
    await until(()=>markers.length || ended(),'loopback listener');
    const portLine=markers.shift();
    if (!portLine || !/^PORT \d+$/.test(portLine)) throw Error('Loopback listener unavailable');
    const port=Number(portLine.slice(5));
    assert(Number.isInteger(port) && port>0 && port<65536);
    const base={host:'127.0.0.1',port,minVersion:'TLSv1.3',maxVersion:'TLSv1.3',
      rejectUnauthorized:false,...viewer.keys};
    async function receiveFrame(socket,{staged=false,fill=0x5a,sequence=1n}={}) {
      if (!staged) await expect('START');
      await until(()=>socket.readableLength>=104 || socket.closed,'fixture frame');
      const frame=socket.read(104);
      assert(frame && frame.length===104);
      assert.equal(frame.readUInt32LE(0),0x31565255);
      assert.equal(frame.readUInt32LE(4),1);
      assert.equal(frame.readBigUInt64LE(8),sequence);
      assert.equal(frame.readUInt32LE(60),32);
      assert.equal(frame.readBigUInt64LE(64),0n);
      assert(frame.subarray(72).equals(Buffer.alloc(32,fill)));
      const ack=Buffer.alloc(72);
      ack.writeUInt32LE(0x31565255,0);
      ack.writeUInt32LE(2,4);
      ack.writeBigUInt64LE(sequence,8);
      socket.write(ack.subarray(0,13));
      socket.write(ack.subarray(13));
      await expect('ACK');
    }
    async function dial(alpn,client=viewer) {
      const s=tls.connect({...base,...client.keys,ALPNProtocols:[alpn]});
      sockets.push(s);
      s.on('error',()=>{});
      await once(s,'secureConnect');
      assert.equal(s.remoteAddress,'127.0.0.1');
      assert.equal(s.getProtocol(),'TLSv1.3');
      assert.equal(s.alpnProtocol,alpn);
      assert(!s.isSessionReused() && digest(s.getPeerX509Certificate())===host.pin,'fixture host mismatch');
      return s;
    }
    async function control({client=viewer,known=true,display=true}={}) {
      const s=await dial(protocol,client);
      let closeError;
      s.once('error',error=>{closeError=error.code;});
      const q=[];
      let line='';
      s.setEncoding('utf8');
      s.on('data',text=>{
        line+=text;
        let end;
        while ((end=line.indexOf('\n'))!==-1) {
          const message=JSON.parse(line.slice(0,end));
          line=line.slice(end+1);
          if (message.type==='ping') s.write(encode({type:'pong'}));
          else q.push(message);
        }
      });
      const wire=encode({...hello,known,independentDisplay:display||undefined});
      // Exercise framing across application-level writes.
      s.write(wire.slice(0,9));
      s.write(wire.slice(9));
      const closed=async(ms)=>{
        const label=client!==viewer?'unknown identity':!known?'missing trust':'known session';
        await until(()=>s.closed,'control close for '+label,ms);
        assert.equal(q.length,0,'unexpected response or transition');
        assert.equal(line.length,0);
        return closeError;
      };
      const next=async()=>{
        await until(()=>q.length || s.closed,'control response');
        assert(q.length,'control connection ended without a response');
        return q.shift();
      };
      if (!known || client!==viewer) {
        await closed();
        if (!known) await expect('CANCELLED');
        return;
      }
      const peer=await next();
      assert.equal(peer.type,'hello');
      assert.equal(peer.platform,'darwin');
      assert.equal(peer.video,VIDEO_ALPN);
      for (const k of ['known','lockScreen','loginRequired','firstLogin','independentDisplay','near4k']) assert.equal(peer[k],true);
      const send=payload=>s.write(encode({type:'message',payload}));
      const barrier=async()=>{
        s.write(encode({type:'ping'}));
        assert.deepEqual(await next(),{type:'pong'});
      };
      const prepare=async(display=false,width=1920)=>{
        send({...start,...(display?{loginDisplay:true}:{})});
        assert.deepEqual(await next(),{type:'message',payload:{type:'videoReady',authentication:true,
          format:{width,height:1080,fps:30,kbps:40000,codec:'H265'}}});
        await expect(display?'PREPARE_DISPLAY':'PREPARE');
        await barrier();
        assert.equal(markers.length,0,'stream started before media proof');
      };
      const connectMedia=async()=>{
        // Use the shipping media client. It returns a socket only after the
        // new TLS connection has sent the exporter proof and received ACK 1.
        const session=Object.assign(new EventEmitter(),{ready:true,peerId:host.pin,nativeVideo:true});
        let socket,failed=false;
        session.close=()=>{failed=true;};
        mediaTransport(base,digest).attach(session,s,false);
        assert(session.openVideo(video=>{socket=video;sockets.push(video);}));
        await until(()=>socket || failed || s.closed,'media proof');
        assert(socket && !failed);
        return socket;
      };
      const open=async()=>{
        const socket=await connectMedia();
        await receiveFrame(socket);
        return socket;
      };
      return {send,next,barrier,closed,prepare,connectMedia,open,bye:()=>s.write(encode({type:'bye'}))};
    }
    await test({control,unknown,expect,dial,markers,ended,command:c=>child.stdio[3].write(c),
      pairing:viewer.pairing,hostPin:host.pin,port,receiveFrame,valid:viewer.valid,revoke:viewer.revoke,
      desktop:other=>desktopFixture(host,viewer.pin,port,other)});
    await expect('END',9000);
    const [code,signal]=await done;
    assert.equal(signal,null);
    assert.equal(code,0);
    assert.deepEqual(markers,[]);
  } finally {
    for (const s of sockets) s.destroy();
    lines.close();
    if (!ended()) child.kill('SIGTERM');
  }
}

function confirmLoginPreview(controller,state,id) {
  assert.equal(state.session.id,id);
  assert.equal(state.session.phase,'streaming');
  assert.equal(state.session.loginControl,false);
  // A visible preview alone cannot forward input. The first accepted event
  // in both controller scenarios below must still be RESET.
  controller.command(id,'input',move.event);
  controller.command(id,'confirmLoginSurface',null);
  assert.equal(state.session.loginControl,true);
}

async function applicationClient({pairing,hostPin,port,expect,command,receiveFrame,markers},windows=false) {
  const host='127.0.0.1';
  const state={enabled:false,addresses:[],devices:[{host,port,id:hostPin}],session:null,error:''};
  const events=[],phases=[];
  let receiver,stops=0;
  // No real endpoint, decoder, screen or keyboard. Test only the application
  // state machine and the encrypted wire up to the fixed marker packet.
  const controller=new Controller({state,pairing,isLocal:ip=>ip===host,canResume:()=>false,
    manualLoginConfirmation:true,
    update:()=>phases.push(state.session?.phase),emit:(type)=>events.push(type),
    onPair:()=>events.push('unexpected pairing'),onEnd(){},
    prepare(){throw Error('The observer cannot host');},
    native(options){
      receiver=options;
      return {loginVisible:()=>true,loginCanControl:()=>true,stop(){stops++;},input(){events.push('unexpected input timing');}};
    }});
  if (windows) {
    state.platform='win32';
    Object.assign(controller.native,{directTlsViewer:true,loginViewer:true});
  }
  const connect=()=>controller.connect(host,port,{width:3840,height:2160,fps:120,virtual:true});
  async function prompt() {
    connect();
    await until(()=>state.session?.phase==='login'||!state.session,'application login prompt');
    assert(state.session?.authentication && state.session.firstLogin);
    const link=controller.active.link;
    assert(link.loginRequired && link.firstLogin && link.trustedReconnect && link.peerId===hostPin);
    assert.deepEqual(events,[]);
    assert.deepEqual(markers,[]);
    return state.session.id;
  }
  try {
    const old=await prompt();
    controller.cancel(old);
    await expect('CANCELLED');
    const id=await prompt();
    assert.notEqual(id,old);
    controller.command(old,'openLogin');
    controller.command(id,'input',reset.event);
    controller.command(id,'openLogin');
    controller.command(id,'openLogin');
    await expect('PREPARE_4K120');
    await until(()=>receiver,'application media');
    assert(receiver.authentication && receiver.role==='viewer');
    assert.deepEqual(receiver.format,{width:1920,height:1080,fps:30,kbps:40000,codec:'H265'});
    await receiveFrame(receiver.socket);
    assert.equal(state.session.phase,'negotiating');
    controller.command(id,'input',move.event);
    receiver.onReady();
    confirmLoginPreview(controller,state,id);
    receiver.onSample({frames:1});
    controller.command(id,'input',reset.event);
    controller.command(id,'input',move.event);
    await expect('RESET');await expect('MOVE');
    assert.deepEqual(events,['begin']);
    pairing.forget(hostPin);
    await expect('CLOSED');
    await until(()=>!state.session && receiver.socket.closed,'application trust revocation');
    assert.equal(stops,1);
    assert.equal(pairing.trusted().length,0);
    connect();
    await expect('CANCELLED');
    await until(()=>!state.session,'forgotten peer');
    assert.deepEqual(events,['begin']);
    assert(!phases.includes('pairing'));
    command('R');await expect('REVOKED');
    console.log('PASS application pairing, Controller, consent, stale events, no metrics and viewer revocation');
  } finally {
    controller.stop();
  }
}

// The mock desktop starts after the broker stops serving, during cleanup. It reuses
// only its own synthetic certificate in the fresh build's private directory.
// The listener and both controller guards reject every non-loopback address.
async function desktopFixture(host,viewerPin,port,changedIdentity) {
  const dir=fs.mkdtempSync(path.join(path.dirname(executable),'mock-desktop-'));
  const peer=changedIdentity ? await identity() : host;
  const write=(name,obj)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(obj),{flag:'wx',mode:0o600});
  write('identity.json',peer.keys);
  write('trusted.json',{owner:peer.pin,peers:[{id:viewerPin,name:'Fixture viewer',platform:'darwin'}]});
  const pairing=await makePairing({dir,name:'Fixture desktop',platform:'darwin',nativeVideo:true,
    lockScreen:true,independentDisplay:true,heartbeatMs:200,timeoutMs:3000});
  const state={enabled:true,devices:[],addresses:[],session:null,error:''};
  const requests=[],inputs=[];
  const onlyLocal=ip=>ip==='127.0.0.1';
  const controller=new Controller({pairing,state,isLocal:onlyLocal,
    update(){},onPair(){},onEnd(){},emit(){},
    prepare(native,quality,authentication) {
      requests.push({native,quality,authentication});
      if (!native || authentication) throw Error('Unexpected session type');
      const bounds=quality.width===3520 ? {width:1760,height:990} : {width:1920,height:1080};
      return {display:{id:1,displayFrequency:120,scaleFactor:2,bounds},
        virtual:true,input:{handle(event){inputs.push(event.type);return true;},releaseAll(){return true;}}};
    },
    native({socket,onReady}) {
      // A small marker replaces codecs, screen capture and presentation.
      socket.write(Buffer.from([0x64,0x65,0x73,0x6b]));
      queueMicrotask(onReady);
      return {stop(){}};
    }});
  const server=await pairing.listen({host:'127.0.0.1',port,allowAddress:onlyLocal,
    onSession:(link,ip)=>controller.incoming(link,ip)});
  assert.equal(server.address().address,'127.0.0.1');
  return {state,requests,inputs,close:async()=>{
    controller.stop();
    await new Promise(resolve=>server.close(resolve));
  }};
}

async function handoff({pairing,hostPin,port,expect,command,receiveFrame,markers,ended,desktop,valid,revoke},outcome,nearFps=0) {
  const host='127.0.0.1';
  const quality=nearFps ? {width:3520,height:1980,fps:nearFps,virtual:true} :
    {width:3840,height:2160,fps:120,virtual:true};
  const state={enabled:false,addresses:[],devices:[{host,port,id:hostPin}],session:null,error:''};
  const dials=[],receivers=[],starts=[],phases=[];
  let service,stops=0,resumes=0;
  const dial=pairing.dial;
  pairing.dial=options=>{
    if (options.host!==host || options.port!==port || options.expectedId!==hostPin)
      throw Error('Unexpected handoff destination');
    const link=dial(options);
    dials.push(link);
    return link;
  };
  const controller=new Controller({state,pairing,isLocal:ip=>ip===host,...(valid && {canResume:valid}),
    manualLoginConfirmation:true,
    update:()=>phases.push(state.session?.phase),
    emit:(type,payload)=>{if(type==='begin') starts.push(payload.authentication===true);},
    onPair:()=>phases.push('pairing'),onEnd:(_role,flags)=>{if(flags?.resuming)resumes++;},
    prepare(){throw Error('Viewer only');},
    native(options) {
      receivers.push(options);
      return {loginVisible:()=>options.authentication===true,stop(){stops++;},input(){return 0;}};
    }});
  try {
    controller.connect(host,port,quality);
    await until(()=>state.session?.phase==='login','first login');
    const loginId=state.session.id;
    assert(state.session.firstLogin && state.session.authentication);
    assert.equal(dials[0].near4k,true);
    controller.command(loginId,'openLogin');
    await expect(nearFps ? 'PREPARE_NEAR'+nearFps : 'PREPARE_4K120');
    await until(()=>receivers.length===1,'login stream');
    const login=receivers[0];
    assert(login.authentication && login.role==='viewer');
    assert.deepEqual(login.format,{width:1920,height:1080,fps:30,kbps:40000,codec:'H265'});
    await receiveFrame(login.socket);
    login.onReady();
    confirmLoginPreview(controller,state,loginId);
    controller.command(loginId,'input',reset.event);
    await expect('RESET');

    command('G');await expect('GONE');
    await until(()=>login.socket.closed && state.session?.phase==='handoff','media teardown');
    assert.equal(stops,1);
    assert.equal(resumes,0);
    assert.equal(dials.length,1);
    assert.equal(dials[0].ready,true,'discarding obsolete video must preserve the signed control session');
    assert.equal(state.session.video,undefined);
    assert.equal(state.session.loginControl,undefined);
    // Only the fixture controller can supply this extra ownership signal.
    // The real console API is absent from this binary.
    command('O');await expect('OWNER');
    await until(()=>markers.includes('END') && resumes===1,'authenticated handoff');
    // Keep the port closed for one genuine TCP refusal, then start an
    // independent loopback desktop. No other address may be tried.
    await until(()=>dials[1]?.connectionRefused && controller.active?.waiting,'first desktop retry');
    assert(!ended(),'the broker must close the listener before leaving network cleanup to the OS');
    assert.equal(state.session.phase,'handoff');
    controller.command(loginId,'input',move.event);
    if (outcome==='cancel') {
      // The controller preserves cancellation by the original login ID
      // through refusal, even though the new connection has a fresh ID.
      controller.cancel(loginId);
      assert(!state.session && !controller.active);
      await wait(1050);
      assert.equal(dials.length,2);
      assert.deepEqual(starts,[true]);
      console.log('PASS cancellation by the original login ID survives a TCP refusal');
      return;
    }
    if (outcome==='forget' || outcome==='deselect') {
      if (outcome==='deselect') {
        assert(revoke());
        assert(!valid() && !pairing.trusted().length);
      } else pairing.forget(hostPin);
      await until(()=>!state.session,'viewer revoked during retry');
      assert.equal(dials.length,2);
      assert.deepEqual(starts,[true]);
      assert(!controller.active && state.error);
      console.log('PASS viewer revocation after refusal prevents redial',outcome);
      return;
    }
    service=await desktop(outcome==='changed');
    assert(!ended(),'the desktop should be able to bind while the retired broker is still alive');
    await until(()=>!state.session || receivers.length===2,'fresh desktop TLS',4500);
    assert(!phases.includes('pairing'));
    assert.equal(dials.length,3);
    if (outcome==='changed') {
      assert(!state.session && !controller.active && state.error);
      assert.deepEqual(service.requests,[]);
      assert.deepEqual(starts,[true]);
      assert.equal(receivers.length,1);
      console.log('PASS a different certificate after refusal cannot inherit the session');
      return;
    }
    const view=receivers[1];
    assert(!view.authentication && view.role==='viewer');
    assert(dials[2].trustedReconnect && !dials[2].loginRequired && dials[2].peerId===hostPin);
    if (nearFps) assert.equal(dials[2].near4k,true);
    assert.notEqual(view.socket,login.socket);
    assert.deepEqual(service.requests,[{native:true,quality,authentication:false}]);
    assert.deepEqual(starts,[true,false]);
    await until(()=>view.socket.readableLength>=4,'desktop marker');
    assert.deepEqual(view.socket.read(4),Buffer.from('desk'));
    view.onReady();
    await until(()=>service.state.session?.phase==='streaming','desktop ready');
    assert.equal(state.session.phase,'streaming');
    assert(!state.session.authentication && !state.session.firstLogin);
    assert.notEqual(state.session.id,loginId);
    assert.deepEqual(state.session.video,quality);
    controller.command(loginId,'input',move.event);
    controller.command(state.session.id,'input',reset.event);
    await until(()=>service.inputs.length,'fresh input receiver');
    assert.deepEqual(service.inputs,['reset']);
    console.log('PASS independent console signal, real TCP refusal, fresh pinned desktop and preserved quality',
      quality.width,quality.height,quality.fps,valid?'selected':'default');
  } finally {
    controller.stop();
    await service?.close();
  }
}

async function delayedStartup({control,command,expect,receiveFrame}) {
  async function staged() {
    command('T');await expect('DEFER_START');
    const session=await control();
    await session.prepare();
    // The normal media client has already consumed the one-byte TLS channel
    // acknowledgement. Nothing else is valid until the surface accepts.
    const video=await session.connectMedia();
    let received=0;
    const count=chunk=>{received+=chunk.length;};
    video.on('data',count);
    video.resume();
    await expect('FRAME_STAGED');
    const empty=()=>assert.equal(received+video.readableLength,0,'frame before surface authorization');
    const quiet=async()=>{
      await session.barrier();
      // Exercise both the broker's main dispatch queue and the TLS reader.
      await wait(75);
      await session.barrier();
      assert(!video.destroyed && !video.closed);
      empty();
    };
    await quiet();
    return {
      session,quiet,
      async allow(fill) {
        video.pause();
        video.off('data',count);
        empty();
        command('Y');await expect('START_YES');
        await receiveFrame(video,{staged:true,fill});
        session.send(confirmedWatching);
        session.send(reset);
        await expect('RESET');
        session.bye();
        await session.closed();await expect('CLOSED');
        await until(()=>video.closed,'allowed stream closed');
      },
      async blocked() {
        await session.closed();await expect('CLOSED');
        await until(()=>video.closed,'denied or cancelled media');
        empty();
      }
    };
  }

  const delayed=await staged();
  await delayed.allow(0x5a);
  console.log('PASS staged frame waits for affirmative startup and receives ACK');
  const denied=await staged();
  command('N');await expect('START_NO');
  await denied.blocked();
  console.log('PASS rejected startup closes both streams without a frame');
  for (const reply of ['Y','N']) {
    const old=await staged();
    old.session.bye();await old.blocked();
    const next=await staged();
    command(reply);await expect(reply==='Y'?'START_YES':'START_NO');
    await next.quiet();
    await next.allow(0xa5);
    console.log('PASS cancelled startup and stale '+(reply==='Y'?'acceptance':'refusal')+' cannot affect successor');
  }
  const revoked=await staged();
  command('V');await expect('REVOKED');await expect('START_YES');
  await revoked.blocked();
  console.log('PASS revocation overrides delayed affirmative startup before any media escapes');
}

// The anonymous XPC variant also sends one HEVC test card through the
// production relay. No capture API, display or system input is linked.
async function previewRoundTrip({control,expect,command},mode) {
  command(mode);await expect('PREVIEW');
  const session=await control();
  await session.prepare(false,mode==='W'?1920:1728);
  const video=await session.connectMedia();
  if (mode==='M') {
    let received=0;
    video.on('data',data=>{received+=data.length;});
    video.resume();
    await expect('PREVIEW_CHANGED');
    await session.closed();await expect('CLOSED');
    await until(()=>video.closed,'changed window closes preview');
    assert.equal(received+video.readableLength,0);
    command('R');await expect('REVOKED');
    console.log('PASS replacement between HEVC encode and first write releases no frame');
    return;
  }
  await expect('START');
  await until(()=>video.readableLength>=72 || video.closed,'synthetic HEVC header');
  const header=video.read(72);
  assert(header && header.readUInt32LE(0)===0x31565255 && header.readUInt32LE(4)===1);
  assert.equal(header.readBigUInt64LE(8),1n);
  assert.equal(header.readBigUInt64LE(64),0n);
  const size=header.readUInt32LE(60);
  assert(size>0 && size<=65536-72);
  await until(()=>video.readableLength>=size || video.closed,'synthetic HEVC frame');
  const body=video.read(size);
  assert(body && body.length===size);
  // The test-only parent pipe carries the exact received bytes to the
  // decoder. It rejects anything different from its own just-encoded frame.
  command(Buffer.concat([Buffer.from('F'),header,body]));
  await expect('PREVIEW_ONLY');
  const ack=Buffer.alloc(72);
  ack.writeUInt32LE(0x31565255,0);
  ack.writeUInt32LE(2,4);
  ack.writeBigUInt64LE(1n,8);
  video.write(ack);
  await expect('ACK');
  session.send(confirmedWatching);
  await session.barrier();
  session.send(move); // Only the mock surface receives this request.
  await expect('PREVIEW_BLOCKED');
  await until(()=>video.closed,'preview must not grant control');
  session.bye();await session.closed();await expect('CLOSED');
  command('R');await expect('REVOKED');
  console.log('PASS synthetic source, XPC fd, HEVC over pinned TLS, verified decode, no input',
    mode==='W'?'window only 1920x1080':'existing secondary 1728x1080');
}

async function run() {
  if (process.argv[3]==='--anonymous-xpc') {
    for (const mode of ['W','P','M']) await fixture(context=>previewRoundTrip(context,mode));
  }
  await fixture(async({control,expect,command,receiveFrame})=>{
    command('Q');await expect('NOTICE');
    const notice=await control();
    notice.send(start);await expect('PREPARE');
    assert.deepEqual(await notice.next(),{type:'message',payload:{type:'videoReady',
      authentication:true,systemNotice:true,format:{width:1920,height:1080,fps:30,kbps:40000,codec:'H265'}}});
    const socket=await notice.open();
    notice.send(confirmedWatching);
    for (const down of [true,false]) {
      notice.send({type:'input',event:{type:'button',button:0,down,x:.5,y:.4}});
      await expect(down?'PRESS':'RELEASE');
    }
    // Deliberately withhold the fresh keyframe's ACK. In-flight events
    // must neither reach the login field nor trigger a desktop handoff.
    notice.send(move);await expect('STALE_INPUT');
    notice.send({type:'input',event:{type:'key',code:'Tab',down:true}});
    await expect('STALE_INPUT');
    await notice.barrier();
    await receiveFrame(socket,{staged:true,fill:0x77,sequence:2n});
    for (const down of [true,false]) {
      notice.send({type:'input',event:{type:'button',button:0,down,x:.5,y:.9}});
      await expect(down?'PRESS':'RELEASE');
    }
    for (const down of [true,false]) {
      notice.send({type:'input',event:{type:'key',code:'Tab',down}});
      await expect(down?'TAB_DOWN':'TAB_UP');
    }
    notice.send(move);await expect('MOVE');
    command('I');await expect('DENY_INPUT');
    notice.send(move);await expect('INPUT_REFUSED');
    await until(()=>socket.closed,'notice stream closed');
    await notice.barrier();
    command('G');await expect('GONE');
    await notice.barrier();
    command('O');await expect('OWNER');
    assert.deepEqual(await notice.next(),{type:'message',payload:{type:'consoleReady'}});
    notice.send({type:'consoleConfirmed'});
    // Keep the client write side open so a server FIN cannot pass as a reset.
    assert.equal(await notice.closed(),'ECONNRESET','discard the acknowledged login connection');
    console.log('PASS notice dismissal keeps both links, fences input until fresh ACK, then allows login and verified handoff');
  });
  await fixture(delayedStartup);
  await fixture(applicationClient,true);
  await fixture(ctx=>applicationClient(ctx,true),'windows');
  for (const outcome of ['resume','changed','cancel','forget'])
    await fixture(ctx=>handoff(ctx,outcome),true);
  for (const fps of [60,120]) await fixture(ctx=>handoff(ctx,'resume',fps),true);
  for (const outcome of ['resume','changed','deselect'])
    await fixture(ctx=>handoff(ctx,outcome),'selected');
  await fixture(async({control,unknown,expect,dial,markers,command})=>{
    await control({client:unknown});
    console.log('PASS reject unknown client');
    await control({known:false});
    console.log('PASS reject missing peer trust');
    const first=await control();
    await first.barrier();
    assert.deepEqual(markers,[],'await explicit start');
    const duplicate=await dial(protocol);
    duplicate.on('data',()=>assert.fail('second control connection admitted'));
    duplicate.write(encode(hello));
    await until(()=>duplicate.closed,'second controller');
    await first.barrier();
    first.bye();
    assert.equal(await first.closed(),'ECONNRESET','a cancelled attempt must also release the login port');
    await expect('CANCELLED');
    console.log('PASS only opted-in pinned peer, firstLogin consent, cancellation');
    for (const invalid of [{authentication:false},{stats:true},{settings:{...start.settings,virtual:true}},
      {settings:{...start.settings,fps:60}}, {loginDisplay:true},
      {loginDisplay:true,loginMode:9},{loginDisplay:true,loginMode:10}]) {
      const c=await control({display:false});
      c.send({...start,...invalid});
      await c.closed();await expect('CANCELLED');
    }
    console.log('PASS reject ordinary desktop, diagnostics and unauthorized display');
    for (const invalid of [{loginMode:10},{loginDisplay:true,loginMode:11},
      {loginDisplay:true,loginMode:4294967306},{loginDisplay:true,loginMode:10,stats:true},
      {loginDisplay:true,loginMode:9,settings:{width:3520,height:1980,fps:60}}]) {
      const c=await control();
      c.send({...start,...invalid});
      await c.closed();await expect('CANCELLED');
    }
    console.log('PASS reject unapproved, oversized or malformed near-4K login mode');
    const standby=async()=>{
      const c=await control();
      c.send({...start,loginDisplay:true,loginMode:7});
      await expect('SLEEPING');
      const reply=await c.next();
      assert.equal(reply.type,'message');
      assert.equal(reply.payload.type,'wakeRequired');
      assert.match(reply.payload.token,/^[a-f0-9-]{36}$/);
      await c.barrier();
      assert.deepEqual(markers,[],'must wait for the operator');
      return [c,reply.payload.token];
    };
    const [cancelled,previous]=await standby();
    cancelled.bye();await cancelled.closed();await expect('CANCELLED');
    for (const token of [previous,'bad token',previous.toUpperCase(),true]) {
      const [other]=await standby();
      other.send({type:'wakeConfirmed',token});
      await other.closed();await expect('CANCELLED');
    }
    const [confirmed,token]=await standby();
    confirmed.send({type:'wakeConfirmed',token});
    await expect('WAKE_APPROVED');await expect('PREPARE_DISPLAY');
    assert.equal((await confirmed.next()).payload.type,'videoReady');
    confirmed.send({type:'wakeConfirmed',token});
    await confirmed.closed();await expect('CLOSED');
    console.log('PASS wake requires a fresh one-shot challenge on the same control link');
    command('D');await expect('DENY_PREPARE');
    const denied=await control();
    denied.send(start);
    await expect('REFUSED');
    assert.deepEqual(await denied.next(),{type:'message',payload:{type:'failure',
      message:'Could not verify a usable macOS login window; connection stopped.'}});
    await denied.closed();await expect('CANCELLED');
    const again=await control();
    await again.prepare();
    const held=await again.open();
    again.send(confirmedWatching);await again.barrier();
    command('I');await expect('DENY_INPUT');
    again.send(reset);
    await expect('INPUT_REFUSED');
    await until(()=>held.closed,'lost input privilege stops the stream');
    again.send(move);await again.barrier();
    assert.equal(markers.length,0,'no input after permission failure');
    assert.deepEqual(await again.next(),{type:'message',payload:{type:'failure',
      message:'System state changed. Please reconnect.'}});
    await again.closed();await expect('CLOSED');
    console.log('PASS input refusal stops media and ends a stalled handoff even with live control');
    command('H');await expect('DEFER');
    const delayed=await control();
    delayed.send(start);await expect('PREPARE');
    delayed.bye();await delayed.closed();await expect('CLOSED');
    const next=await control();
    command('L');await expect('FINISHED');
    await next.barrier(); // A stale videoReady here would cross into the new session.
    next.bye();await next.closed();await expect('CANCELLED');
    console.log('PASS late preparation cannot affect a successor');
    const bad=await control();
    await bad.prepare();
    const wrong=await dial(VIDEO_ALPN);
    wrong.write(Buffer.alloc(32));
    await bad.closed();await expect('CLOSED');
    await until(()=>wrong.closed,'invalid media proof');
    console.log('PASS reject invalid media proof before starting');
    const early=await control();
    await early.prepare();
    await early.open();
    early.send(reset);
    await early.closed();await expect('CLOSED');
    console.log('PASS no input before watching');
    const legacy=await control();
    await legacy.prepare();
    const preview=await legacy.open();
    legacy.send({type:'watching'});
    await legacy.closed();await expect('CLOSED');
    await until(()=>preview.closed,'unconfirmed login preview');
    console.log('PASS legacy watching cannot confirm a login surface');
    const c=await control();
    await c.prepare(true);
    const media=await c.open();
    c.send(confirmedWatching);
    c.send(move);c.send(reset);
    await expect('MOVE');await expect('RESET');
    c.bye();await c.closed();await expect('CLOSED');
    await until(()=>media.closed,'cancelled media');
    console.log('PASS media proof, synthetic frame and ACK, mock move/reset, cancel and reconnect');
    const last=await control();
    await last.prepare();
    const active=await last.open();
    last.send(confirmedWatching);await last.barrier();
    command('R');await expect('REVOKED');
    last.send(reset);
    await last.closed();await expect('CLOSED');
    await until(()=>active.closed,'revoked media');
    console.log('PASS revocation ends control and media, late input rejected');
  });

  await fixture(async({control,expect,command})=>{
    const c=await control();
    await c.prepare();
    command('R');await expect('REVOKED');
    await c.closed();await expect('CLOSED');
    console.log('PASS idle revocation before media proof');
  });
  await fixture(async({control,expect,command})=>{
    const c=await control();
    await c.prepare();
    const video=await c.open();
    command('O');await expect('OWNER');
    // Neither the console signal nor a window loss qualifies a session
    // which never reached the viewer-confirmed watching phase.
    command('G');await expect('GONE');
    await c.closed();
    await until(()=>video.closed,'early surface teardown');
    console.log('PASS no handoff before viewer readiness');
  });
  await fixture(async({control,expect,command})=>{
    const c=await control();
    await c.prepare();
    const video=await c.open();
    c.send(confirmedWatching);await c.barrier();
    command('G');await expect('GONE');
    await until(()=>video.closed,'pending transition teardown');
    command('X');await expect('REVOKED');
    await c.closed();
    console.log('PASS revocation overrides a simultaneous console signal');
  });
  await fixture(async({control,expect,command})=>{
    const c=await control();
    await c.prepare();
    const video=await c.open();
    c.send(confirmedWatching);await c.barrier();
    command('G');await expect('GONE');
    await until(()=>video.closed,'surface teardown');
    // With no independent ownership signal, a disappearing surface cannot
    // yield consoleReady, even while control heartbeats keep arriving.
    await c.barrier(); // A stalled desktop cannot infer a successful sign-in.
    c.bye();
    await c.closed();
    console.log('PASS surface loss cannot authorize a desktop, operator can cancel');
  });
}
run().catch(e=>{console.error('Broker fixture failed',e.message);process.exitCode=1;});
