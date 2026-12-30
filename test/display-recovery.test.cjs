'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const {makePairing}=require('../src/main/pairing.cjs');
const {Controller}=require('../src/main/session.cjs');

const address='127.0.0.1';
const quality={width:1920,height:1080,fps:60,virtual:true};
async function until(check,label){
  for (let i=0;i<300;i++) {if (check()) return;await wait(10);}
  assert.fail('Did not reach '+label);
}

// Real TLS control and media handshake, with in-memory geometry and codecs.
// A reset must work for one-time approvals without silently saving new pins.
for (const direct of [false,true]) test('rebuild a display without re-pairing or retaining stale input, direct='+direct,
  {timeout:15000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'uni-layout-'));
  const source=[],viewer=[],inputs=[],freezes=[],decisions=[],leases=[],ends=[];
  let server,host,client,needsWake=false,changedDuringInput=false;
  t.after(async()=>{
    client?.stop();host?.stop();
    if(server)await new Promise(r=>server.close(r));
    fs.rmSync(root,{recursive:true,force:true});
  });
  async function side(name){
    const pairing=await makePairing({dir:path.join(root,name),name,platform:'darwin',nativeVideo:true,
      independentDisplay:true,displayRecovery:true,timeoutMs:2500});
    const state={platform:'darwin',devices:[],enabled:true};
    const native=Object.assign(options=>{
      const host=options.role==='host';
      (host?source:viewer).push(options);
      if (direct) {
        assert.ok(options.directTls);
        queueMicrotask(options.onReady);
      } else if (host) {
        options.socket.write(Buffer.from([7]));
        queueMicrotask(options.onReady);
      } else options.socket.once('data',options.onReady);
      return {directPort:direct && host?55000:undefined,stop(){options.socket?.destroy();}};
    },{directTlsViewer:direct,directTlsHost:direct});
    const controller=new Controller({pairing,state,native,isLocal:ip=>ip===address,update(){},emit(){},onPair(){},
      onEnd:(role,opts)=>ends.push([role,opts?.resuming===true]),
      async prepare(_,settings,login){
        assert.equal(login,false);
        assert.deepEqual(settings,quality);
        const n=leases.length;
        leases.push(n);
        if (needsWake) {
          const answer=await controller.active.askWake();
          decisions.push(answer);
          if (!answer) throw Error('No wake permission');
        }
        return {display:{id:10+n,bounds:{x:n*1920,y:0,width:1920,height:1080},scaleFactor:1,displayFrequency:60},
          displayChanged:()=>changedDuringInput,
          input:{handle(){if (changedDuringInput) throw Error('display changed');inputs.push(n);return true;},releaseAll(){return true;},freeze(){freezes.push(n);}},virtual:true};
      }});
    return controller;
  }
  host=await side('host');
  client=await side('viewer');
  server=await host.pairing.listen({host:address,port:0,allowAddress:ip=>ip===address,
    onSession:(link,ip)=>host.incoming(link,ip)});
  client.connect(address,server.address().port,quality);
  const both=p=>[host,client].every(s=>s.state.session?.phase===p);
  await until(()=>both('pairing'),'code');
  for (const s of [host,client]) s.command(s.state.session.id,'approve',false);
  await until(()=>both('streaming'),'initial stream');
  const original=client.active.link;
  const press=id=>client.command(id,'input',{type:'move',x:0.1,y:0.4});
  for(let n=1;n<=3;n++) {
    const oldId=client.state.session.id;
    if (n===2) viewer.at(-1).onError(Object.assign(Error('media closed'),{nativeStatus:-1}));
    else if (n===3) {
      changedDuringInput=true;
      press(oldId);
    } else assert.equal(host.recoverDisplay(),true);
    await until(()=>both('streaming') && client.state.session.id!==oldId,'display '+n);
    changedDuringInput=false;
    assert.equal(client.active.link,original);
    assert.equal(original.listenerCount('message'),1);
    assert.equal(original.listenerCount('desktopMediaEnded'),1);
    assert.equal(host.pairing.trusted().length,0);
    assert.equal(source.at(-1).displayId,10+n);
    if(direct){
      assert.deepEqual(source[n].directTls.proof,viewer[n].directTls.proof);
      assert.notDeepEqual(source[n-1].directTls.proof,viewer[n].directTls.proof);
    }
    press(oldId);
    viewer[n-1].onError(Error('stale callback'));
    press(client.state.session.id);
    await until(()=>inputs.length===n,'valid new target');
    assert.equal(inputs.at(-1),n);
  }
  assert.deepEqual(freezes,[0,1,2]);
  assert.equal(ends.length,6);
  needsWake=true;
  assert.ok(host.recoverDisplay());
  await until(()=>client.state.session?.phase==='wake','wake question');
  assert.deepEqual(decisions,[]);
  const id=client.state.session.id;
  client.command('stale','wakeDisplay',null);
  client.command(id,'wakeDisplay',true);
  await wait(20);
  assert.deepEqual(decisions,[]);
  client.command(id,'wakeDisplay',null);
  await until(()=>both('streaming'),'authorized wake');
  assert.deepEqual(decisions,[true]);
  host.recoverDisplay();
  await until(()=>client.state.session?.phase==='wake','second wake question');
  client.stop();
  await until(()=>decisions.length===2 && !host.active,'cancel');
  assert.deepEqual(decisions,[true,false]);
});
