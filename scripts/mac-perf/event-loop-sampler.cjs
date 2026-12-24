'use strict';
// Only the isolated two-machine fixtures import this module. The histogram
// measures time between libuv probes, INCLUDING the nominal 1 ms period. Do
// not subtract that constant or infer a process pause from an empty bucket.
const {performance,monitorEventLoopDelay}=require('node:perf_hooks');
const RESOLUTION_MS=1;
const profiles=new Map([[2560,1440,'1440p'],[2560,1600,'1600p'],[3024,1964,'1964p'],
  [3520,1980,'1980p'],[3840,2160,'4k']].map(([w,h,label])=>[w+'x'+h,label]));
const ms=n=>Number.isFinite(n) && n>=0 && n<=210000 ? Math.round(n*1000)/1000 : null;

function profileFor(format) {
  const {width,height,fps}=format??{};
  const label=Number.isInteger(width) && Number.isInteger(height) && profiles.get(width+'x'+height);
  if (!label || ![60,120].includes(fps) || (width===3520 && fps!==120))
    throw Error('Unexpected LAN loop fixture format');
  return label+fps;
}

// ELU counts time the Node loop was active, not time spent on CPU. An
// embedded loop may not expose idle accounting. Never turn absence into 0%.
function utilization(previous,next,interval) {
  const idle=next?.idle-previous?.idle, active=next?.active-previous?.active;
  const total=idle+active;
  if (!(idle>=0 && active>=0 && total>0) || !Number.isFinite(total) ||
      Math.abs(total-interval)>Math.max(5,interval*.01)) return null;
  return Math.round(active/total*1e6)/1e6;
}
function cpuTime(previous,next) {
  // Whole-process CPU across all threads. A busy native host can exceed
  // one full core, so cpuMs can legitimately exceed intervalMs.
  const user=next?.user-previous?.user, system=next?.system-previous?.system;
  if (user<0 || system<0 || !Number.isSafeInteger(user+system)) return null;
  return (user+system)/1000;
}
const runtime={
  create:()=>monitorEventLoopDelay({resolution:RESOLUTION_MS}),
  now:()=>performance.now(),
  cpu:()=>process.cpuUsage(),
  elu:()=>performance.eventLoopUtilization(),
  // stderr only. A reference encoder may leave a progress line unfinished.
  write:line=>process.stderr.write('\n'+line+'\n')
};
function sampler(role,format,io=runtime) {
  if (role!=='host' && role!=='viewer') throw Error('Unexpected loop observer role');
  const profile=profileFor(format);
  const histogram=io.create();
  const read=()=>({now:io.now(),cpu:io.cpu(),elu:io.elu()});
  let previous=read(),ordinal=0,closed=false;
  const start=previous.now;
  histogram.enable();
  function stop(){
    if (closed) return;
    closed=true;
    histogram.disable();
  }
  function sample(hostSampleId=null) {
    if (closed) return;
    // A native callback drives every sample. No independent reporting timer
    // that can drift by a frame or race session teardown is needed here.
    const current=read();
    const interval=current.now-previous.now;
    const elapsedMs=ms(current.now-start),intervalMs=ms(interval);
    if (elapsedMs==null || !intervalMs || ordinal>=64 ||
        (hostSampleId!==null && (role!=='host' || !Number.isSafeInteger(hostSampleId) || hostSampleId<1))) {
      stop();
      throw Error('Invalid LAN loop fixture sample');
    }
    const ticks=histogram.count;
    const hasTicks=Number.isSafeInteger(ticks) && ticks>0;
    const row={role,profile,ordinal:++ordinal,hostSampleId,elapsedMs,intervalMs,
      resolutionMs:RESOLUTION_MS,ticks:hasTicks?ticks:0,
      p50Ms:hasTicks?ms(histogram.percentile(50)/1e6):null,
      p95Ms:hasTicks?ms(histogram.percentile(95)/1e6):null,
      maxMs:hasTicks?ms(histogram.max/1e6):null,
      utilization:utilization(previous.elu,current.elu,interval),
      cpuMs:cpuTime(previous.cpu,current.cpu)};
    histogram.reset();
    previous=current;
    io.write('UR_LOOP '+JSON.stringify(row));
  }
  return {sample,stop};
}

// The service creates a fresh bridge for every profile. Take the ordinal
// after the original callback returns. If the controller filtered a report,
// its measurement has no corresponding CSV hostSampleId.
function observeHost(bridge,hostId,io) {
  const open=options=>{
    if (options?.role!=='host' || options.authentication!==false)
      throw Error('Ordinary LAN host fixture required');
    const meter=sampler('host',options.format,io);
    try {
      const media=bridge({...options,onSample:sample=>{
        const before=hostId()??0;
        options.onSample(sample);
        const after=hostId();
        meter.sample(after===before+1?after:null);
      }});
      return {...media,stop(){meter.stop();media.stop();}};
    } catch (error) {
      meter.stop();
      throw error;
    }
  };
  return Object.defineProperty(open,'localCursor',{value:bridge.localCursor});
}
module.exports={sampler,observeHost};
