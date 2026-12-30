'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {setTimeout:wait}=require('node:timers/promises');
const {makePairing}=require('../src/main/pairing.cjs');
const {Controller}=require('../src/main/session.cjs');
const {isLoginSocket,attachLoginMedia}=require('../src/main/win-login-media.cjs');

const addr='127.0.0.1';
const settings={width:2560,height:1600,fps:60,virtual:true};
const motion={type:'move',x:0.35,y:0.67};
const picture=Buffer.alloc(85431,7),response=Buffer.alloc(72,63);
async function until(check,what,endpoints){
  for(let n=0;n<500;n++){if(check())return;await wait(6);}
  assert.fail(what+'  '+endpoints.map(e=>e.state.error||e.state.session?.phase).join(' / '));
}

// Real mutual TLS, control messages, exporter proof and Windows login relay.
// The two native endpoint doubles only exchange constants. Neither side
// observes a real desktop or generates system input.
for (const [viewer,host] of [['win32','win32'],['darwin','win32'],['win32','darwin']])
test(viewer+' to '+host+' lock verifies a fresh preview, gates input and restores the selected desktop',
  {timeout:17500},async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'uni-auth-')),sides=[];
    const frames=[],acks=[],input=[],requests=[],confirmations=[];
    let server,locked=false;
    t.after(async()=>{
      for(const c of sides)c.stop();
      if(server)await new Promise(done=>server.close(done));
      fs.rmSync(dir,{recursive:true,force:true});
    });
    async function endpoint(role,platform) {
      const sharing=role==='host',windows=platform==='win32';
      const pairing=await makePairing({dir:path.join(dir,role),name:role,platform,
        lockScreen:true,nativeVideo:true,independentDisplay:true,displayRecovery:true,
        hostLockScreen:sharing,winLoginHost:sharing && windows,winLoginViewer:!sharing && windows,timeoutMs:3500});
      const state={enabled:true,devices:[],platform};
      const native=Object.assign(options=>{
        assert.equal(role,options.role);
        if (!options.authentication) {
          assert.ok(options.directTls);
          queueMicrotask(options.onReady);
          return {directPort:sharing?53900:undefined,stop(){}};
        }
        assert.ok(isLoginSocket(options.socket));
        assert.equal(options.directTls,undefined);
        assert.equal(options.audio,undefined);
        const receive=bytes=>{
          const parts=sharing?acks:frames;
          parts.push(Buffer.from(bytes));
          if (!sharing && Buffer.concat(parts).length===picture.length) queueMicrotask(options.onReady);
          return bytes.length;
        };
        let sent=false;
        const send=out=>{
          if (sent || (!sharing && Buffer.concat(frames).length!==picture.length)) return 0;
          sent=true;
          if (sharing) queueMicrotask(options.onReady);
          return (sharing?picture:response).copy(out);
        };
        const relay=attachLoginMedia(options.socket,receive,send,()=>{},sharing);
        return {
          loginVisible:()=>true,loginCanControl:()=>true,
          confirmLoginSurface(){confirmations.push(role);return true;},
          stop(){relay.stop();options.socket.destroy();}
        };
      },{loginHost:sharing && windows,loginViewer:!sharing && windows,directTlsHost:sharing,directTlsViewer:!sharing});
      const ctl=new Controller({state,pairing,native,isLocal:ip=>ip===addr,manualLoginConfirmation:true,
        update(){},emit(){},onPair(){},onEnd(){},async prepare(_,quality,login,virtual,mode){
          assert.ok(sharing);
          requests.push({quality,login,virtual,mode});
          return {display:{id:login && !windows?0:9,bounds:{x:0,y:0,width:2560,height:1600},displayFrequency:60,scaleFactor:1},
            virtual:!!quality.virtual,input:{releaseAll(){return true;},handle(event){input.push(event);return true;}}};
        }});
      sides.push(ctl);
      return ctl;
    }
    const source=await endpoint('host',host),client=await endpoint('viewer',viewer);
    server=await source.pairing.listen({host:addr,port:0,isLocked:()=>locked,allowAddress:ip=>ip===addr,
      onSession:(link,ip)=>source.incoming(link,ip)});
    const connect=()=>client.connect(addr,server.address().port,settings);
    const both=p=>until(()=>sides.every(c=>c.state.session?.phase===p),String(p),sides);
    connect();await both('pairing');
    for(const c of sides)c.command(c.state.session.id,'approve',true);
    await both('streaming');
    client.stop();await both(undefined);
    locked=true;
    connect();await both('login');
    const id=client.state.session.id;
    assert.equal(!!client.state.session.windowsLock,host==='win32');
    assert.equal(frames.length,0);
    client.command(id,'openLogin',null);
    await until(()=>client.state.session?.phase==='streaming' && acks.length>0,'verified preview',sides);
    assert.deepEqual(Buffer.concat(frames),picture);
    assert.deepEqual(Buffer.concat(acks),response);
    assert.equal(source.state.session.phase,'negotiating');
    assert.equal(client.state.session.loginControl,false);
    client.command(id,'input',motion);
    client.command(id,'confirmLoginSurface',null);
    await both('streaming');
    assert.deepEqual(confirmations,['host']);
    assert.deepEqual(input,[]);
    client.command(id,'input',motion);
    await until(()=>input.length>0,'mock input',sides);
    assert.deepEqual(input,[motion]);
    locked=false;
    source.consoleReady();
    await both('streaming');
    assert.notEqual(client.state.session.id,id);
    assert.ok(!client.state.session.authentication && client.active.link.trustedReconnect);
    assert.deepEqual(requests.map(r=>r.login),[false,true,false]);
    assert.deepEqual(requests[2].quality,settings);
    client.command(id,'input',motion);
    await wait(20);
    assert.deepEqual(input,[motion]);
  });
