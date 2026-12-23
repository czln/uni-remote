'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Duplex}=require('node:stream');
const {TLSSocket}=require('node:tls');
const {setImmediate:tick}=require('node:timers/promises');
const {shapeLoopback}=require('../scripts/mac-perf/replay-delay.cjs');

function manualClock() {
  const deadlines=new Map();
  let now=731.5,index=0;
  return {
    now:()=>now,
    get pending(){return deadlines.size;},
    setTimeout(fn,ms) {
      assert(Number.isFinite(ms) && ms>0);
      deadlines.set(++index,{fn,time:now+ms});
      return index;
    },
    clearTimeout(id){deadlines.delete(id);},
    advance(ms) {
      const goal=now+ms;
      for (;;) {
        const [id,entry]=[...deadlines].sort((a,b)=>a[1].time-b[1].time)[0] || [];
        if (!entry || entry.time>goal) break;
        deadlines.delete(id);now=entry.time;entry.fn();
      }
      now=goal;
    }
  };
}

// Plain memory streams with fixed post-handshake metadata. No socket
// constructor, listener, system port or encryption key is needed.
function pair({slow=false}={}) {
  const sent=[],waiters=[];
  const wire=new Duplex({
    read(){},
    write(chunk,encoding,done) {
      sent.push(chunk);
      if (slow) waiters.push(done);else done();
    },
    highWaterMark:slow ? 1 : 65536,
    allowHalfOpen:true
  });
  const socket=Object.create(TLSSocket.prototype);
  const props={encrypted:true,readyState:'open',connecting:false,localAddress:'127.0.0.1',
    remoteAddress:'127.0.0.1',localPort:34000,remotePort:35000,alpnProtocol:'uni-remote/video-2',
    getProtocol:()=> 'TLSv1.3',isSessionReused:()=>false};
  for (const key of ['on','once','off','pipe','unpipe','write','end','destroy'])
    props[key]=wire[key].bind(wire);
  for (const [key,value] of Object.entries(props)) Object.defineProperty(socket,key,{value,writable:true});
  for (const key of ['destroyed','readable','writable']) Object.defineProperty(socket,key,{get:()=>wire[key]});
  return {socket,wire,sent,waiters};
}

function fixture(t,options) {
  const p=pair(options),clock=manualClock();
  const bridge=shapeLoopback(p.socket,'controlled',clock);
  const received=[];
  if (!options?.paused) bridge.on('data',data=>received.push(data));
  t.after(()=>{bridge.destroy();assert.equal(clock.pending,0);});
  return {...p,clock,bridge,received};
}

test('only established, fresh IPv4 loopback video TLS streams can be wrapped, including normal mode',()=>{
  const {socket,wire}=pair();
  assert.equal(shapeLoopback(socket,'normal'),socket);
  assert.equal(wire.listenerCount('data'),0);
  for (const [key,bad] of Object.entries({
    localAddress:['::1','0.0.0.0','127.0.0.2','192.0.2.1'],
    remoteAddress:['localhost','::ffff:127.0.0.1',undefined,'198.51.100.1'],
    localPort:[null,0,-1,65536,35000],remotePort:['33',34000,0,1.25,65536],
    alpnProtocol:['uni-remote/1',false],encrypted:[false],connecting:[true],
    readyState:['opening','readOnly','closed'],getProtocol:[()=>null,()=>'TLSv1.2'],isSessionReused:[()=>true]
  })) {
    const original=socket[key];
    for (const candidate of bad) {
      socket[key]=candidate;
      for (const mode of ['controlled','normal'])
        assert.throws(()=>shapeLoopback(socket,mode),/established loopback video/);
    }
    socket[key]=original;
  }
  assert.throws(()=>shapeLoopback(wire,'controlled'),/established/);
  assert.throws(()=>shapeLoopback(socket,'other'),/Unknown/);
  wire.destroy();
  assert.throws(()=>shapeLoopback(socket,'controlled'),/established/);
});

test('adjacent fragments travel together after 2 ms in original order, immune to caller reuse',async t=>{
  const {bridge,wire,sent,received,clock}=fixture(t);
  const source=[];
  await tick();
  for(let i=0;i<128;i++) {
    const chunk=Buffer.alloc(3200,i);
    source.push(Buffer.from(chunk));
    bridge.write(chunk);
    wire.push(Buffer.from(chunk));
    chunk.fill(0xff);
  }
  await tick();
  assert.equal(clock.pending,2);
  clock.advance(1);
  assert.equal(sent.length+received.length,0);
  clock.advance(1);
  await tick();
  assert.deepEqual(Buffer.concat(sent),Buffer.concat(source));
  assert.deepEqual(Buffer.concat(received),Buffer.concat(source));
  assert.equal(clock.pending,0);
});

test('250 ms cycle gates only outgoing media, leaving feedback available during a pause',async t=>{
  const {bridge,wire,sent,received,clock}=fixture(t);
  await tick();
  for (let i=0;i<3;i++) {
    clock.advance(182);
    bridge.write('a');
    clock.advance(1);
    bridge.write('b');
    clock.advance(1);
    assert.equal(sent.at(-1).toString(),'a');
    clock.advance(1);
    wire.push('ack');
    await tick();
    clock.advance(2);
    assert.equal(received.at(-1).toString(),'ack');
    clock.advance(60);
    bridge.write('c');
    clock.advance(2);
    assert.equal(sent.length,i*3+1);
    clock.advance(1);
    assert.equal(Buffer.concat(sent).toString(),'abc'.repeat(i+1));
  }
});

test('long pauses repeat at 12 seconds, while each fragment still gets at least its base delay',t=>{
  const {bridge,sent,clock}=fixture(t);
  clock.advance(6038);
  for (let i=0;i<2;i++) {
    bridge.write('a');
    clock.advance(319);
    bridge.write('b');
    clock.advance(2);
    bridge.write('c');
    assert.equal(sent.length,3*i);
    clock.advance(1);
    assert.equal(sent.length,3*i+2);
    clock.advance(1);
    assert.equal(Buffer.concat(sent).toString(),'abc'.repeat(i+1));
    clock.advance(12000-323);
  }
});

test('backpressure in either direction retains all fragments until the consumer drains',async t=>{
  const {bridge,wire,clock,waiters,sent}=fixture(t,{slow:true,paused:true});
  await tick();
  for(const s of ['a','b','c']) bridge.write(s);
  wire.push(Buffer.alloc(65536,1));
  wire.push(Buffer.alloc(65536,2));
  await tick();
  clock.advance(2);
  assert.equal(sent.length,1);
  assert.equal(bridge.readableLength,65536);
  for(let i=1;i<=3;i++) {
    assert.equal(sent.length,i);
    waiters.shift()();
    await tick();
  }
  assert.equal(Buffer.concat(sent).toString(),'abc');
  assert.deepEqual(bridge.read(65536),Buffer.alloc(65536,1));
  await tick();
  assert.deepEqual(bridge.read(65536),Buffer.alloc(65536,2));
});

test('the delay queue signals ordinary stream backpressure and resumes after one burst',async t=>{
  const {bridge,sent,clock}=fixture(t);
  clock.advance(6100);
  let written=0,drains=0;
  bridge.on('drain',()=>drains++);
  for (let i=0;i<40;i++) {
    written++;
    if (!bridge.write(Buffer.alloc(65536,i)) && bridge.writableLength>0) break;
  }
  assert(written<=17 && written>=16);
  assert.equal(sent.length,0);
  clock.advance(260);
  await tick();
  assert.equal(sent.length,written);
  assert.equal(drains,1);
});

test('media errors, abrupt closure and oversized writes discard queued bytes and cancel both timers',async t=>{
  for (const reason of ['error','close','stop','limit']) {
    const {bridge,wire,sent,received,clock}=fixture(t);
    const errors=[];
    bridge.on('error',err=>errors.push(err));
    await tick();
    bridge.write('first');
    wire.push('second');
    await tick();
    assert.equal(clock.pending,2);
    if(reason==='error') wire.destroy(Error('simulated disconnect'));
    if(reason==='close') wire.destroy();
    if(reason==='stop') bridge.destroy();
    if(reason==='limit') bridge.write(Buffer.alloc(8*1024*1024+73));
    await tick();
    assert(bridge.destroyed && wire.destroyed);
    assert.equal(clock.pending,0);
    clock.advance(10000);
    assert.equal(sent.length+received.length,0);
    if(reason==='error') assert.match(errors[0].message,/simulated disconnect/);
    if(reason==='limit') assert.match(errors[0].message,/queue limit/);
  }
});

test('a graceful end flushes both delayed directions before the streams finish',async t=>{
  const {bridge,wire,sent,received,clock}=fixture(t);
  await tick();
  bridge.write('out');
  wire.push('in');wire.push(null);
  await tick();
  clock.advance(2);
  await tick();
  assert.equal(Buffer.concat(sent).toString(),'out');
  assert.equal(Buffer.concat(received).toString(),'in');
  assert(bridge.readableEnded && bridge.writableFinished);
  assert.equal(clock.pending,0);
});

test('the native duplex pipe pattern preserves a split frame and ACKs through in-memory TLS 1.3',
  {timeout:5000},async t=>{
    const tls=require('node:tls');
    const {duplexPair}=require('node:stream');
    const {once}=require('node:events');
    const {private:key,cert}=await require('selfsigned').generate([{name:'commonName',value:'localhost'}],
      {keyType:'ec',curve:'P-256',algorithm:'sha256'});
    const [a,b]=duplexPair();
    const opts={key,cert,ca:cert,minVersion:'TLSv1.3',maxVersion:'TLSv1.3',ALPNProtocols:['uni-remote/video-2']};
    const server=new tls.TLSSocket(a,{...opts,isServer:true,requestCert:true});
    // b is an in-memory stream. No underlying TCP listener or network dial.
    const client=tls.connect({...opts,socket:b,servername:'localhost'});
    const [pipe,producer]=duplexPair();
    t.after(()=>{for(const s of [server,client,pipe,producer,a,b]) s.destroy();});
    await Promise.all([once(server,'secure'),once(client,'secureConnect')]);
    assert.throws(()=>shapeLoopback(server,'controlled'),/established/);
    const addresses={localAddress:'127.0.0.1',remoteAddress:'127.0.0.1',localPort:9201,remotePort:9202};
    for(const [name,value] of Object.entries(addresses)) Object.defineProperty(server,name,{value});
    const bridge=shapeLoopback(server,'controlled');
    t.after(()=>bridge.destroy());
    assert.equal(bridge._handle,undefined);
    bridge.pipe(pipe).pipe(bridge);
    async function consume(stream,expected) {
      const pieces=[];
      let count=0;
      for await(const bytes of stream.iterator({destroyOnReturn:false})) {
        count+=bytes.length;pieces.push(bytes);
        if(count>=expected.length) break;
      }
      assert.deepEqual(Buffer.concat(pieces),expected);
    }
    const source=Buffer.concat(Array.from({length:96},(_,i)=>Buffer.alloc(24576,i)));
    const ack=Buffer.alloc(72*40,7);
    const checked=Promise.all([consume(client,source),consume(producer,ack)]);
    for(let i=0;i<ack.length;i+=72) client.write(ack.subarray(i,i+72));
    for(let i=0;i<source.length;i+=24576) {
      if(!producer.write(source.subarray(i,i+24576))) await once(producer,'drain');
    }
    await checked;
    bridge.unpipe(pipe);pipe.unpipe(bridge);
    server.destroy();
    await tick();
    assert(bridge.destroyed);
  });

test('disconnect while backpressured settles pending writers and removes internal listeners',async t=>{
  const {bridge,wire,clock,sent}=fixture(t);
  clock.advance(185);
  let settled=0;
  bridge.write(Buffer.alloc(1024*1024),error=>{assert(error);settled++;});
  bridge.write('still buffered',error=>{assert(error);settled++;});
  wire.push(Buffer.alloc(1024*1024));
  await tick();
  wire.destroy();
  await tick();
  clock.advance(2000);
  assert.equal(settled,2);
  assert.equal(sent.length,0);
  assert.equal(clock.pending,0);
  for(const event of ['data','error','drain','close']) assert.equal(wire.listenerCount(event),0);
});
