'use strict';
const {performance}=require('node:perf_hooks');

// A single 25 ms timer tracks the positive overrun between consecutive Node
// callbacks. This is sampled scheduling delay, not total time spent on CPU.
// Reuse that timer for a sampled high-water mark of the host TCP send buffer.
const PERIOD_MS=25;
function observeRelay({viewer,pipe,socket,readBuffered},now=()=>performance.now()) {
  const trackPause=!viewer && typeof socket.writableNeedDrain==='boolean' &&
    typeof socket.on==='function' && typeof socket.off==='function' &&
    typeof pipe?.on==='function' && typeof pipe.off==='function';
  let last=now(),maxDelay,peak,pausedAt,blocked=0,stopped=false;
  function remember(bytes) {
    if (Number.isInteger(bytes) && bytes>=0 && bytes<=0xffffffff && (peak===undefined || bytes>peak))
      peak=bytes;
  }
  function tick() {
    if (stopped) return;
    const t=now();
    maxDelay=Math.max(maxDelay??0,t-last-PERIOD_MS);
    last=t;
    if (!viewer) remember(readBuffered?.());
  }
  // Observe pipe()'s own flow control. Never read, pause, resume or write
  // either stream. A pause unrelated to TLS backpressure does not count.
  function pause() {
    if (socket.writableNeedDrain && pausedAt===undefined) pausedAt=now();
  }
  function resume() {
    if (pausedAt===undefined) return;
    blocked+=now()-pausedAt;
    pausedAt=undefined;
  }
  if (trackPause) {
    pipe.on('pause',pause);
    pipe.on('resume',resume);
    socket.on('drain',resume);
  }
  const timer=setInterval(tick,PERIOD_MS);
  timer.unref?.();
  function sample(row) {
    if (stopped) return;
    if (maxDelay!==undefined && maxDelay<=30000)
      row[viewer?'viewerLoopLagMaxMs':'hostLoopLagMaxMs']=maxDelay;
    maxDelay=undefined;
    if (viewer) return;
    remember(row.tcpBufferedBytes);
    if (peak!==undefined) row.tcpPeakBufferedBytes=peak;
    peak=undefined;
    if (!trackPause) return;
    if (pausedAt!==undefined) {
      const t=now();
      blocked+=t-pausedAt;
      pausedAt=t;
    }
    if (blocked>=0 && blocked<=30000) row.relayBlockedMs=blocked;
    blocked=0;
  }
  function stop() {
    if (stopped) return;
    stopped=true;
    clearInterval(timer);
    if (trackPause) {
      pipe.off('pause',pause);
      pipe.off('resume',resume);
      socket.off('drain',resume);
    }
  }
  return {sample,stop};
}
module.exports={observeRelay};
