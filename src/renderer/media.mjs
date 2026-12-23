// Chromium starts bandwidth discovery conservatively. Give the sender a LAN
// estimate for its first high-resolution keyframe, not a bitrate floor.
export function lanAnswer(sdp,{width,height,fps}) {
  const kbps=Math.min(16000,Math.max(4000,Math.round(width*height*fps/24000)));
  const payloads=new Set([...sdp.matchAll(/^a=rtpmap:(\d+) (?:H26[45]|VP[89]|AV1)\/90000\r?$/gim)].map(m=>m[1]));
  return sdp.replace(/^a=fmtp:(\d+) [^\r\n]+/gm,(line,id)=>
    payloads.has(id) && !line.includes('x-google-start-bitrate') ? line+';x-google-start-bitrate='+kbps : line);
}
export function sampleStats(report,previous) {
  const entries=[...report.values()];
  const rx=entries.find(t=>t.type==='inbound-rtp' && t.kind==='video');
  if (!rx) return;
  const transport=entries.find(t=>t.type==='transport');
  const pair=report.get(transport?.selectedCandidatePairId) ||
    entries.find(t=>t.type==='candidate-pair' && t.nominated && t.state==='succeeded');
  const dt=previous?(rx.timestamp-previous.timestamp)/1000:0;
  const delta=k=>Math.max(0,rx[k]-previous?.[k]);
  const received=delta('packetsReceived'), lost=delta('packetsLost');
  return {raw:rx,metrics:{width:rx.frameWidth,height:rx.frameHeight,
    fps:dt>0 ? delta('framesDecoded')/dt : rx.framesPerSecond,
    mbps:dt>0 ? delta('bytesReceived')*8/1e6/dt : null,
    loss:lost+received ? 100*lost/(lost+received):null,
    rtt:Number.isFinite(pair?.currentRoundTripTime)?pair.currentRoundTripTime*1000:null}};
}

// Electron resolves a native screen ID selected by the main process. Never ask for a camera.
export async function captureDesktop({settings:q,sourceId}) {
  if (!sourceId?.startsWith('screen:')) throw Error('找不到主屏，请检查显示器和系统录屏授权。');
  const desktop={chromeMediaSource:'desktop',chromeMediaSourceId:sourceId};
  return navigator.mediaDevices.getUserMedia({audio:false,video:{mandatory:{
    ...desktop,maxWidth:q.width,maxHeight:q.height,maxFrameRate:q.fps
  }}});
}
export function startMedia({id,role,settings,sourceId}, video, send, stats, capture=captureDesktop) {
  const pc=new RTCPeerConnection({iceServers:[],bundlePolicy:'max-bundle'});
  const host=role==='host';
  let stream,closed=false, timer,previous, pending=[], started=false;
  const tell=(action,data)=>{ if (!closed) send(action,data,id); };
  function fail(error) {
    if (closed) return;
    console.warn('Media session:',error.name,error.message);
    tell('failure',error.name==='NotAllowedError'?'录屏权限不足，请在被控端授权后重启应用。':
      error.name==='NotReadableError'?'无法读取主屏画面，请检查被控端显示器和录屏权限。':
      '无法建立视频流，请检查屏幕授权、显示器和局域网连接。');
    stop();
  }
  function stop(){
    if(closed) return;
    closed=true;
    clearInterval(timer);
    stream?.getTracks().forEach(t=>t.stop());
    pc.close();
    if(!host && video.srcObject===stream) video.srcObject=null;
  }
  pc.onconnectionstatechange=()=>{
    if (['failed','disconnected'].includes(pc.connectionState)) fail(Error('媒体链路断开'));
    else if(host && pc.connectionState==='connected') tell('mediaReady');
  };
  pc.onicecandidate=({candidate})=>{
    if(candidate && candidate.type==='host') tell('signal',{type:'ice',candidate:candidate.toJSON()});
  };
  pc.ontrack=({track,receiver})=>{
    if(host || closed || track.kind!=='video') return fail(Error('错误的视频轨道'));
    stream=new MediaStream([track]);
    if ('jitterBufferTarget' in receiver) {
      try { receiver.jitterBufferTarget=0; } catch { /* Optional latency hint. */ }
    }
    if ('playoutDelayHint' in receiver) {
      try { receiver.playoutDelayHint=0; } catch { /* Optional WebRTC extension. */ }
    }
    track.onended=()=>fail(Error('共享已停止'));
    video.srcObject=stream;
    // A hidden video may never receive a "presented" callback; watch decoded data.
    video.play().catch(fail);
    async function measure() {
      if(closed) return;
      const sample=sampleStats(await pc.getStats(),previous);
      if(!sample || closed) return;
      previous=sample.raw;
      if(!started && sample.raw.framesDecoded>0 && video.videoWidth>0) {
        started=true;
        tell('watching');
        clearInterval(timer); timer=setInterval(()=>measure().catch(fail),1000);
      }
      if(started) stats(sample.metrics);
    }
    timer=setInterval(()=>measure().catch(fail),150);
  };
  async function local(desc) {
    await pc.setLocalDescription(desc);
    tell('signal',{type:desc.type,sdp:desc.type==='answer'?lanAnswer(desc.sdp,settings):desc.sdp});
  }
  async function offer() {
    stream=await capture({settings,sourceId});
    if(closed) {stream.getTracks().forEach(t=>t.stop());return;}
    const track=stream.getVideoTracks()[0];
    track.onended=()=>fail(Error('主屏采集结束'));
    track.onmute=()=>fail(Error('主屏采集已暂停'));
    track.contentHint='detail';
    const target=Math.min(145e6,Math.max(8e6,settings.width*settings.height*settings.fps*0.2));
    const transceiver=pc.addTransceiver(track,{direction:'sendonly',streams:[stream],sendEncodings:[{
      maxBitrate:Math.round(target),maxFramerate:settings.fps
    }]});
    const {sender}=transceiver;
    // Keep fallback codecs for mixed platforms. Prefer formats with hardware
    // encoders on Apple silicon and recent Windows GPUs when Chromium lists them.
    const codecs=RTCRtpSender.getCapabilities('video')?.codecs || [];
    const priority=c=>({'video/h265':1,'video/h264':0}[c.mimeType.toLowerCase()]??2);
    if (codecs.length) transceiver.setCodecPreferences([...codecs].sort((a,b)=>priority(a)-priority(b)));
    const options=sender.getParameters();
    options.degradationPreference='maintain-resolution';
    await sender.setParameters(options);
    await local(await pc.createOffer());
  }
  async function accept(signal) {
    if(closed) return;
    if(signal.type==='ice') {
      if(!pc.remoteDescription) pending.push(signal.candidate);
      else await pc.addIceCandidate(signal.candidate);
      if(pending.length>128) throw Error('过多网络候选');
      return;
    }
    await pc.setRemoteDescription({type:signal.type,sdp:signal.sdp});
    if(!host) await local(await pc.createAnswer());
    for(const candidate of pending) await pc.addIceCandidate(candidate);
    pending=[];
  }
  let queue=host ? offer().catch(fail) : Promise.resolve();
  return {stop,signal(data) {queue=queue.then(()=>accept(data)).catch(fail);}};
}
