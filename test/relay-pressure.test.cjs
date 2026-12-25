'use strict';
// Inert stream emitters only. No native or network handles.
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {observeRelay}=require('../src/main/relay-pressure.cjs');

function fixture(t,options={}) {
  t.mock.timers.enable({apis:['setInterval']});
  const pipe=new EventEmitter(),socket=Object.assign(new EventEmitter(),{writableNeedDrain:false});
  let at=0,bytes,reads=0;
  const meter=observeRelay({pipe,socket,viewer:false,readBuffered:()=>{reads++;return bytes;},...options},()=>at);
  t.after(meter.stop);
  return {pipe,socket,
    sample(row={}){meter.sample(row);return row;},
    time(ms){at=ms;},
    tick(ms,n){at=ms;bytes=n;t.mock.timers.tick(25);},
    stop:meter.stop,reads:()=>reads};
}

test('host reports peak buffer and loop overrun per interval, omitting unsupported samples',t=>{
  const f=fixture(t);
  assert.deepEqual(f.sample(),{relayBlockedMs:0});
  f.tick(25,125);
  f.tick(63,50);
  f.tick(89,undefined);
  assert.deepEqual(f.sample({tcpBufferedBytes:10}),
    {tcpBufferedBytes:10,tcpPeakBufferedBytes:125,hostLoopLagMaxMs:13,relayBlockedMs:0});
  f.tick(114,0);
  assert.deepEqual(f.sample(),{tcpPeakBufferedBytes:0,hostLoopLagMaxMs:0,relayBlockedMs:0});
  f.tick(139,42);
  assert.equal(f.sample({tcpBufferedBytes:80}).tcpPeakBufferedBytes,80);
  f.tick(164,undefined);
  assert.deepEqual(f.sample(),{hostLoopLagMaxMs:0,relayBlockedMs:0});
});

test('only TLS-induced pauses contribute, with drain, resume and cross-report time accounted once',t=>{
  const f=fixture(t);
  f.pipe.emit('pause');
  f.time(10);
  f.pipe.emit('resume');
  f.socket.writableNeedDrain=true;
  f.pipe.emit('pause');
  f.time(20);
  f.pipe.emit('pause');
  f.time(25);
  assert.equal(f.sample().relayBlockedMs,15);
  f.time(35);
  f.socket.writableNeedDrain=false;
  f.socket.emit('drain');
  f.time(38);
  f.pipe.emit('resume');
  f.socket.writableNeedDrain=true;
  f.pipe.emit('pause');
  f.time(45);
  f.pipe.emit('resume');
  f.time(50);
  f.socket.emit('drain');
  assert.equal(f.sample().relayBlockedMs,17);
  assert.equal(f.sample().relayBlockedMs,0);
  f.stop();
  f.stop();
  assert.deepEqual(f.pipe.eventNames(),[]);
  assert.deepEqual(f.socket.eventNames(),[]);
  f.tick(90,5);
  assert.equal(f.reads(),0);
  assert.deepEqual(f.sample(),{});
});

test('viewer observes only its local loop and cannot report host pressure',t=>{
  const f=fixture(t,{viewer:true});
  f.tick(25,456);
  f.tick(56,999);
  assert.equal(f.reads(),0);
  assert.deepEqual(f.pipe.eventNames(),[]);
  assert.deepEqual(f.socket.eventNames(),[]);
  assert.deepEqual(f.sample(),{viewerLoopLagMaxMs:6});
});

test('missing stream signals and out-of-range observations stay unavailable',t=>{
  const f=fixture(t,{pipe:{},socket:{}});
  f.tick(30050,2**32);
  assert.deepEqual(f.sample(),{});
  f.tick(30080,undefined);
  assert.deepEqual(f.sample(),{hostLoopLagMaxMs:5});
});
