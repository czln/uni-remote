const test=require('node:test');
const assert=require('node:assert/strict');
test('LAN bitrate hint updates primary codec parameters only and survives retries', async()=>{
  const {lanAnswer}=await import('../src/renderer/media.mjs');
  const sdp='v=0\r\na=rtpmap:98 H265/90000\r\na=fmtp:98 level-id=93\r\na=rtpmap:99 rtx/90000\r\na=fmtp:99 apt=98\r\n';
  const q={width:2560,height:1600,fps:60};
  const result=lanAnswer(sdp,q);
  assert.equal(result,sdp.replace('level-id=93','level-id=93;x-google-start-bitrate=10240'));
  assert.equal(lanAnswer(result,q),result);
  assert.match(lanAnswer(sdp,{...q,fps:120}),/x-google-start-bitrate=16000\r\n/);
});
test('scaled desktop uses only visible video and releases dragged buttons at edge', async()=>{
  const {mapPoint}=await import('../src/renderer/pointer.mjs');
  const rect={left:12,top:9,width:800,height:800};
  assert.equal(mapPoint(rect,1920,1080,412,24),null);
  assert.deepEqual(mapPoint(rect,1920,1080,412,409),{x:.5,y:.5});
  assert.deepEqual(mapPoint(rect,1920,1080,412,8,true),{x:.5,y:0});
  assert.equal(mapPoint(rect,500,750,15,100),null);
  assert.equal(mapPoint(rect,0,0,12,9),null);
});
test('stats calculate real intervals, do not present requested rate as measured rate',async()=>{
  const {receiverStats}=await import('../src/renderer/telemetry.mjs');
  const prev={timestamp:10,framesDecoded:5,packetsReceived:2,packetsLost:1,bytesReceived:0};
  const now={id:'video',type:'inbound-rtp',kind:'video',timestamp:2010,framesDecoded:95,packetsReceived:200,packetsLost:3,bytesReceived:1000000};
  const report=new Map([['video',now],['pair',{type:'candidate-pair',nominated:true,state:'succeeded',currentRoundTripTime:.012}]]);
  const metrics=receiverStats(report,new Map([['video',{...prev,id:'video',type:'inbound-rtp',kind:'video'}]]));
  assert.equal(metrics.fps,45);assert.equal(metrics.loss,1);
  assert.equal(metrics.rtt,12);assert.equal(metrics.mbps,4);
});
