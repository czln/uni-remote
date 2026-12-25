'use strict';
// Entirely in-memory peers. Use real temporary P-256 leaves but no real
// interfaces, descriptors, TLS sockets, Network.framework or pairing files.
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createHash,createHmac,X509Certificate}=require('node:crypto');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../src/main/flash-transport.cjs'),'utf8');
const {VIDEO_ALPN}=require('../src/main/media-tls.cjs');
const hostIP='192.168.10.1',clientIP='192.168.10.2',port=53331;
const sample={peerFingerprint:'a'.repeat(64),trial:1,path:'node',port:0};

function fixture(t) {
  t.mock.timers.enable({apis:['setInterval','setTimeout']});
  const f={ops:[],copies:[],pins:[],traffic:[],peers:[],status:1,vpn:false};
  class MockSocket extends EventEmitter {
    constructor(config={}) {
      super();
      Object.assign(this,{encrypted:true,readable:true,writable:true,destroyed:false,
        connecting:false,alpnProtocol:VIDEO_ALPN,data:Buffer.alloc(0),master:'control'},config);
    }
    getProtocol() {return this.protocol || 'TLSv1.3';}
    isSessionReused() {return this.reused===true;}
    getPeerX509Certificate() {return this.peerLeaf;}
    exportKeyingMaterial(length,label,context) {
      assert.equal(length,32);
      return createHmac('sha256',this.master).update(label).update(context).digest();
    }
    setNoDelay(on) {assert.equal(on,true);}
    read(n) {
      if (this.data.length<n) return null;
      const b=this.data.subarray(0,n);
      this.data=this.data.subarray(n);
      return b;
    }
    write(buf) {
      const data=Buffer.from(buf);
      f.traffic.push(data.length);
      if (f.corrupt) data[0]^=1;
      // A fragmented proof must be consumed without eating the next data.
      for(const chunk of [data.subarray(0,1),data.subarray(1)]) queueMicrotask(()=>{
        if (this.destroyed || this.other.destroyed) return;
        this.other.data=Buffer.concat([this.other.data,chunk]);
        this.other.emit('readable');
      });
      return true;
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed=true;
      this.emit('close');
      this.other?.destroy();
    }
  }
  class Pipe extends MockSocket {
    constructor({fd}) {
      super();
      if (f.invalidFD) throw Error('sensitive fd details');
      this.fd=fd;
    }
  }
  class Listener extends EventEmitter {
    listen(options,callback) {this.listenOptions=options;queueMicrotask(callback);}
    address() {return {address:this.listenOptions.host,port};}
    close() {this.closed=true;}
  }
  const tls={
    TLSSocket:MockSocket,
    createServer(options,fn) {
      const server=f.listener=new Listener();
      server.options=options;
      server.on('secureConnection',fn);
      return server;
    },
    connect(options) {
      const l=f.listener;
      f.clientOptions=options;
      const client=new MockSocket({localAddress:clientIP,remoteAddress:hostIP,remotePort:options.port,
        peerLeaf:new X509Certificate(l.options.cert),master:'child',alpnProtocol:options.ALPNProtocols[0]});
      const server=new MockSocket({localAddress:hostIP,remoteAddress:clientIP,localPort:port,
        peerLeaf:new X509Certificate(options.cert),master:'child',alpnProtocol:l.options.ALPNProtocols[0]});
      server.other=client;
      client.other=server;
      f.peers.push(server,client);
      queueMicrotask(()=>{
        l.emit('connection',server);
        f.onConnect?.(client,server);
        l.emit('secureConnection',server);
        client.emit('secureConnect');
      });
      return client;
    }
  };
  const lib={func(decl) {
    const action=decl.match(/ur_flash_wire_(\w+)\(/)[1];
    if (action==='open') return {async(server,quic,local,remote,inPort,der,certLen,
          key,keyLen,pin,proof,out,callback) {
      f.ops.push(['open',server,quic,local,remote,inPort]);
      f.material=[der.length,certLen,key.length,keyLen,key[0],pin.length,proof.length];
      f.pins.push(createHash('sha256').update(der).digest('hex'));
      f.copies.push([key,proof]);
      f.exported=createHash('sha256').update(proof).digest('hex');
      f.invoke=()=>{
        out.writeUInt16LE(f.portOverride??port);
        callback(f.nativeFailure ? Error('sensitive protocol failure') : null,531);
      };
      if (!f.defer) queueMicrotask(f.invoke);
    }};
    return handle=>{
      f.ops.push([action,handle]);
      if (action==='status') return f.status;
      if (action==='fd') return 721;
    };
  }};
  function endpoint(server) {
    const local=server?hostIP:clientIP,remote=server?clientIP:hostIP;
    const control=new MockSocket({localAddress:local,remoteAddress:remote});
    const m={exports:{}};
    vm.runInNewContext(source,{module:m,Buffer,Date,require(name) {
      if (name==='node:tls') return tls;
      if (name==='node:net') return {Socket:Pipe,isIPv4:require('node:net').isIPv4};
      if (name==='node:fs') return {closeSync:fd=>f.ops.push(['close-fd',fd])};
      if (name==='node:os') return {networkInterfaces:()=>({
        [f.vpn?'utun3':'en0']:[{family:'IPv4',address:local,netmask:'255.255.255.0',internal:false}]
      })};
      if (name==='node:crypto' || name==='selfsigned') return require(name);
      if (name==='./discovery.cjs' || name==='./media-tls.cjs') return require('../src/main/'+name);
      throw Error('unexpected import');
    },setTimeout,clearTimeout,setInterval,clearInterval});
    return {control,create:async()=>{
      const wire=await m.exports.createTrialTransport({control,server,lib});
      t.after(()=>wire.close());
      return wire;
    }};
  }
  f.host=endpoint(true);
  f.client=endpoint(false);
  f.openPair=async()=>{
    const [host,client]=await Promise.all([f.host.create(),f.client.create()]);
    const sender=host.open({...sample,peerFingerprint:client.fingerprint});
    const receiver=client.open({...sample,peerFingerprint:host.fingerprint,port:await sender.listening});
    return {host,client,sender,receiver};
  };
  return f;
}

test('mutual temporary certificate and proof gates expose a plain, unframed duplex',async t=>{
  const f=fixture(t);
  const {host,client,sender,receiver}=await f.openPair();
  assert.notEqual(host.fingerprint,client.fingerprint);
  const [tx,rx]=await Promise.all([sender.connected,receiver.connected]);
  assert.equal(f.listener.closed,true);
  assert.equal(f.listener.listenOptions.host,hostIP);
  assert.equal(f.clientOptions.localAddress,clientIP);
  assert.equal(f.listener.options.requestCert,true);
  assert.equal(f.listener.options.minVersion,'TLSv1.3');
  assert.deepEqual(f.traffic,[32,32]);
  assert.equal(tx.read(1),null);
  tx.write(Buffer.from('sample'));
  await Promise.resolve();
  assert.equal(rx.read(6).toString(),'sample');
  sender.close();sender.close();
  assert(tx.destroyed && rx.destroyed);
  assert(!f.host.control.destroyed);
  host.close();host.close();
  assert(!f.host.control.destroyed && f.host.control.eventNames().length===0);
});

test('pinned media TLS, strict LAN and one trial per ordinal are mandatory',async t=>{
  const f=fixture(t),c=f.host.control;
  for (const [key,bad] of [['remoteAddress','127.0.0.1'],['remoteAddress','192.168.10.255'],
    ['remoteAddress','192.168.2.1'],['remoteAddress',hostIP],['localAddress','0.0.0.0'],
    ['alpnProtocol','bad'],['encrypted',false],['reused',true],['protocol','TLSv1.2']]) {
    const prev=c[key];c[key]=bad;
    await assert.rejects(f.host.create());
    c[key]=prev;
  }
  f.vpn=true;await assert.rejects(f.host.create());f.vpn=false;
  const host=await f.host.create(),client=await f.client.create();
  for (const patch of [{trial:0},{trial:257},{trial:'1'},{trial:1.1},{path:'udp'},{port:1},
    {peerFingerprint:'ABC'},{peerFingerprint:host.fingerprint},{peerFingerprint:'0'.repeat(64)}])
    assert.throws(()=>host.open({...sample,...patch}));
  for (const p of [0,443,65536,1234.5,'1024',undefined])
    assert.throws(()=>client.open({...sample,port:p}));
  const a=host.open(sample);
  assert.equal(await a.listening,port);
  assert.throws(()=>host.open({...sample,trial:2}));
  a.close();
  await assert.rejects(a.connected);
  assert(f.listener.closed);
  assert.throws(()=>host.open(sample));
  assert.throws(()=>host.open({...sample,peerFingerprint:'b'.repeat(64),trial:2}));
  assert.deepEqual(f.ops,[]);
});

test('wrong pin, resumed child, wrong ALPN, different exporters and tampered proofs fail closed',async t=>{
  for (const mode of ['pin','reuse','alpn','master','proof','address','port']) {
    await t.test(mode,async u=>{
      const f=fixture(u);
      if (mode==='master') f.client.control.master='different';
      if (mode==='proof') f.corrupt=true;
      f.onConnect=(client,server)=>{
        if(mode==='pin') server.peerLeaf=client.peerLeaf;
        if(mode==='reuse') client.reused=true;
        if(mode==='alpn') server.alpnProtocol=VIDEO_ALPN;
        if(mode==='address') server.remoteAddress='192.168.10.8';
        if(mode==='port') client.remotePort=port+1;
      };
      const {sender,receiver}=await f.openPair();
      await Promise.all([assert.rejects(sender.connected),assert.rejects(receiver.connected)]);
      assert(f.peers.every(p=>p.destroyed));
    });
  }
});

test('each native path binds a fresh trial and transfers one descriptor only after proof',async t=>{
  const f=fixture(t);
  const host=await f.host.create();
  let previous;
  for (const [index,path] of ['tls','quic','tls'].entries()) {
    f.status=0;
    const stream=host.open({...sample,path,trial:index+1});
    assert.equal(await stream.listening,port);
    assert.equal(f.ops.filter(([name])=>name==='fd').length,index);
    assert.equal(f.pins[index],host.fingerprint);
    assert.notEqual(f.exported,previous);
    previous=f.exported;
    const [derLength,certLen,...lengths]=f.material;
    assert.equal(derLength,certLen);
    assert.deepEqual(lengths,[97,97,4,32,32]);
    assert(f.copies[index].every(b=>b.every(x=>x===0)));
    f.status=1;
    t.mock.timers.tick(6);
    const pipe=await stream.connected;
    assert.equal(pipe.fd,721);
    stream.close();stream.close();
    assert(pipe.destroyed);
    assert.equal(f.ops.filter(([name])=>name==='close').length,index+1);
  }
  assert.deepEqual(f.ops.filter(([a])=>a==='open').map(op=>op[2]),[false,true,false]);
});

test('control termination releases a pending listener and an in-flight native import',async t=>{
  const f=fixture(t);
  const host=await f.host.create(),client=await f.client.create();
  const tx=host.open(sample);
  await tx.listening;
  f.defer=true;
  const rx=client.open({...sample,path:'quic',port});
  f.host.control.emit('end');
  f.client.control.emit('close');
  f.invoke();
  await Promise.all([assert.rejects(tx.connected),assert.rejects(rx.connected)]);
  assert(f.listener.closed);
  assert.deepEqual(f.ops.slice(-1),[['close',531]]);
  assert(!f.ops.some(([name])=>name==='fd'));
  assert(f.copies[0].every(b=>b.every(x=>x===0)));
});

test('timeouts, import errors, bad ports, status errors and fd adoption failure dispose once',async t=>{
  const f=fixture(t);
  const host=await f.host.create();
  for (const [index,mode] of ['timeout','import','port','status','fd'].entries()) {
    f.nativeFailure=mode==='import';
    f.portOverride=mode==='port'?80:port;
    f.status=mode==='timeout'?0:mode==='status'?-6:1;
    f.invalidFD=mode==='fd';
    const tx=host.open({...sample,path:'tls',trial:index+1});
    await Promise.resolve();
    t.mock.timers.tick(8010);
    await assert.rejects(tx.connected,err=>!err.message.includes('sensitive'));
    tx.close();
    assert.equal(f.ops.filter(([name])=>name==='close').length,index+1);
  }
  assert.deepEqual(f.ops.filter(([name])=>name==='close-fd'),[['close-fd',721]]);
});

test('an interface change invalidates the entire wire and closes the existing duplex',async t=>{
  const f=fixture(t);
  const host=await f.host.create();
  const tx=host.open({...sample,path:'quic'});
  const pipe=await tx.connected;
  f.vpn=true;
  t.mock.timers.tick(1000);
  assert(pipe.destroyed);
  f.vpn=false;
  assert.throws(()=>host.open({...sample,trial:2}));
});
