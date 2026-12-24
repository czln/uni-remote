'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const tls=require('node:tls');
const {makePairing}=require('../src/main/pairing.cjs');

const host='127.0.0.1', features={platform:'darwin',nativeVideo:true,independentDisplay:true,
  lockScreen:true,displayHints:true,timeoutMs:1200};
const invalid='无法核实已有主控资料，请重新选择原来的配对资料。';
const readOnly='这些主控资料只能连接双方已记住的设备。';
const hello={type:'hello',known:true,name:'测试主机',platform:'darwin',video:'uni-remote/video-2',
  independentDisplay:true,lockScreen:true,loginRequired:true,firstLogin:true};

// Every key and pin below belongs to a disposable test directory.
async function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'uni-readonly-pair-'));
  const sockets=new Set(),servers=[],links=[];
  t.after(async()=>{
    for (const link of links) link.close();
    for (const socket of sockets) socket.destroy();
    for (const s of servers) if (s.listening) await new Promise(resolve=>s.close(resolve));
    fs.rmSync(root,{recursive:true,force:true});
  });
  async function seed(name) {
    const dir=path.join(root,name);
    const {id}=await makePairing({...features,dir,name});
    return {dir,peer:{id,name,platform:'darwin'},credentials:JSON.parse(fs.readFileSync(path.join(dir,'identity.json')))};
  }
  const a=await seed('主控'),b=await seed('主机'),c=await seed('其他');
  const state={check:()=>true};
  const profile={credentials:a.credentials,saved:{owner:a.peer.id,peers:[b.peer]},valid:()=>state.check()};
  const viewer=()=>makePairing({...features,name:a.peer.name,viewerProfile:profile});
  async function server(identity,accept) {
    const listener=tls.createServer({...identity.credentials,minVersion:'TLSv1.3',maxVersion:'TLSv1.3',
      ALPNProtocols:['uni-remote/1'],requestCert:true,rejectUnauthorized:false},socket=>{
      sockets.add(socket);
      socket.once('close',()=>sockets.delete(socket));
      socket.on('error',()=>socket.destroy());
      accept(socket);
    });
    listener.listen({host,port:0});
    servers.push(listener);
    await once(listener,'listening');
    return listener.address().port;
  }
  async function pairedHost(locked=false) {
    fs.writeFileSync(path.join(b.dir,'trusted.json'),JSON.stringify({owner:b.peer.id,peers:[a.peer]}),{mode:0o600});
    const receiver=await makePairing({...features,name:b.peer.name,dir:b.dir});
    const ready=Promise.withResolvers();
    const listener=await receiver.listen({host,port:0,isLocked:()=>locked,allowAddress:ip=>ip===host,
      onSession(link) {
        links.push(link);
        link.on('pair',()=>assert.fail('unexpected new pairing'));
        link.once('ready',()=>ready.resolve(link));
      }});
    servers.push(listener);
    return {port:listener.address().port,ready:ready.promise,receiver};
  }
  return {root,a,b,c,state,profile,viewer,server,pairedHost};
}

function rejectPairing(link) {
  link.on('pair',()=>assert.fail('read-only pairing prompt'));
  link.on('ready',()=>assert.fail('untrusted session became ready'));
  return once(link,'close').then(([reason])=>reason);
}

test('an explicit viewer snapshot never creates, reads or updates a normal profile',async t=>{
  const {root,a,b,profile}=await fixture(t);
  const dir=path.join(root,'absent');
  const calls=[];
  for (const op of ['mkdirSync','readFileSync','writeFileSync','renameSync','rmSync']) {
    t.mock.method(fs,op,()=>{calls.push(op);throw Error('no profile I/O');});
  }
  try {
    const viewer=await makePairing({...features,dir,name:a.peer.name,viewerProfile:profile});
    assert.equal(viewer.id,a.peer.id);
    assert.deepEqual(viewer.trusted(),[b.peer]);
    assert.throws(()=>viewer.forget(b.peer.id),{message:readOnly});
    await assert.rejects(viewer.listen(),{message:readOnly});
    assert.deepEqual(viewer.trusted(),[b.peer]);
    assert.throws(()=>{viewer.trusted()[0].name='替换';},TypeError);
    profile.saved.peers.length=0;
    assert.deepEqual(viewer.trusted(),[b.peer]);
  } finally {t.mock.restoreAll();}
  assert.deepEqual(calls,[]);
  assert.equal(fs.existsSync(dir),false);
});

test('malformed, owner-mismatched and stale snapshots fail closed without parser details or fallback',async t=>{
  const {root,a,b,c,profile}=await fixture(t);
  const dir=path.join(root,'absent');
  const {credentials,saved}=profile;
  const failures=[undefined,null,0,false,[],{},
    {...profile,valid:null},{...profile,valid:()=>false},{...profile,valid:()=>1},
    {...profile,valid:()=>{throw Error('PRIVATE_FIXTURE_SENTINEL');}},
    {...profile,credentials:null},
    {...profile,credentials:{...credentials,cert:'PRIVATE_FIXTURE_SENTINEL'}},
    {...profile,credentials:{...credentials,cert:credentials.cert+c.credentials.cert}},
    {...profile,credentials:{...credentials,key:b.credentials.key}},
    {...profile,credentials:{...credentials,key:credentials.key+c.credentials.key}},
    {...profile,saved:null},{...profile,saved:{...saved,owner:c.peer.id}},
    {...profile,saved:{...saved,other:true}},
    ...[[],null,[a.peer],[b.peer,b.peer],[b.peer,null],[b.peer,{...c.peer,id:[c.peer.id]}],
      [{...b.peer,id:'A'.repeat(64)}],[{...b.peer,id:'a'.repeat(65)}],[{...b.peer,id:'g'.repeat(64)}],
      [{...b.peer,name:'\n'}],[{...b.peer,platform:'unknown'}],[{...b.peer,extra:true}]]
      .map(peers=>({...profile,saved:{...saved,peers}}))];
  for (const viewerProfile of failures)
    await assert.rejects(makePairing({...features,dir,name:'主控',viewerProfile}),{message:invalid});
  assert.equal(fs.existsSync(dir),false);
});

test('invalid discovery IDs and invalidated profiles cannot initiate any transport',async t=>{
  const {viewer,state,c,b}=await fixture(t);
  const v=await viewer();
  const dial=t.mock.method(tls,'connect',()=>assert.fail('no TCP connection permitted'));
  for (const expectedId of [c.peer.id,null,'',false,[b.peer.id],b.peer.id+' '])
    assert.throws(()=>v.dial({host,port:1,expectedId}),{message:readOnly});
  state.check=()=>{throw Error('PRIVATE_FIXTURE_SENTINEL');};
  assert.throws(()=>v.dial({host,port:1}),{message:invalid});
  state.check=()=>true;
  assert.deepEqual(v.trusted(),[]);
  assert.throws(()=>v.dial({host,port:1,expectedId:b.peer.id}),{message:invalid});
  assert.equal(dial.mock.callCount(),0);
});

test('TLS checks actual pin and discovery identity before any application hello', {timeout:5000},async t=>{
  const {viewer,b,c,server,profile}=await fixture(t);
  let bytes=0;
  const port=await server(c,s=>s.on('data',chunk=>{bytes+=chunk.length;}));
  // No discovery information on manual IP entry.
  const unknown=(await viewer()).dial({host,port});
  assert.equal(await rejectPairing(unknown),readOnly);
  assert.equal(unknown.peer,null);
  // A known TLS identity is still wrong when discovery specified another pin.
  profile.saved.peers.push(c.peer);
  const other=(await viewer()).dial({host,port,expectedId:b.peer.id});
  assert.match(await rejectPairing(other),/身份/);
  assert.equal(bytes,0);
});

test('a forgotten controller cannot fall back to pairing after a pinned TLS connection', {timeout:5000},async t=>{
  const {viewer,b,server}=await fixture(t);
  for (const loginRequired of [false,true]) {
    const port=await server(b,s=>s.once('data',()=>{
      s.write(JSON.stringify({type:'hello',known:false,name:'主机',platform:'darwin',loginRequired})+'\n');
    }));
    const link=(await viewer()).dial({host,port});
    assert.equal(await rejectPairing(link),readOnly);
    assert.equal(link.approve(true),false);
    assert.equal(link.peer,null);
  }
});

test('a changed profile aborts before the viewer hello and before receiving login authorization', {timeout:5000},async t=>{
  const {viewer,state,b,server}=await fixture(t);
  let bytes=0;
  const port=await server(b,s=>s.once('data',chunk=>{
    bytes+=chunk.length;
    state.check=()=>false;
    s.write(JSON.stringify(hello)+'\n');
  }));
  const first=(await viewer()).dial({host,port});
  state.check=()=>false;
  assert.equal(await rejectPairing(first),invalid);
  assert.equal(bytes,0);
  state.check=()=>true;
  const second=(await viewer()).dial({host,port});
  assert.equal(await rejectPairing(second),invalid);
  assert.ok(bytes>0);
  assert.equal(second.trustedReconnect,false);
  assert.equal(second.loginRequired,false);
  assert.equal(second.peer,null);
});

test('existing pins support normal and locked reconnect, bound media and remote revocation', {timeout:6000},async t=>{
  const {viewer,a,b,pairedHost}=await fixture(t);
  const v=await viewer();
  for (const locked of [false,true]) {
    const {port,ready,receiver}=await pairedHost(locked);
    const out=v.dial({host,port,expectedId:b.peer.id});
    out.on('pair',()=>assert.fail('unexpected new pairing'));
    const [inbound]=await Promise.all([ready,once(out,'ready')]);
    assert.equal(out.trustedReconnect,true);
    assert.equal(out.loginRequired,locked);
    assert.equal(out.displayHints,locked);
    assert.equal(out.approve(true),false);
    const [upload,download]=await Promise.all([inbound,out].map(link=>
      new Promise(resolve=>assert.ok(link.openVideo(resolve)))));
    const packet=once(download,'data');
    upload.write('sample');
    assert.equal((await packet)[0].toString(),'sample');
    const closed=Promise.all([once(upload,'close'),once(download,'close'),once(out,'close')]);
    assert.ok(receiver.forget(a.peer.id));
    await closed;
    assert.equal(out.ready,false);
  }
});

test('the first-login hello is accepted only for a current profile and media checks it again', {timeout:5000},async t=>{
  const {viewer,b,server,state}=await fixture(t);
  const port=await server(b,s=>s.once('data',()=>s.write(JSON.stringify(hello)+'\n')));
  const v=await viewer();
  const link=v.dial({host,port});
  await once(link,'ready');
  assert.ok(link.firstLogin && link.loginRequired && link.trustedReconnect && link.nativeVideo);
  state.check=()=>false;
  assert.equal(link.openVideo(()=>assert.fail('invalid profile opened media')),false);
  state.check=()=>true;
  assert.equal(link.openVideo(()=>assert.fail('invalid profile resumed media')),false);
  link.close();
});

test('the second TLS handshake cannot publish media after a mid-flight profile change', {timeout:5000},async t=>{
  const {viewer,state,pairedHost}=await fixture(t);
  const {port,ready}=await pairedHost();
  const v=await viewer();
  const link=v.dial({host,port});
  const [receiver]=await Promise.all([ready,once(link,'ready')]);
  const closed=once(link,'close');
  assert.ok(receiver.openVideo(()=>assert.fail('media proof sent after invalidation')));
  assert.ok(link.openVideo(()=>assert.fail('media delivered after invalidation')));
  // TLS connect has started, but neither side has had a chance to exchange
  // credentials or a media proof on the second socket.
  state.check=()=>false;
  await closed;
  assert.equal(link.ready,false);
  state.check=()=>true;
  assert.deepEqual(v.trusted(),[]);
});
