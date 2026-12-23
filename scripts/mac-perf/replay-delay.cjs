'use strict';
// Test host only, after peer authentication and video proof. The adapter
// never opens sockets, parses messages, or changes the underlying TCP stack.
const {Duplex,Writable}=require('node:stream');
const {TLSSocket}=require('node:tls');
const {performance}=require('node:perf_hooks');
const {VIDEO_ALPN}=require('../../src/main/media-tls.cjs');
const realClock={now:()=>performance.now(),setTimeout,clearTimeout};
const port=n=>Number.isInteger(n) && n>=1 && n<=65535;

// Each byte has a 2 ms transit floor. Only the outgoing path is unavailable
// for the last 65 ms of each 250 ms period and [6040,6360) in each 12 s.
// These are intervals of wall time, not serial delays applied per chunk.
function due(time,controlled) {
  if (!controlled) return time;
  const position=time%12000, slot=time%250;
  if (position>=6040 && position<6360) return time+6360-position;
  return slot>=185 ? time+250-slot : time;
}

function lane(clock,start,controlled,send,abort) {
  const pending=[];
  let bytes=0,timer=null,blocked=false,closed=false,held,finish;
  const now=()=>clock.now()-start;
  function pump() {
    if (closed || blocked || timer!==null) return;
    while (pending.length) {
      const t=now();
      const ms=due(Math.max(t,pending[0].at),controlled)-t;
      if (ms>0) {
        timer=clock.setTimeout(()=>{timer=null;pump();},Math.ceil(ms));
        break;
      }
      const {data}=pending.shift();
      bytes-=data.length;
      try {blocked=!send(data);} catch (error) {abort(error);return;}
      if (closed || blocked) return;
    }
    if (held && bytes<1024*1024 && pending.length<512) {
      const resume=held;held=undefined;resume();
    }
    if (finish && !pending.length && !closed) {
      const done=finish;finish=undefined;done();
    }
  }
  return {
    write(chunk,_encoding,done) {
      if (closed) return done(Error('Closed replay stream'));
      if (!chunk.length) return done();
      if (bytes+chunk.length>8*1024*1024+72) return done(Error('Replay queue limit'));
      // The producer can reuse its storage immediately after acceptance.
      // Delay fragments in parallel. Stop accepting when the sink is blocked
      // or one direction accumulates 1 MiB or 512 fragments.
      pending.push({data:Buffer.from(chunk),at:now()+2});
      bytes+=chunk.length;
      const wait=blocked || bytes>=1024*1024 || pending.length>=512;
      if (wait) held=done;
      pump();
      if (!wait) done();
    },
    resume() {blocked=false;pump();},
    end(done) {finish=done;pump();},
    stop(error) {
      closed=true;
      if (timer!==null) clock.clearTimeout(timer);
      timer=null;pending.length=bytes=0;
      const stop=held || finish;
      held=finish=undefined;
      stop?.(error || Error('Closed replay stream'));
    }
  };
}

// clock, when supplied by tests, provides monotonic now() in milliseconds,
// setTimeout(fn,ms) and clearTimeout(id). Time zero is the wrapper creation.
function shapeLoopback(socket,scenario,clock=realClock) {
  if (!(socket instanceof TLSSocket) || socket.encrypted!==true || socket.readyState!=='open' ||
      socket.connecting || socket.destroyed || !socket.readable || !socket.writable ||
      socket.localAddress!=='127.0.0.1' || socket.remoteAddress!=='127.0.0.1' ||
      !port(socket.localPort) || !port(socket.remotePort) || socket.localPort===socket.remotePort ||
      socket.alpnProtocol!==VIDEO_ALPN || socket.getProtocol()!=='TLSv1.3' || socket.isSessionReused())
    throw Error('Expected an established loopback video TLS connection');
  if (scenario==='normal') return socket;
  if (scenario!=='controlled') throw Error('Unknown replay scenario');
  const start=clock.now();
  const abort=error=>bridge.destroy(error);
  const upload=lane(clock,start,true,chunk=>socket.write(chunk),abort);
  const feedback=lane(clock,start,false,chunk=>bridge.push(chunk),abort);
  const sink=new Writable({
    write:feedback.write,
    final(done) {feedback.end(error=>{if (!error) bridge.push(null);done(error);});}
  });
  const bridge=new Duplex({
    allowHalfOpen:false,
    read:feedback.resume,
    write:upload.write,
    final(done) {upload.end(error=>error ? done(error) : socket.end(done));},
    destroy(error,done) {
      socket.off('drain',upload.resume);
      socket.off('close',close);
      socket.off('error',abort);
      socket.unpipe(sink);
      sink.destroy();
      upload.stop(error);feedback.stop(error);
      socket.destroy();
      done(error);
    }
  });
  function close() {bridge.destroy();}
  // The native consumer watches the authenticated socket's close event.
  // Also expose stream errors to any explicit diagnostic listener.
  bridge.on('error',()=>{});
  sink.on('error',abort);
  socket.on('error',abort);
  socket.once('close',close);
  socket.on('drain',upload.resume);
  socket.pipe(sink);
  return bridge;
}
module.exports={shapeLoopback};
