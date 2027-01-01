'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { makePairing } = require('../src/main/pairing.cjs');

const host = '127.0.0.1';

test('local network privacy is diagnosed only on the failed path and never authorizes an automatic retry',async t=>{
  let socket, answer, denied=0, attempts=0, probes=0;
  const {a,b}=await setup(t,{
    localPath(ip,port) {
      probes++;
      assert.equal(ip,host);
      assert.equal(port,49762);
      return answer();
    },
    onLocalNetworkDenied() {denied++;}
  });
  t.mock.method(tls,'connect',()=>{
    attempts++;
    socket=new (require('node:events').EventEmitter)();
    socket.setNoDelay=()=>{};
    socket.destroy=()=>{};
    return socket;
  });
  function fail(sender=a,code='EHOSTUNREACH') {
    const link=sender.dial({host,port:49762});
    const closed=once(link,'close');
    socket.emit('error',{code,syscall:'connect'});
    socket.emit('close');
    return {link,closed};
  }
  answer=()=>2;
  assert.match((await fail().closed)[0],/macOS 阻止.*本地网络/);
  assert.equal(denied,1);
  assert.equal(attempts,1);
  await fail(b).closed;
  await fail(a,'ECONNREFUSED').closed;
  assert.equal(probes,1);
  answer=()=>3;
  assert.match((await fail().closed)[0],/VPN/);
  answer=()=>1;
  assert.match((await fail().closed)[0],/路径可用/);
  answer=()=>{throw Error('PRIVATE');};
  const [fallback]=await fail().closed;
  assert.match(fallback,/EHOSTUNREACH/);
  assert.doesNotMatch(fallback,/PRIVATE|阻止/);
  let resolve;
  answer=()=>new Promise(done=>{resolve=done;});
  const pending=fail();
  await Promise.resolve();
  pending.link.close('cancelled');
  resolve(2);
  assert.deepEqual(await pending.closed,['cancelled']);
  await wait(5);
  assert.equal(denied,1);
  assert.equal(attempts,7);
});

test('dial reports only the local connection stage and an allowlisted explanation',async t=>{
  const {a,b}=await setup(t);
  let socket;
  t.mock.method(tls,'connect',()=>{
    socket=new (require('node:events').EventEmitter)();
    socket.setNoDelay=()=>{};
    socket.destroy=()=>{};
    return socket;
  });
  async function failure(sender,code,connected=false,syscall='connect') {
    const link=sender.dial({host,port:49762});
    const closed=once(link,'close');
    if (connected) socket.emit('connect');
    socket.emit('error',Object.assign(Error('PRIVATE-ADDRESS'),{code,syscall}));
    const [reason]=await closed;
    assert.doesNotMatch(reason,/PRIVATE|127\.0\.0\.1|49762/);
    assert.equal(link.connectionRefused,code==='ECONNREFUSED' && !connected && syscall==='connect');
    return reason;
  }
  for (const code of ['EPERM','EACCES','EHOSTUNREACH','ENETUNREACH','EHOSTDOWN']) {
    assert.match(await failure(a,code),/本地网络.*Uni Remote/);
    assert.match(await failure(b,code),/防火墙/);
  }
  assert.match(await failure(a,'ECONNREFUSED'),/拒绝.*端口/);
  assert.match(await failure(a,'ETIMEDOUT'),/超时/);
  assert.match(await failure(a,'ECONNRESET'),/重置/);
  assert.match(await failure(a,'PRIVATE-UNRECOGNIZED'),/未能建立网络连接/);
  assert.match(await failure(a,'ECONNREFUSED',true),/安全连接未建立/);
  assert.match(await failure(a,'ECONNREFUSED',false,'read'),/网络连接/);
});

async function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-pair-'));
  const servers = [], sessions = [];
  t.after(async () => {
    for (const session of sessions) session.close();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const node = (folder, name, platform, overrides = {}) => makePairing({ dir: path.join(root, folder), name, platform, ...options, ...overrides });
  const alice = () => node('a', '设计机', 'darwin');
  const bob = () => node('b', '工作台', 'win32');
  const a = await alice(), b = await bob();
  async function listen(receiver, onSession, allowAddress = address => address === host, isLocked) {
    const server = await receiver.listen({
      host, port: 0, allowAddress, isLocked,
      onSession(session, address) { assert.equal(address, host); sessions.push(session); onSession(session); },
    });
    servers.push(server);
    assert.equal(server.maxConnections, 8);
    return server.address().port;
  }
  async function connect(from = a, to = b, event = 'pair', isLocked) {
    let serverSide;
    const inbound = new Promise(resolve => {
      serverSide = session => session.once(event, value => resolve([session, value]));
    });
    const port = await listen(to, serverSide, undefined, isLocked);
    const client = from.dial({ host, port });
    sessions.push(client);
    assert.equal(client.ready, false);
    const [[server, remote], [local]] = await Promise.all([inbound, once(client, event)]);
    if (event === 'pair') {
      assert.match(local.code, /^\d{8}$/);
      assert.equal(local.code, remote.code);
      assert.equal(local.peer.id, to.id);
      assert.equal(remote.peer.id, from.id);
    }
    return { client, server, code: local.code };
  }
  return { a, b, root, node, alice, bob, connect, listen };
}

async function approve({ client, server }, first, second) {
  const ready = Promise.all([once(client, 'ready'), once(server, 'ready')]);
  assert.equal(client.approve(first), true);
  assert.equal(client.approve(first), false);
  assert.equal(client.send({ type: 'input' }), false);
  assert.equal(server.approve(second), true);
  await ready;
  assert.equal(server.ready && client.ready, true);
}

test('independent TLS identities, two confirmations, bounded messaging, heartbeat and mutual pins', { timeout: 6000 }, async t => {
  const { a, b, alice, bob, connect, root } = await setup(t, { heartbeatMs: 40 });
  assert.notEqual(a.id, b.id);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'a', 'identity.json')).mode & 0o077, 0);
  const first = await connect();
  const { client, server } = first;
  assert.equal(server.send({ sdp: 'sensitive' }), false);
  assert.equal(client.approve('yes'), false);
  await approve(first, true, true);
  assert.deepEqual(a.trusted(), [{ id: b.id, name: '工作台', platform: 'win32' }]);
  assert.deepEqual(b.trusted(), [server.peer]);
  const message = once(client, 'message');
  assert.equal(server.send({ text: '中文'.repeat(9000) }), true);
  assert.deepEqual((await message)[0], { text: '中文'.repeat(9000) });
  assert.equal(client.send({ text: 'x'.repeat(300000) }), false);
  assert.equal(client.send('text'), false);
  assert.ok((await once(client, 'latency'))[0] >= 0);
  const ended = once(server, 'close');
  client.close();
  assert.equal(client.ready, false);
  assert.equal(client.send({ type: 'input' }), false);
  await ended;

  const a2 = await alice(), b2 = await bob();
  assert.equal(a2.id, a.id);
  assert.equal(b2.id, b.id);
  const reverse = await connect(b2, a2, 'ready');
  const disconnected = once(reverse.client, 'close');
  assert.equal(a2.forget(b2.id), true);
  assert.equal(reverse.server.ready, false);
  await disconnected;
  assert.equal(reverse.client.ready, false);
  assert.deepEqual((await alice()).trusted(), []);
  assert.equal(b2.trusted().length, 1);
  await connect(a2, b2); // One-sided revocation must force BOTH back through code comparison.
});

test('remembering requires two explicit choices and does not follow names, addresses or replaced certificates', { timeout: 6000 }, async t => {
  const { a, b, node, connect } = await setup(t);
  const single = await connect();
  await approve(single, true, false);
  assert.deepEqual(a.trusted(), []);
  assert.deepEqual(b.trusted(), []);
  single.client.close();
  const mutual = await connect();
  await approve(mutual, true, true);
  mutual.client.close();
  const replacement = await node('different', '工作台', 'win32');
  const fresh = await connect(a, replacement);
  assert.equal(fresh.client.ready, false);
  assert.equal(fresh.client.peer.id, replacement.id);
  assert.equal(a.trusted()[0].id, b.id);
});

test('revocation survives storage failure in memory and disconnects the current peer', {timeout:5000},async t=>{
  const {a,b,connect,root}=await setup(t);
  const pair=await connect();
  await approve(pair,true,true);
  const off=once(pair.server,'close');
  fs.renameSync(path.join(root,'a'),path.join(root,'offline'));
  assert.throws(()=>a.forget(b.id),{code:'ENOENT'});
  await off;
  assert.equal(pair.client.ready,false);
  assert.deepEqual(a.trusted(),[]);
  const again=await connect();
  assert.equal(again.server.ready,false);
});

test('reject and timeout terminate both sessions without new trust or preauthorization messages', { timeout: 5000 }, async t => {
  const { a, b, connect } = await setup(t, { timeoutMs: 450 });
  for (const reject of [true, false]) {
    const { client, server } = await connect();
    const closed = Promise.all([once(server, 'close'), once(client, 'close')]);
    client.approve(true);
    await wait(15);
    assert.equal(server.ready, false);
    assert.equal(server.send({ type: 'input' }), false);
    if (reject) server.close('拒绝');
    await closed;
    assert.equal(client.approve(true), false);
    assert.equal(server.approve(true), false);
    assert.deepEqual(a.trusted(), []);
    assert.deepEqual(b.trusted(), []);
  }
});

test('address filter, self connection and discovery identity mismatch fail closed', { timeout: 5000 }, async t => {
  const { a, b, listen } = await setup(t);
  let admitted = false;
  let port = await listen(b, () => { admitted = true; }, () => false);
  await once(a.dial({ host, port }), 'close');
  assert.equal(admitted, false);
  port = await listen(b, () => {});
  const unexpected = a.dial({ host, port, expectedId: '0'.repeat(64) });
  assert.match((await once(unexpected, 'close'))[0], /身份/);
  await once(b.dial({ host, port }), 'close');
});

test('wire refuses absent certificate, malformed/oversized frames, and application data before consent', { timeout: 5000 }, async t => {
  const { b, listen, root } = await setup(t);
  let paired = 0, delivered = 0;
  const port = await listen(b, session => {
    session.on('ready', () => paired++);
    session.on('message', () => delivered++);
  });
  const credentials = JSON.parse(fs.readFileSync(path.join(root, 'a', 'identity.json')));
  for (const line of [null, 'broken\n', 'x'.repeat(262145), '{"type":"message","payload":{"key":"A"}}\n']) {
    const socket = tls.connect({ host, port, ALPNProtocols: ['uni-remote/1'], minVersion: 'TLSv1.3',
      rejectUnauthorized: false, ...(line === null ? {} : credentials) });
    socket.on('error', () => {});
    socket.resume();
    const done = new Promise(resolve => socket.once('close', resolve));
    socket.once('secureConnect', () => {
      if (line !== null) socket.write('{"type":"hello","name":"A","platform":"win32","known":false}\n' + line);
    });
    await done;
  }
  assert.equal(paired, 0);
  assert.equal(delivered, 0);
});

test('lost application heartbeat closes a live TLS socket and invalidates its authorization', { timeout: 4000 }, async t => {
  const { b, listen, root } = await setup(t, { heartbeatMs: 35 });
  let ready = false;
  let session;
  let finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const port = await listen(b, inbound => {
    session = inbound;
    inbound.on('pair', () => inbound.approve(false));
    inbound.on('ready', () => { ready = true; });
    inbound.on('close', finish);
  });
  const credentials = JSON.parse(fs.readFileSync(path.join(root, 'a', 'identity.json')));
  const socket = tls.connect({ host, port, ALPNProtocols: ['uni-remote/1'], minVersion: 'TLSv1.3',
    rejectUnauthorized: false, ...credentials });
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  socket.resume();
  await once(socket, 'secureConnect');
  assert.equal(socket.getProtocol(), 'TLSv1.3');
  socket.write('{"type":"hello","name":"A","platform":"darwin","known":false}\n' +
    '{"type":"approve","remember":false}\n{"type":"confirmed"}\n');
  assert.match(await closed, /心跳/);
  assert.equal(ready, true);
  assert.equal(session.ready, false);
  assert.equal(session.send({ type: 'input' }), false);
  assert.deepEqual(b.trusted(), []);
});

test('a second pinned media stream is bound to a ready Mac session and closes on revoke', {timeout:5000}, async t=>{
  const {connect,a,b}=await setup(t,{nativeVideo:true,platform:'darwin'});
  const pair=await connect();
  const {client,server}=pair;
  assert.equal(client.nativeVideo,true);
  assert.equal(client.openVideo(()=>assert.fail('pending')),false);
  assert.equal(server.openVideo(()=>assert.fail('pending')),false);
  await approve(pair,true,true);
  const incoming=new Promise(resolve=>assert.equal(server.openVideo(resolve),true));
  const outgoing=new Promise(resolve=>assert.equal(client.openVideo(resolve),true));
  const [hostSocket,viewerSocket]=await Promise.all([incoming,outgoing]);
  assert.equal(viewerSocket.getProtocol(),'TLSv1.3');
  assert.equal(hostSocket.writableHighWaterMark,262144);
  assert.equal(hostSocket.readableHighWaterMark,262144);
  assert.equal(viewerSocket.writableHighWaterMark,262144);
  assert.equal(viewerSocket.readableHighWaterMark,262144);
  assert.equal(client.openVideo(()=>assert.fail('duplicate')),false);
  assert.equal(server.openVideo(()=>assert.fail('duplicate')),false);
  const bytes=Buffer.from([0,0xff,10,0x80,5]);
  const read=once(viewerSocket,'data');
  hostSocket.write(bytes);
  assert.deepEqual((await read)[0],bytes);
  const readAck=once(hostSocket,'data');
  viewerSocket.write(bytes);
  assert.deepEqual((await readAck)[0],bytes);
  const closed=Promise.all([once(hostSocket,'close'),once(viewerSocket,'close')]);
  assert.equal(a.forget(b.id),true);
  await closed;
  assert.equal(client.ready,false);
});

test('native video needs support on both ends, and an explicit host reservation', {timeout:5000}, async t=>{
  const {connect,a,node}=await setup(t,{nativeVideo:true});
  const legacy=await connect(a,await node('legacy','旧版','win32',{nativeVideo:false}));
  await approve(legacy,false,false);
  assert.equal(legacy.client.nativeVideo,false);
  assert.equal(legacy.server.nativeVideo,false);
  assert.equal(legacy.client.openVideo(()=>assert.fail('missing native video')),false);
  const same=await connect(a,await node('c','Mac','darwin'));
  await approve(same,false,false);
  const ended=once(same.client,'close');
  assert.equal(same.client.openVideo(()=>assert.fail('unreserved')),true);
  await ended;
  assert.equal(same.client.ready,false);
});

const macFeatures = {platform:'darwin', nativeVideo:true, independentDisplay:true, lockScreen:true};

test('an older Mac can view login on a supported Mac without offering its own lock screen', {timeout:5000}, async t=>{
  const {a,node,connect,listen}=await setup(t,macFeatures);
  const older=await node('older','Mac 14','darwin',{hostLockScreen:false});
  const first=await connect(a,older);
  for(const side of [first.client,first.server]) assert.equal(side.lockScreen,false);
  await approve(first,true,true);
  first.client.close();
  const port=await listen(older,()=>assert.fail('unsupported host accepted a locked session'),undefined,()=>true);
  const rejected=a.dial({host,port});
  await once(rejected,'close');
  assert.equal(rejected.ready,false);
  const fromOlder=await connect(older,a,'ready',()=>true);
  for(const side of [fromOlder.client,fromOlder.server]) {
    assert.equal(side.lockScreen,true);
    assert.equal(side.loginRequired,true);
  }
});

test('only a silent post-TLS disconnect before hello suggests checking the controller profile',async t=>{
  const {EventEmitter}=require('node:events');
  const {a,node}=await setup(t,macFeatures);
  const legacy=await node('legacy','旧版','darwin',{lockScreen:false});
  const certificate={subject:'test',issuer:'test',verify:()=>true,raw:Buffer.from('test peer'),
    validFrom:'2000-01-01',validTo:'2100-01-01'};
  let socket;
  t.mock.method(tls,'connect',()=>socket=Object.assign(new EventEmitter(),{
    alpnProtocol:'uni-remote/1',isSessionReused:()=>false,getPeerX509Certificate:()=>certificate,
    writable:true,write(){},end(){},setNoDelay(){},destroy(){this.destroyed=true;}
  }));
  function disconnect(action,{client=a,expectedId}={}) {
    const link=client.dial({host,port:49762,expectedId});
    const reasons=[];
    link.on('close',reason=>reasons.push(reason));
    socket.emit('connect');
    socket.emit('secureConnect');
    action?.(link);
    socket.emit('close');
    assert.equal(reasons.length,1);
    assert.equal(link.loginRequired,false);
    assert.equal(link.connectionRefused,false);
    return reasons[0];
  }
  for (const event of ['close','error']) {
    const message=disconnect(()=>socket.emit(event,Error('private details')));
    assert.match(message,/主控身份.*双方.*记住/);
    assert.doesNotMatch(message,/private|已锁定/);
  }
  assert.equal(disconnect(link=>link.close('主动取消')),'主动取消');
  assert.equal(disconnect(()=>socket.emit('data',Buffer.from('{"type":"bye"}\n'))),'对方拒绝或取消了配对');
  assert.equal(disconnect(null,{expectedId:'0'.repeat(64)}),'设备身份已发生变化，请重新核对');
  assert.equal(disconnect(null,{client:legacy}),'对方已断开连接');
  certificate.verify=()=>false;
  assert.equal(disconnect(),'无法验证对方设备证书');
});

test('feature negotiation requires supported peers, both opt-ins and native video', {timeout:5000}, async t=>{
  const {a,b,node,connect}=await setup(t,macFeatures);
  for (const [options,video,display,login] of [
    [{},true,true,true],
    [{independentDisplay:false},true,false,true],
    [{lockScreen:false},true,true,false],
    [{independentDisplay:false,lockScreen:false},true,false,false],
    [{nativeVideo:false},false,false,false],
    [{platform:'win32'},true,true,false],
    [{platform:'win32',independentDisplay:false},true,false,false],
  ]) {
    const next=await node('other','兼容测试','darwin',options);
    for (const [from,to] of [[a,next],[next,b]]) {
      const pair=await connect(from,to);
      assert.equal(pair.client.near4k,video);
      assert.equal(pair.server.near4k,false);
      assert.throws(()=>{ pair.client.near4k=false; },TypeError);
      for (const link of [pair.client,pair.server]) {
        assert.equal(link.nativeVideo,video);
        assert.equal(link.independentDisplay,display);
        assert.equal(link.lockScreen,login);
        assert.equal(link.trustedReconnect,false);
        assert.equal(link.loginRequired,false);
      }
      await approve(pair,false,false);
      pair.client.close();
    }
  }
});

test('locked reconnect requires two existing pins, isolates login and tears down video on revoke', {timeout:5000}, async t=>{
  const {a,b,listen,connect}=await setup(t,{...macFeatures,displayHints:true});
  const first=await connect();
  await approve(first,true,true);
  for (const link of [first.client,first.server]) {
    assert.equal(link.trustedReconnect,false);
    assert.equal(link.loginRequired,false);
    assert.equal(link.displayHints,false);
  }
  first.client.close();
  const unlocked=await connect(a,b,'ready');
  for (const link of [unlocked.client,unlocked.server]) {
    assert.equal(link.trustedReconnect,true);
    assert.equal(link.loginRequired,false);
    assert.equal(link.displayHints,false);
  }
  unlocked.client.close();

  const pair=await connect(a,b,'ready',()=>true);
  assert.equal(pair.client.near4k,true);
  assert.equal(pair.server.near4k,false);
  for (const link of [pair.client,pair.server]) {
    assert.equal(link.ready,true);
    assert.equal(link.trustedReconnect,true);
    assert.equal(link.loginRequired,true);
    assert.equal(link.displayHints,true);
    assert.equal(link.firstLogin,false);
    assert.equal(link.lockScreen,true);
    assert.equal(link.approve(true),false);
  }
  const [upload,download]=await Promise.all([pair.server,pair.client].map(link=>
    new Promise(resolve=>assert.equal(link.openVideo(resolve),true))));
  const bytes=once(download,'data');
  upload.write('fixture');
  assert.equal((await bytes)[0].toString(),'fixture');
  const closed=Promise.all([once(upload,'close'),once(download,'close'),once(pair.client,'close')]);
  assert.equal(b.forget(a.id),true);
  await closed;
  assert.equal(pair.client.ready,false);
  assert.equal(pair.server.ready,false);
  assert.equal(pair.server.send({type:'stale'}),false);
  const port=await listen(b,()=>assert.fail('revoked peer admitted'),undefined,()=>true);
  await once(a.dial({host,port}),'close');
});

test('a locked listener emits no hello, name or lock state to an unknown or incompatible peer', {timeout:5000}, async t=>{
  const {a,b,node,root,connect,listen}=await setup(t,{...macFeatures,timeoutMs:900});
  const pair=await connect();
  await approve(pair,true,true);
  pair.client.close();
  await node('untrusted','无信任','darwin');
  const port=await listen(b,()=>assert.fail('untrusted or incompatible peer admitted'),undefined,()=>true);
  const valid={type:'hello',platform:'darwin',name:'对端',known:true,video:'uni-remote/video-2',lockScreen:true};
  for (const [folder,override] of [
    [null,{}],['untrusted',{}],['a',{known:false}],['a',{platform:'win32'}],['a',{video:undefined}],
    ['a',{lockScreen:undefined}],['a',{lockScreen:'true'}],['a',{loginRequired:true}],
    ['a',{firstLogin:true}],['a',{firstLogin:false}],
  ]) {
    const credentials=folder ? JSON.parse(fs.readFileSync(path.join(root,folder,'identity.json'))) : {};
    const socket=tls.connect({host,port,minVersion:'TLSv1.3',ALPNProtocols:['uni-remote/1'],
      rejectUnauthorized:false,...credentials});
    let received=0;
    socket.on('data',chunk=>{ received+=chunk.length; });
    socket.on('error',()=>{});
    const closed=new Promise(resolve=>socket.once('close',resolve));
    socket.once('secureConnect',()=>socket.write(JSON.stringify({...valid,...override})+'\n'));
    await closed;
    assert.equal(received,0);
  }
  assert.equal(a.forget(b.id),true);
  const noPin=a.dial({host,port});
  noPin.on('pair',()=>assert.fail('locked pairing prompt'));
  await once(noPin,'close');
  assert.equal(noPin.ready,false);
});

test('locked host rejects disabled or unknown lock support and an in-flight login cannot pair', {timeout:5000}, async t=>{
  const {a,b,node,connect,listen}=await setup(t,macFeatures);
  const pair=await connect();
  await approve(pair,true,true);
  pair.client.close();
  const noLogin=await node('b','工作台','darwin',{lockScreen:false});
  for (const [receiver,isLocked] of [
    [noLogin,()=>true],[b,()=>undefined],[b,()=>{throw Error('OS status unavailable');}],
  ]) {
    const port=await listen(receiver,()=>assert.fail('unknown lock status admitted'),undefined,isLocked);
    await once(a.dial({host,port}),'close');
  }
  const stranger=await node('other','临时设备','darwin');
  let locked=false;
  const pending=await connect(stranger,b,'pair',()=>locked);
  const closed=once(pending.client,'close');
  locked=true;
  assert.equal(pending.server.approve(true),false);
  await closed;
  assert.equal(pending.server.ready,false);
  assert.equal(pending.client.ready,false);
  assert.deepEqual(stranger.trusted(),[]);
  assert.deepEqual(b.trusted().map(peer=>peer.id),[a.id]);
});

test('a pending media reservation cannot survive a change of console mode', {timeout:5000}, async t=>{
  const {a,b,connect}=await setup(t,macFeatures);
  const first=await connect();
  await approve(first,true,true);
  first.client.close();
  for (const initial of [false,true]) {
    let locked=initial;
    const {client,server}=await connect(a,b,'ready',()=>locked);
    const closed=once(client,'close');
    assert.ok(server.openVideo(()=>assert.fail('stale host media reached the application')));
    locked=!locked;
    assert.ok(client.openVideo(socket=>socket.resume()));
    await closed;
    assert.equal(client.ready,false);
    assert.equal(server.openVideo(()=>assert.fail('stale reservation replaced')),false);
  }
});

const firstHello={type:'hello',name:'系统登录',platform:'darwin',known:true,video:'uni-remote/video-2',
  independentDisplay:true,lockScreen:true,loginRequired:true,firstLogin:true};

async function testListener(t,root,accept) {
  const {VIDEO_ALPN}=require('../src/main/media-tls.cjs');
  const sockets=new Set();
  const identity=JSON.parse(fs.readFileSync(path.join(root,'b','identity.json')));
  const server=tls.createServer({...identity,minVersion:'TLSv1.3',maxVersion:'TLSv1.3',
    requestCert:true,rejectUnauthorized:false,ALPNProtocols:['uni-remote/1',VIDEO_ALPN]},socket=>{
    sockets.add(socket);
    socket.once('close',()=>sockets.delete(socket));
    socket.on('error',()=>socket.destroy());
    accept(socket);
  });
  t.after(async()=>{
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve=>server.close(resolve));
  });
  server.listen({host,port:0});
  await once(server,'listening');
  return server;
}

test('firstLogin is true only in a host hello after mutual trust and lock support', {timeout:6000},async t=>{
  const {a,b,node,root,connect}=await setup(t,macFeatures);
  const initial=await connect();
  await approve(initial,true,true);
  initial.client.close();
  const untrusted=await node('other','陌生端','darwin');
  const unsupported=await node('a','控制端','darwin',{lockScreen:false});
  let hello=firstHello;
  const server=await testListener(t,root,socket=>{
    socket.once('data',()=>socket.write(JSON.stringify(hello)+'\n'));
  });
  const port=server.address().port;
  const dial=viewer=>viewer.dial({host,port,expectedId:b.id});
  const valid=dial(a);
  await once(valid,'ready');
  assert.equal(valid.trustedReconnect,true);
  assert.equal(valid.firstLogin,true);
  assert.equal(valid.near4k,false);
  assert.equal(valid.loginRequired,true);
  assert.equal(valid.connectionRefused,false);
  assert.throws(()=>{ valid.firstLogin=false; },TypeError);
  valid.close();
  for (const near4k of [0,1,'true',null,true]) {
    hello={...firstHello,near4k};
    const candidate=dial(a);
    await once(candidate,'ready');
    assert.equal(candidate.near4k,near4k===true);
    candidate.close();
  }
  for (const [viewer,changes] of [[untrusted,{}],[unsupported,{}],[a,{known:false}],
      [a,{video:undefined}],[a,{lockScreen:false}],[a,{platform:'win32'}],
      [a,{loginRequired:false}],[a,{loginRequired:undefined}],
      ...[0,1,false,null,'true',[]].map(firstLogin=>[a,{firstLogin}])]) {
    hello={...firstHello,...changes};
    const link=dial(viewer);
    link.on('ready',()=>assert.fail('invalid first-login hello'));
    link.on('pair',()=>assert.fail('first login must never initiate pairing'));
    await once(link,'close');
    assert.equal(link.firstLogin,false);
    assert.equal(link.connectionRefused,false);
  }
  // The real TLS connection has already succeeded. A pin failure or remote
  // policy refusal cannot be classified as a service that has not started.
  const mismatch=a.dial({host,port,expectedId:'f'.repeat(64)});
  await once(mismatch,'close');
  assert.equal(mismatch.connectionRefused,false);
  hello={type:'bye'};
  const rejected=dial(a);
  await once(rejected,'close');
  assert.equal(rejected.connectionRefused,false);
  await new Promise(resolve=>server.close(resolve));
  const notStarted=dial(a);
  await once(notStarted,'close');
  assert.equal(notStarted.connectionRefused,true);
  assert.equal(notStarted.peerId,undefined);
});

test('first-login TLS handshake survives a refused desktop port and resumes only the pinned desktop', {timeout:7000},async t=>{
  const {EventEmitter}=require('node:events');
  const {createInterface}=require('node:readline');
  const {Controller}=require('../src/main/session.cjs');
  const {mediaTransport,VIDEO_ALPN}=require('../src/main/media-tls.cjs');
  const {a,b,root,connect}=await setup(t,macFeatures);
  const initial=await connect();
  await approve(initial,true,true);
  initial.client.close();

  // Stand in for the pre-login service. Both control and video actually
  // negotiate transport with the disposable viewer over local TLS.
  const fingerprint=cert=>cert.fingerprint256.replaceAll(':','').toLowerCase();
  const media=mediaTransport({},fingerprint);
  const control=[];
  const bootstrap=await testListener(t,root,socket=>{
    assert.equal(fingerprint(socket.getPeerX509Certificate()),a.id);
    if (socket.alpnProtocol===VIDEO_ALPN) return media.accept(socket);
    const link=Object.assign(new EventEmitter(),{peerId:a.id,ready:true,nativeVideo:true,
      loginRequired:true,close:()=>socket.destroy()});
    media.attach(link,socket,true);
    socket.once('close',()=>{link.ready=false;link.emit('close');});
    const send=value=>socket.write(JSON.stringify(value)+'\n');
    createInterface({input:socket}).on('line',line=>{
      const frame=JSON.parse(line);
      if (frame.type==='hello') {
        assert.equal(frame.known,true);
        assert.equal(frame.firstLogin,undefined);
        assert.equal(Object.hasOwn(frame,'near4k'),false);
        assert.equal(Object.keys(frame).length,frame.independentDisplay ? 7 : 6);
        return send(firstHello);
      }
      if (frame.type==='ping') return send({type:'pong'});
      if (frame.type!=='message') return;
      control.push(frame.payload.type);
      if (frame.payload.type==='start') {
        assert.equal(frame.payload.authentication,true);
        assert.ok(link.openVideo(s=>s.resume()));
        send({type:'message',payload:{type:'videoReady',authentication:true,
          format:{width:1920,height:1080,fps:30,kbps:40000,codec:'H265'}}});
      }
      if (frame.payload.type==='watching') {
        bootstrap.close();
        send({type:'message',payload:{type:'consoleReady'}});
      }
    });
  });
  const port=bootstrap.address().port;
  const state={devices:[],session:null};
  const dials=[];
  let resolveRefused;
  const refused=new Promise(resolve=>{resolveRefused=resolve;});
  const controller=new Controller({
    state,isLocal:ip=>ip===host,update(){},emit(){},onPair(){assert.fail('unexpected pairing');},onEnd(){},
    native(opts) {
      assert.equal(opts.authentication,true);
      queueMicrotask(opts.onReady);
      return {loginVisible:()=>true,stop(){}};
    },
    pairing:{trusted:a.trusted,dial(args){
      const link=a.dial(args);
      dials.push({args,link});
      link.once('close',()=>{if (link.connectionRefused) resolveRefused();});
      return link;
    }},
  });
  let desktop;
  t.after(async()=>{
    controller.stop();
    if (desktop?.listening) await new Promise(resolve=>desktop.close(resolve));
  });
  const original={width:3840,height:2160,fps:60,virtual:true};
  controller.connect(host,port,original);
  await once(dials[0].link,'ready');
  assert.equal(state.session.firstLogin,true);
  assert.equal(state.session.phase,'login');
  controller.command(state.session.id,'openLogin');
  await refused;
  assert.equal(state.session.phase,'handoff');
  assert.equal(state.session.firstLogin,true);
  assert.equal(dials.length,2);
  let gotStart;
  const resumed=new Promise(resolve=>{gotStart=resolve;});
  desktop=await b.listen({host,port,allowAddress:ip=>ip===host,onSession(link){
    link.once('message',msg=>{
      assert.equal(link.trustedReconnect,true);
      gotStart(msg);
    });
  }});
  assert.deepEqual(await resumed,{type:'start',video:'metal',settings:original,stats:true});
  assert.deepEqual(control,['start','watching','consoleConfirmed']);
  assert.deepEqual(dials.slice(1).map(({args})=>args),[1,2].map(()=>({host,port,expectedId:b.id})));
  assert.equal(state.session.firstLogin,undefined);
  assert.equal(state.session.authentication,undefined);
});

test('malformed app credentials never reach an error dialog as parser fragments',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'uni-pair-corrupt-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const value='PRIVATE_FIXTURE_SENTINEL';
  for (const file of ['trusted.json','identity.json']) {
    fs.writeFileSync(path.join(dir,file),'{"marker":"'+value+'" "bad":}');
    await assert.rejects(makePairing({dir,name:'本地设备'}),e=>
      !e.message.includes(value) && !e.message.includes(dir) && /身份|信任/.test(e.message));
    fs.unlinkSync(path.join(dir,file));
  }
});

test('classifyControl runs once on both incoming and outgoing control sockets and never blocks on errors', {timeout:5000}, async t=>{
  const clientFds=[], serverFds=[];
  const {a,b,node,connect}=await setup(t,{nativeVideo:true,platform:'darwin'});
  const c1=await node('qos-a','主控','darwin',{classifyControl:fd=>{clientFds.push(fd);return true;}});
  const s1=await node('qos-b','被控','darwin',{classifyControl:fd=>{serverFds.push(fd);throw Error('ignored');}});
  const pair=await connect(c1,s1);
  await approve(pair,false,false);
  assert.equal(clientFds.length,1);
  assert.equal(serverFds.length,1);
  assert(Number.isInteger(clientFds[0]) && clientFds[0]>=0);
  assert(Number.isInteger(serverFds[0]) && serverFds[0]>=0);
  // Media TLS sockets must not invoke classifyControl.
  const [hostSocket,viewerSocket]=await Promise.all([
    new Promise(resolve=>assert.equal(pair.server.openVideo(resolve),true)),
    new Promise(resolve=>assert.equal(pair.client.openVideo(resolve),true))
  ]);
  assert.equal(clientFds.length,1);
  assert.equal(serverFds.length,1);
  hostSocket.destroy();
  viewerSocket.destroy();
  pair.client.close();
  void a; void b;
});
