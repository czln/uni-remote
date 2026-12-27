'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {EventEmitter}=require('node:events');
const {normalizeHudFrame,createHudOverlayController}=require('../src/main/hud-overlay.cjs');

// Mirrors Viewer.mm + Shader.h exact NDC and SDF math.
function computeHudUniform(hudRect,boundsW,boundsH,outputW,outputH) {
  const sx=outputW/boundsW;
  const sy=outputH/boundsH;
  const scale=0.5*(sx+sy);
  const hx=hudRect[0]*sx;
  const hy=hudRect[1]*sy;
  const hw=hudRect[2]*sx;
  const hh=hudRect[3]*sy;
  return {
    rectNdc:[
      2*hx/outputW-1,
      1-2*hy/outputH,
      2*(hx+hw)/outputW-1,
      1-2*(hy+hh)/outputH
    ],
    sizePx:[hw,hh],
    radiusPx:13*scale
  };
}

function evalHudSdfAlpha(u,v,sizeW,sizeH,radiusPx) {
  const halfW=Math.max(sizeW*0.5,0.5);
  const halfH=Math.max(sizeH*0.5,0.5);
  const r=Math.max(0,Math.min(radiusPx,Math.min(halfW,halfH)));
  const px=(u-0.5)*sizeW;
  const py=(v-0.5)*sizeH;
  const qx=Math.abs(px)-(halfW-r);
  const qy=Math.abs(py)-(halfH-r);
  const outLen=Math.hypot(Math.max(qx,0),Math.max(qy,0));
  const inDist=Math.min(Math.max(qx,qy),0);
  const dist=outLen+inDist-r;
  const t=Math.max(0,Math.min(1,(-dist-(-0.75))/(0.75-(-0.75))));
  return t*t*(3-2*t);
}

// Lightweight mock CPU 2D Canvas that records drawing calls, verifies willReadFrequently:true,
// and fills an RGBA pixel buffer (with known #111824 backdrop color) for getImageData().
function createMockCanvasFactory() {
  const created=[];
  function createCanvas() {
    const ops=[];
    const texts=[];
    let contextArgs=null;
    const canvas={
      width:0,
      height:0,
      isConnected:false,
      get ops(){return ops;},
      get texts(){return texts;},
      get contextArgs(){return contextArgs;},
      getContext(kind,opts) {
        contextArgs=[kind,opts];
        if (kind!=='2d') return null;
        return {
          font:'',
          fillStyle:'',
          strokeStyle:'',
          lineWidth:1,
          lineCap:'butt',
          lineJoin:'miter',
          textAlign:'left',
          textBaseline:'alphabetic',
          globalAlpha:1,
          save(){ops.push(['save']);},
          restore(){ops.push(['restore']);},
          setTransform(...a){ops.push(['setTransform',...a]);},
          translate(x,y){ops.push(['translate',x,y]);},
          beginPath(){ops.push(['beginPath']);},
          closePath(){ops.push(['closePath']);},
          rect(x,y,w,h){ops.push(['rect',x,y,w,h]);},
          clip(){ops.push(['clip']);},
          moveTo(x,y){ops.push(['moveTo',x,y]);},
          lineTo(x,y){ops.push(['lineTo',x,y]);},
          arcTo(x1,y1,x2,y2,r){ops.push(['arcTo',x1,y1,x2,y2,r]);},
          arc(x,y,r,s,e){ops.push(['arc',x,y,r,s,e]);},
          fill(){ops.push(['fill',this.fillStyle]);},
          stroke(){ops.push(['stroke',this.strokeStyle]);},
          setLineDash(d){ops.push(['setLineDash',d]);},
          fillRect(x,y,w,h){ops.push(['fillRect',x,y,w,h,this.fillStyle]);},
          fillText(text,x,y){
            texts.push({text:String(text),x,y,fillStyle:this.fillStyle,font:this.font});
            ops.push(['fillText',String(text),x,y]);
          },
          measureText(text){return {width:String(text).length*6};},
          createLinearGradient(){return {addColorStop(){}};},
          getImageData(x,y,w,h) {
            assert.equal(x,0);
            assert.equal(y,0);
            assert.equal(w,canvas.width);
            assert.equal(h,canvas.height);
            // Return straight-alpha RGBA (#111824 = R:0x11, G:0x18, B:0x24, A:0xff) with a
            // distinct test pixel at (1,0) carrying semi-transparent straight alpha (0xaa,0xbb,0xcc,0x80).
            const data=new Uint8ClampedArray(w*h*4);
            for (let i=0;i<data.length;i+=4) {
              data[i]=0x11;
              data[i+1]=0x18;
              data[i+2]=0x24;
              data[i+3]=0xff;
            }
            if (w*h>=2) {
              data[4]=0xaa; data[5]=0xbb; data[6]=0xcc; data[7]=0x80;
            }
            return {width:w,height:h,data};
          }
        };
      }
    };
    created.push(canvas);
    return canvas;
  }
  return {createCanvas,created};
}

test('production source code contains ZERO calls or references to webContents.capturePage()',()=>{
  const srcRoot=path.resolve(__dirname,'../src');
  const files=fs.readdirSync(srcRoot,{recursive:true}).filter(f=>/\.[cm]js$/.test(f));
  for (const rel of files) {
    const content=fs.readFileSync(path.join(srcRoot,rel),'utf8');
    assert.equal(/\bcapturePage\s*\(/.test(content),false,`src/${rel} must never call capturePage()`);
  }
  const overlaySrc=fs.readFileSync(path.resolve(__dirname,'../src/main/hud-overlay.cjs'),'utf8');
  assert.doesNotMatch(overlaySrc,/webContents/);
});

test('rgbaToBgraInPlace swaps R<->B preserving straight alpha for aligned and unaligned buffers',async()=>{
  const {rgbaToBgraInPlace}=await import('../src/renderer/hud-canvas.mjs');

  // Aligned Uint8ClampedArray (fast Uint32Array path on little-endian)
  const rgba=new Uint8ClampedArray([
    0x11, 0x18, 0x24, 0xff,
    0xaa, 0xbb, 0xcc, 0x80,
    0x00, 0x55, 0xff, 0x01
  ]);
  const bgra=rgbaToBgraInPlace(rgba);
  assert.ok(bgra instanceof Uint8Array);
  assert.equal(bgra.buffer,rgba.buffer,'converts in place with zero extra allocation');
  assert.deepEqual([...bgra],[
    0x24, 0x18, 0x11, 0xff,
    0xcc, 0xbb, 0xaa, 0x80,
    0xff, 0x55, 0x00, 0x01
  ]);

  // Unaligned view (byteOffset = 2 -> exercises scalar byte-swap path)
  const raw=new ArrayBuffer(12);
  const view=new Uint8Array(raw,2,8);
  view.set([0x10, 0x20, 0x30, 0x40, 0xde, 0xad, 0xbe, 0xef]);
  const swapped=rgbaToBgraInPlace(view);
  assert.equal(swapped.byteOffset,2);
  assert.deepEqual([...swapped],[0x30, 0x20, 0x10, 0x40, 0xbe, 0xad, 0xde, 0xef]);

  // Rejects non-4-byte-aligned length or non-byte views
  assert.throws(()=>rgbaToBgraInPlace(new Uint8Array(3)),TypeError);
  assert.throws(()=>rgbaToBgraInPlace(new Uint16Array(4)),TypeError);
});

test('computeHudCanvasSize scales cleanly across 1x/2x/3x/fractional DPR and enforces 4096px cap',async()=>{
  const {computeHudCanvasSize}=await import('../src/renderer/hud-canvas.mjs');

  assert.deepEqual(computeHudCanvasSize(440,500,1),{
    dipWidth:440,dipHeight:500,width:440,height:500,dpr:1,scaleX:1,scaleY:1
  });
  assert.deepEqual(computeHudCanvasSize(440,500,2),{
    dipWidth:440,dipHeight:500,width:880,height:1000,dpr:2,scaleX:2,scaleY:2
  });
  assert.deepEqual(computeHudCanvasSize(440,500,3),{
    dipWidth:440,dipHeight:500,width:1320,height:1500,dpr:3,scaleX:3,scaleY:3
  });
  const frac=computeHudCanvasSize(441,501,1.5);
  assert.equal(frac.width,662);
  assert.equal(frac.height,752);

  // Oversized DPR (> 3) clamps to 3, and huge DIP height caps effectiveDpr to keep <= 4096px.
  const capped=computeHudCanvasSize(440,2500,3);
  assert.equal(capped.height,4096);
  assert.ok(capped.width<=4096 && capped.width>=1);

  // Invalid inputs return null.
  assert.equal(computeHudCanvasSize(0,500,2),null);
  assert.equal(computeHudCanvasSize(440,-1,2),null);
  assert.equal(computeHudCanvasSize(4097,100,1),null);
  assert.equal(computeHudCanvasSize(NaN,100,2),null);
});

test('createHudCanvasRenderer uses unattached willReadFrequently CPU canvas, outputs Retina BGRA, and tears down cleanly',async()=>{
  const {createHudCanvasRenderer}=await import('../src/renderer/hud-canvas.mjs');
  const fx=createMockCanvasFactory();
  const renderer=createHudCanvasRenderer({createCanvas:fx.createCanvas});

  assert.equal(renderer.isSupported(),true);
  assert.equal(fx.created.length,1);
  const canvas=fx.created[0];
  assert.equal(canvas.isConnected,false,'canvas must never be attached to DOM');
  assert.deepEqual(canvas.contextArgs,['2d',{alpha:true,willReadFrequently:true}]);

  const snapshot={
    status:{text:'实时监控',tone:'ok'},
    controls:{
      sync:{visible:true,state:'off',valueText:'关'},
      export:{disabled:false,label:'导出 CSV'}
    },
    meta:{
      feedback:'',
      res:{text:'3840 × 2160',missing:false},
      codec:{text:'H265',missing:false},
      hw:{text:'硬件编码',missing:false},
      decEff:{text:'硬件解码',missing:false},
      limit:{text:'Metal',missing:false,tone:'ok'},
      latest:{visible:true,text:'最新帧已启用',tone:'ok'},
      slots:{visible:true,text:'2 帧流水',tone:''},
      wifi:{visible:true,text:'5GHz Ch149 · 80MHz',tone:'ok'},
      sessionMeta:{text:'01:15 · 8,920 帧',missing:false}
    },
    wifiHint:{visible:true,severity:'warn',title:'检测到 AWDL 离信道卡顿',detail:'建议切换至信道 149（80 MHz）'},
    kpis:[
      {label:'解码帧率',val:'119.8',missing:false,unit:'FPS',sub:'呈现 119.8 FPS',subMissing:false,tone:''},
      {label:'延迟估算 P50',val:'14.2',missing:false,unit:'ms',sub:'P95 16.5 ms',subMissing:false,tone:''},
      {label:'当前视频 RTT',val:'3.1',missing:false,unit:'ms',sub:'控制 3.4 ms',subMissing:false,tone:''},
      {label:'输入后首帧 · ms',val:'18.4',missing:false,unit:'',sub:'P95 22.1 ms',subMissing:false,tone:''}
    ],
    charts:{
      fps:{
        title:'帧率 · FPS',yMax:120,emptyLabel:'暂无有效帧率采样',areaKey:'fps',xs:[0,0.5,1],
        series:[
          {key:'captureFps',label:'采集',legendText:'采集 120.0',missing:false,color:'#fbbf24',width:1.25,dash:[3.2,2.4],values:[119,120,120]},
          {key:'presentFps',label:'呈现',legendText:'呈现 119.8',missing:false,color:'#34d399',width:1.45,dash:[],values:[119,119.5,119.8]},
          {key:'fps',label:'解码',legendText:'解码 119.8',missing:false,color:'#4ea8ff',width:1.8,dash:[],areaTop:'rgba(78,168,255,0.24)',areaBot:'rgba(78,168,255,0.01)',values:[119,119.6,119.8]}
        ]
      },
      latency:{
        title:'延迟 · ms',yMax:40,emptyLabel:'暂无有效延迟采样',areaKey:'frameAgeMs',xs:[0,0.5,1],
        series:[
          {key:'frameAgeP95Ms',label:'P95',legendText:'P95 16.5 ms',missing:false,color:'#fb923c',width:1.3,dash:[3.2,2.4],values:[17,16.8,16.5]},
          {key:'rtt',label:'RTT',legendText:'RTT 3.1 ms',missing:false,color:'#2dd4bf',width:1.35,dash:[1.6,2.1],values:[3.2,3.0,3.1]},
          {key:'frameAgeMs',label:'P50',legendText:'P50 14.2 ms',missing:false,color:'#a78bfa',width:1.8,dash:[],areaTop:'rgba(167,139,250,0.24)',areaBot:'rgba(167,139,250,0.01)',values:[14.8,14.5,14.2]}
        ]
      },
      windowText:'最近 3 次 · 2.0 s',
      noteText:'采集回调至实际呈现 · 估算',
      noteTone:''
    },
    pipeline:{
      targetText:'协商 120 FPS · 接收 3840×2160 · 呈现 3024×1898',
      stages:[
        {label:'采集',val:'120.0',missing:false,tone:''},
        {label:'编码',val:'120.0',missing:false,tone:''},
        {label:'发送',val:'120.0',missing:false,tone:''},
        {label:'接收',val:'119.9',missing:false,tone:''},
        {label:'解码',val:'119.8',missing:false,tone:''},
        {label:'呈现',val:'119.8',missing:false,tone:''}
      ]
    },
    delays:{
      cells:[
        {label:'采集耗时',val:'0.1 ms',missing:false,sub:null,tone:''},
        {label:'编码耗时',val:'5.4 ms',missing:false,sub:null,tone:''},
        {label:'解码耗时',val:'2.1 ms',missing:false,sub:null,tone:''},
        {label:'提交至呈现',val:'2.5 ms',missing:false,sub:null,tone:''}
      ]
    },
    visibleAge:{
      visible:true,
      cells:[
        {label:'可见帧龄 P95',val:'21.4 ms',missing:false},
        {label:'超过 50 ms',val:'0.00%',missing:false},
        {label:'超过 100 ms',val:'0.00%',missing:false},
        {label:'有效时长',val:'9.80 s',missing:false}
      ]
    },
    health:[
      {label:'丢帧 (增量)',val:'0',missing:false,sub:'窗口 0',subMissing:false,tone:''},
      {label:'源帧跳过',val:'0',missing:false,sub:'本期重传 0',subMissing:false,tone:''},
      {label:'收 / 发码率',val:'48.2 Mbps',missing:false,sub:'发 48.3 Mbps',subMissing:false,tone:''},
      {label:'距上一帧',val:'4 ms',missing:false,sub:'有新画面',subMissing:false,tone:''}
    ],
    flow:{
      visible:true,
      open:true,
      summaryText:'本期跳帧与传输明细',
      cells:[
        {label:'等待帧确认',val:'0',missing:false,tone:''},
        {label:'主控调度延误',val:'0.8 ms',missing:false,tone:''}
      ]
    }
  };

  const layoutHints={
    padX:10,
    scrollHeight:920,
    clientHeight:720,
    sections:{head:{y:8,h:28}},
    controls:{
      vsync:{x:230,y:9,w:78,h:26},
      export:{x:314,y:9,w:84,h:26},
      close:{x:404,y:9,w:26,h:26},
      flowSummary:{x:10,y:760,w:420,h:22}
    }
  };

  const frame=renderer.render(snapshot,{
    rect:[1060,60,440,720],
    dpr:2,
    scrollTop:40,
    layoutHints,
    hovered:'export'
  });
  assert.ok(frame);
  assert.equal(frame.width,880);
  assert.equal(frame.height,1440);
  assert.equal(frame.dpr,2);
  assert.deepEqual(frame.rect,[1060,60,440,720]);
  assert.equal(frame.bitmap.byteLength,880*1440*4);

  // Verify BGRA byte order (RGBA #111824 -> BGRA [0x24,0x18,0x11,0xff] and straight alpha preserved).
  assert.deepEqual([...frame.bitmap.subarray(0,8)],[0x24,0x18,0x11,0xff,0xcc,0xbb,0xaa,0x80]);

  // Verify key telemetry labels/values and Retina DPR transform were rendered.
  assert.deepEqual(canvas.ops.find(op=>op[0]==='setTransform'),['setTransform',2,0,0,2,0,0]);
  const drawn=canvas.texts.map(t=>t.text);
  for (const needle of ['性能调试','实时监控','3840 × 2160','119.8','14.2','3.1','5GHz Ch149 · 80MHz','检测到 AWDL 离信道卡顿','导出 CSV','垂直同步 关','可见帧龄 P95','主控调度延误']) {
    assert.ok(drawn.some(t=>t.includes(needle)),`expected HUD canvas text to include "${needle}"`);
  }

  // Reuses the same single offscreen canvas on subsequent frames and frees memory on destroy().
  const frame2=renderer.render({...snapshot,meta:{...snapshot.meta,feedback:'已导出本次会话的性能采样。'}},{
    rect:[1060,60,440,720],dpr:2
  });
  assert.equal(fx.created.length,1);
  assert.ok(frame2.bitmap.byteLength===880*1440*4);
  renderer.destroy();
  assert.equal(canvas.width,0);
  assert.equal(canvas.height,0);
});

test('normalizeHudFrame validates BGRA Buffer/Uint8Array payloads and rejects malformed frames',()=>{
  const buf=Buffer.alloc(880*1000*4,0x7f);
  const ok1=normalizeHudFrame({bitmap:buf,width:880,height:1000,rect:[1060,60,440,500],dpr:2});
  assert.ok(ok1);
  assert.equal(ok1.bitmap,buf);
  assert.equal(ok1.width,880);
  assert.equal(ok1.height,1000);
  assert.deepEqual(ok1.rect,[1060,60,440,500]);
  assert.equal(ok1.dpr,2);

  // Uint8Array with non-zero byteOffset is wrapped zero-copy into a Buffer.
  const backing=new ArrayBuffer(72);
  const sub=new Uint8Array(backing,8,4*4*4);
  sub[0]=0x24; sub[1]=0x18; sub[2]=0x11; sub[3]=0xff;
  const ok2=normalizeHudFrame({bitmap:sub,width:4,height:4,rect:[10,20,2,2]});
  assert.ok(ok2);
  assert.ok(Buffer.isBuffer(ok2.bitmap));
  assert.equal(ok2.bitmap.buffer,backing);
  assert.equal(ok2.bitmap.byteOffset,8);
  assert.deepEqual([...ok2.bitmap.subarray(0,4)],[0x24,0x18,0x11,0xff]);

  // Rejects mismatched size, oversized dims, bad rect, bad dpr, non-byte views.
  assert.equal(normalizeHudFrame(null),null);
  assert.equal(normalizeHudFrame({bitmap:Buffer.alloc(12),width:2,height:2,rect:[0,0,2,2]}),null);
  assert.equal(normalizeHudFrame({bitmap:Buffer.alloc(4097*4),width:4097,height:1,rect:[0,0,10,10]}),null);
  assert.equal(normalizeHudFrame({bitmap:Buffer.alloc(16),width:2,height:2,rect:[0,0,0,2]}),null);
  assert.equal(normalizeHudFrame({bitmap:Buffer.alloc(16),width:2,height:2,rect:[-1,0,2,2]}),null);
  assert.equal(normalizeHudFrame({bitmap:Buffer.alloc(16),width:2,height:2,rect:[0,0,2,2],dpr:0}),null);
  assert.equal(normalizeHudFrame({bitmap:new Uint16Array(8),width:2,height:2,rect:[0,0,2,2]}),null);
});

test('hud-overlay controller uploads CPU-canvas BGRA frames synchronously without capturePage() and clears cleanly',()=>{
  const uploads=[];
  let viewerReturns=true;
  const viewer={
    hudOverlay(bmp,w,h,rect) {
      uploads.push({bmp,w,h,rect});
      return viewerReturns;
    }
  };
  let allowed=true;
  const ctrl=createHudOverlayController({
    getViewer:()=>viewer,
    isAllowed:()=>allowed
  });

  // Windowed layout -> clears overlay and refuses frames.
  assert.equal(ctrl.onLayout([0,51,1512,898,1060,60,440,500],false),false);
  assert.equal(ctrl.isActive(),false);
  assert.deepEqual(uploads.at(-1),{bmp:null,w:0,h:0,rect:[0,0,0,0]});
  assert.equal(ctrl.onFrame({bitmap:new Uint8Array(880*1000*4),width:880,height:1000,rect:[1060,60,440,500],dpr:2}),false);
  assert.equal(uploads.length,1);

  // Fullscreen with bar hidden and HUD closed -> clears overlay.
  assert.equal(ctrl.onLayout([0,0,1512,949,0,0,0,0],true),false);
  assert.equal(ctrl.isActive(),false);

  // Fullscreen with bar hidden and HUD open -> activates and uploads immediately on onFrame.
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,60,440,500.25],true),true);
  assert.equal(ctrl.isActive(),true);
  assert.deepEqual(ctrl.currentRect(),[1060,60,440,501]);

  const raw=new Uint8Array(880*1002*4);
  raw[0]=0x24; raw[1]=0x18; raw[2]=0x11; raw[3]=0xff;
  assert.equal(ctrl.onFrame({bitmap:raw,width:880,height:1002,rect:[1060,60,440,501],dpr:2}),true);
  assert.equal(ctrl.hasFrame(),true);
  const last=uploads.at(-1);
  assert.ok(Buffer.isBuffer(last.bmp));
  assert.equal(last.w,880);
  assert.equal(last.h,1002);
  assert.deepEqual(last.rect,[1060,60,440,501]);
  assert.deepEqual([...last.bmp.subarray(0,4)],[0x24,0x18,0x11,0xff]);

  // Malformed frame clears native overlay so Viewer.mm falls back to _layer.mask (never stuck/blank).
  assert.equal(ctrl.onFrame({bitmap:new Uint8Array(123),width:880,height:1002,rect:[1060,60,440,501]}),false);
  assert.equal(ctrl.hasFrame(),false);
  assert.equal(uploads.at(-1).bmp,null);

  // Viewer failure clears native overlay; next good frame recovers.
  viewerReturns=false;
  assert.equal(ctrl.onFrame({bitmap:raw,width:880,height:1002,rect:[1060,60,440,501],dpr:2}),false);
  assert.equal(ctrl.hasFrame(),false);
  assert.equal(uploads.at(-1).bmp,null);
  viewerReturns=true;
  assert.equal(ctrl.onFrame({bitmap:raw,width:880,height:1002,rect:[1060,60,440,501],dpr:2}),true);
  assert.equal(ctrl.hasFrame(),true);

  // Revealing top bar (legacy vy = 51) clears immediately and rejects subsequent stale frames.
  assert.equal(ctrl.onLayout([0,51,1512,898,1060,111,440,501],true),false);
  assert.equal(ctrl.isActive(),false);
  assert.equal(ctrl.hasFrame(),false);
  assert.equal(uploads.at(-1).bmp,null);
  const countAfterReveal=uploads.length;
  assert.equal(ctrl.onFrame({bitmap:raw,width:880,height:1002,rect:[1060,60,440,501],dpr:2}),false);
  assert.equal(uploads.length,countAfterReveal);

  // Stationary fullscreen video (vy = 0) with 12-element active top chrome overlay clears native HUD immediately
  // and rejects subsequent stale frames; 12-element with zero chrome reactivates cleanly.
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,60,440,501],true),true);
  assert.equal(ctrl.onFrame({bitmap:raw,width:880,height:1002,rect:[1060,60,440,501],dpr:2}),true);
  assert.equal(ctrl.hasFrame(),true);
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,98,440,501,0,38,1512,51],true),false);
  assert.equal(ctrl.isActive(),false);
  assert.equal(ctrl.hasFrame(),false);
  assert.equal(uploads.at(-1).bmp,null);
  const countAfterChrome=uploads.length;
  assert.equal(ctrl.onFrame({bitmap:raw,width:880,height:1002,rect:[1060,98,440,501],dpr:2}),false);
  assert.equal(uploads.length,countAfterChrome);

  // Zero-size 12-element chrome activates; non-fullscreen 12-element or invalid coords/length clear cleanly.
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,60,440,501,0,0,0,0],true),true);
  assert.equal(ctrl.isActive(),true);
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,60,440,501,0,0,0,0],false),false);
  assert.equal(ctrl.isActive(),false);
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,60,440,501,0,0],true),false);
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,60,440,501,-1,0,10,10],true),false);

  // Login / authentication (isAllowed() === false) clears and refuses both onLayout and onFrame.
  ctrl.onLayout([0,0,1512,949,1060,60,440,501],true);
  ctrl.onFrame({bitmap:raw,width:880,height:1002,rect:[1060,60,440,501],dpr:2});
  allowed=false;
  assert.equal(ctrl.onFrame({bitmap:raw,width:880,height:1002,rect:[1060,60,440,501],dpr:2}),false);
  assert.equal(ctrl.isActive(),false);
  assert.equal(ctrl.hasFrame(),false);
  assert.equal(uploads.at(-1).bmp,null);
});

test('preload.cjs validates hudFrame and hudClear IPC payloads cleanly across realms',()=>{
  const calls=[];
  const context={
    document:{hasFocus:()=>true,hidden:false},
    navigator:{userActivation:{isActive:true}},
    require(name) {
      assert.equal(name,'electron');
      return {
        contextBridge:{exposeInMainWorld(key,api){context[key]=api;}},
        ipcRenderer:{send(...args){calls.push(args);}}
      };
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/main/preload.cjs'),'utf8'),context);
  const {command}=context.uni;

  // Rejects malformed hudFrame & hudClear payloads.
  command('hudFrame',null,'sess-1');
  command('hudFrame',{bitmap:new Uint8Array(16),width:2,height:2,rect:[0,0,2,2]},undefined);
  command('hudFrame',{bitmap:new Uint8Array(12),width:2,height:2,rect:[0,0,2,2]},'sess-1');
  command('hudFrame',{bitmap:new Uint8Array(4097*4),width:4097,height:1,rect:[0,0,1,1]},'sess-1');
  command('hudFrame',{bitmap:new Uint8Array(16),width:2,height:2,rect:[0,0,0,2]},'sess-1');
  command('hudClear',{extra:true},'sess-1');
  command('hudClear',null,undefined);
  assert.deepEqual(calls,[]);

  // Accepts valid cross-realm Uint8Array hudFrame and null hudClear.
  const valid={bitmap:new Uint8Array(16),width:2,height:2,rect:[1060,60,1,1],dpr:2};
  command('hudFrame',valid,'sess-1');
  command('hudClear',null,'sess-1');
  assert.equal(calls.length,2);
  assert.equal(calls[0][0],'uni:cmd');
  assert.equal(calls[0][1],'hudFrame');
  assert.equal(calls[0][2],valid);
  assert.equal(calls[0][3],'sess-1');
  assert.deepEqual(calls[1],['uni:cmd','hudClear',null,'sess-1']);
});

test('bootApp fullscreen Direct-to-Display renders #perf-hud on CPU canvas with zero 1Hz DOM writes and working buttons',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {bootApp}=await import('../src/renderer/app.mjs');
  const html=fs.readFileSync(path.resolve(__dirname,'../src/renderer/index.html'),'utf8');

  class FakeClassList {
    #set=new Set();
    add(n){this.#set.add(n);}
    remove(n){this.#set.delete(n);}
    contains(n){return this.#set.has(n);}
    has(n){return this.#set.has(n);}
    toggle(n,force){
      const next=force===undefined?!this.#set.has(n):Boolean(force);
      if (next) this.#set.add(n); else this.#set.delete(n);
      return next;
    }
  }
  let domTextWrites=0;
  let trackWrites=false;
  class FakeNode extends EventTarget {
    children=[];
    parentElement={};
    attributes={};
    dataset={};
    classList=new FakeClassList();
    #text='';
    constructor(tag='') {
      super();
      this.tag=tag;
      this.value='';
      this.scrollTop=0;
      this.scrollHeight=760;
      this.clientHeight=720;
    }
    get textContent(){return this.#text;}
    set textContent(v){
      const s=String(v??'');
      if (trackWrites && this.#text!==s) domTextWrites++;
      this.#text=s;
    }
    append(...items){this.children.push(...items);}
    replaceChildren(...items){this.children=items;this.value=items[0]?.value??'';}
    contains(n){return n===this || this.children.some(c=>c===n || c.contains?.(n));}
    findById(id){
      if (this.id===id) return this;
      for (const c of this.children) {
        const hit=c.findById?.(id);
        if (hit) return hit;
      }
      return null;
    }
    focus(){if (global.document) global.document.activeElement=this;}
    setAttribute(k,v){this.attributes[k]=String(v);}
    getAttribute(k){return this.attributes[k];}
    querySelector(){return new FakeNode();}
    closest(){return null;}
    showModal(){this.open=true;}
    close(){this.open=false;}
    getBoundingClientRect(){return {x:0,y:0,left:0,top:0,width:0,height:0};}
  }

  const nodes=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new FakeNode()]));
  const bar=new FakeNode();
  const stageTop=new FakeNode();
  const stage=nodes.stage;
  stage.style={setProperty(){},removeProperty(){}};
  stage.querySelector=sel=>sel==='.bar'?bar:sel==='.stage-top'?stageTop:new FakeNode();
  const video=nodes['remote-video'];
  const hud=nodes['perf-hud'];
  hud.hidden=true;

  const fullW=1512, fullH=949, barTop=32, barH=51, uacH=36;
  const isImmersive=()=>stage.classList.contains('fullscreen-immersive') &&
    !stage.classList.contains('authentication');
  bar.getBoundingClientRect=()=>stage.classList.contains('bar-revealed')
    ? {x:0,y:barTop,left:0,top:barTop,width:fullW,height:barH,bottom:barTop+barH}
    : {x:0,y:0,left:0,top:0,width:0,height:0};
  nodes['uac-notice'].getBoundingClientRect=()=>nodes['uac-notice'].hidden===false
    ? {x:0,y:0,left:0,top:0,width:fullW,height:uacH,bottom:uacH}
    : {x:0,y:0,left:0,top:0,width:0,height:0};
  // Fullscreen <video> stays 100% stationary at (0, 0, fullW, fullH) even when .bar or notices reveal.
  video.getBoundingClientRect=()=>{
    const y=isImmersive()?0:barH;
    return {x:0,y,left:0,top:y,width:fullW,height:fullH-y};
  };
  hud.getBoundingClientRect=()=>{
    if (hud.hidden) return {x:0,y:0,left:0,top:0,width:0,height:0};
    const top=isImmersive() && stage.classList.contains('bar-revealed') ? 60+barTop : 60;
    return {x:1060,y:top,left:1060,top,width:440,height:720};
  };

  const canvasFx=createMockCanvasFactory();
  let app;
  let rafCalls=0;
  const saved={
    document:global.document,window:global.window,Option:global.Option,
    ResizeObserver:global.ResizeObserver,requestAnimationFrame:global.requestAnimationFrame
  };
  const savedNavigator=Object.getOwnPropertyDescriptor(global,'navigator');
  t.after(()=>{
    app?.clearSession();
    for (const [k,v] of Object.entries(saved)) {
      if (v===undefined) delete global[k];
      else global[k]=v;
    }
    if (savedNavigator) Object.defineProperty(global,'navigator',savedNavigator);
    else delete global.navigator;
  });

  const commands=[];
  let listener;
  const win=Object.assign(new EventTarget(),{
    devicePixelRatio:2,
    screen:{height:982},
    innerHeight:949,
    innerWidth:1512,
    localStorage:{getItem:()=>null,setItem(){}},
    uni:{
      command:(action,payload,id)=>commands.push([action,payload,id]),
      listen:fn=>{listener=fn;}
    }
  });
  global.window=win;
  global.requestAnimationFrame=()=>{rafCalls++;return rafCalls;};
  global.document=Object.assign(new EventTarget(),{
    hidden:false,
    activeElement:null,
    title:'Uni Remote',
    hasFocus:()=>true,
    getElementById:id=>nodes[id]??null,
    createElement:tag=>tag==='canvas'?canvasFx.createCanvas():new FakeNode(tag),
    createElementNS:(_ns,tag)=>new FakeNode(tag)
  });
  global.Option=FakeNode;
  global.ResizeObserver=class {observe(){} disconnect(){}};
  Object.defineProperty(global,'navigator',{value:{userActivation:{isActive:true}},configurable:true});
  nodes.resolution.value='3840x2160';
  nodes.fps.value='120';
  nodes['display-virtual'].checked=true;
  nodes['local-cursor'].checked=true;

  app=bootApp();
  const peer={id:'c'.repeat(64),name:'Win Host',platform:'win32',host:'192.0.2.3',port:49762};
  const baseState={
    viewerProfile:false,platform:'darwin',nativeVideo:true,hudOverlay:true,name:'MacBook',
    enabled:false,addresses:['192.0.2.10'],port:peer.port,trusted:[peer],devices:[peer],
    permissions:{screen:true,input:true},fullscreen:true,session:null
  };
  const desktopSession={
    id:'fs-hud-1',role:'viewer',phase:'streaming',host:peer.host,peer,
    video:{width:3840,height:2160,fps:120,cursorMode:'local'}
  };
  const hudFrames=()=>commands.filter(([a])=>a==='hudFrame');

  // Start fullscreen native streaming session and open #perf-hud via Cmd+Shift+S.
  listener('state',{...baseState,session:{...desktopSession,phase:'negotiating'}});
  listener('begin',{id:'fs-hud-1',role:'viewer',native:true,settings:{width:3840,height:2160,fps:120}});
  listener('state',{...baseState,session:desktopSession,fullscreen:true});

  const openEv=Object.assign(new Event('keydown',{cancelable:true}),{code:'KeyS',metaKey:true,shiftKey:true});
  win.dispatchEvent(openEv);
  assert.equal(hud.hidden,false);
  assert.equal(hudFrames().length,1,'opening HUD in fullscreen immediately sends CPU-canvas hudFrame');
  assert.equal(commands.some(([a])=>a==='hudDirty'),false,'legacy hudDirty IPC is never sent');
  assert.equal(rafCalls,0,'must never wake requestAnimationFrame VSync loop');

  const firstFrame=hudFrames()[0][1];
  assert.equal(firstFrame.width,880);
  assert.equal(firstFrame.height,1440);
  assert.deepEqual(firstFrame.rect,[1060,60,440,720]);
  assert.equal(firstFrame.dpr,2);
  assert.deepEqual([...firstFrame.bitmap.subarray(0,4)],[0x24,0x18,0x11,0xff]);

  // Sample #1 performs the one-time structural transition (empty -> native live telemetry).
  const sample=(n,fps)=>({
    transport:'metal',codec:'H265',width:3840,height:2160,drawableWidth:3024,drawableHeight:1898,
    intervalMs:1000,frames:n*120,fps,presentFps:fps,receiveFps:fps,captureFps:120,encodeFps:120,sendFps:120,
    mbps:48.5,sendMbps:48.6,rtt:3.1,frameAgeMs:14.2,frameAgeP95Ms:16.5,ageSamples:120,
    decodeMs:2.1,encodeMs:5.4,renderMs:2.5,presentWaitMs:2.8,transitMs:3.2,clockBoundMs:1.5,
    presentIntervalMs:8.33,presentIntervalP95Ms:8.6,presentIntervalMaxMs:9.1,presentIntervalSamples:120,
    visibleAgeP95Ms:21.4,visibleAgeOver50Pct:0,visibleAgeOver100Pct:0,visibleAgeDurationMs:1000,
    dropped:0,captureDropped:0,lastFrameAgoMs:4,displaySync:false,
    powerEfficientEncoder:true,powerEfficientDecoder:true
  });
  listener('nativeStats',{id:'fs-hud-1',sample:sample(1,119.5)});
  await Promise.resolve();
  assert.ok(hudFrames().length>=2);

  // Steady-state 1 Hz ticks (#2, #3, #4): MUST produce fresh hudFrames with ZERO DOM text mutations and ZERO rAF!
  domTextWrites=0;
  trackWrites=true;
  const framesBeforeSteady=hudFrames().length;
  for (let i=2;i<=4;i++) {
    listener('nativeStats',{id:'fs-hud-1',sample:sample(i,118+i*0.3)});
    await Promise.resolve();
  }
  trackWrites=false;
  assert.equal(hudFrames().length,framesBeforeSteady+3,'each 1Hz tick emits exactly one CPU-canvas hudFrame');
  assert.equal(domTextWrites,0,'steady-state 1Hz ticks perform ZERO DOM text mutations in fullscreen Direct-to-Display');
  assert.equal(rafCalls,0,'steady-state 1Hz ticks perform ZERO requestAnimationFrame calls');

  // Interactive controls inside #perf-hud remain 100% functional in fullscreen Direct-to-Display!
  const vsyncBtn=hud.findById('perf-vsync');
  const exportBtn=hud.findById('perf-export');
  const closeBtn=hud.findById('perf-close');
  assert.ok(vsyncBtn && exportBtn && closeBtn);

  // Hovering export button triggers a canvas redraw (with zero DOM writes).
  const beforeHover=hudFrames().length;
  exportBtn.dispatchEvent(new Event('pointerenter'));
  await Promise.resolve();
  assert.equal(hudFrames().length,beforeHover+1);

  // Clicking VSync button sends displaySync command and updates canvas immediately.
  const beforeVsync=hudFrames().length;
  vsyncBtn.dispatchEvent(new Event('click'));
  await Promise.resolve();
  assert.ok(commands.some(([a,p])=>a==='displaySync' && p===true));
  assert.equal(hudFrames().length,beforeVsync+1);

  // Revealing top bar while #perf-hud is open keeps video stationary at (0,0,fullW,fullH),
  // sends 12-element layout with BOTH #perf-hud hole and .bar chrome cutout, clears native Canvas HUD,
  // and flushes live DOM stats (no stale values when DOM HUD takes over!).
  const clearsBeforeBar=commands.filter(([a])=>a==='hudClear').length;
  const framesBeforeBar=hudFrames().length;
  listener('fullscreenTop',{active:true,topInset:barTop});
  assert.equal(nodes['fps-stat'].textContent,'119 FPS');
  assert.deepEqual(
    commands.filter(([a])=>a==='layout').at(-1)[1],
    [0,0,fullW,fullH,1060,60+barTop,440,720,0,0,fullW,barTop+barH]
  );
  assert.equal(commands.filter(([a])=>a==='hudClear').length,clearsBeforeBar+1);
  // While .bar is revealed, 1 Hz ticks must NOT emit Canvas hudFrames (DOM HUD is active).
  listener('nativeStats',{id:'fs-hud-1',sample:sample(5,119.8)});
  await Promise.resolve();
  assert.equal(hudFrames().length,framesBeforeBar);

  // Hiding .bar returns to 8-element stationary layout and seamlessly resumes Metal Canvas HUD!
  listener('fullscreenTop',{active:false});
  t.mock.timers.tick(500);
  assert.deepEqual(
    commands.filter(([a])=>a==='layout').at(-1)[1],
    [0,0,fullW,fullH,1060,60,440,720]
  );
  assert.equal(hudFrames().length,framesBeforeBar+1,'hiding .bar resumes Canvas HUD immediately');

  // Showing #uac-notice while #perf-hud is open also hands off cleanly to DOM HUD with 12-element chrome cutout,
  // then seamlessly resumes Canvas HUD once the notice clears.
  const clearsBeforeUac=commands.filter(([a])=>a==='hudClear').length;
  const framesBeforeUac=hudFrames().length;
  listener('state',{...baseState,session:{...desktopSession,hostDesktopState:'uacBlocked'},fullscreen:true});
  assert.equal(nodes['uac-notice'].hidden,false);
  assert.deepEqual(
    commands.filter(([a])=>a==='layout').at(-1)[1],
    [0,0,fullW,fullH,1060,60,440,720,0,0,fullW,uacH]
  );
  assert.equal(commands.filter(([a])=>a==='hudClear').length,clearsBeforeUac+1);
  listener('nativeStats',{id:'fs-hud-1',sample:sample(6,119.9)});
  await Promise.resolve();
  assert.equal(hudFrames().length,framesBeforeUac,'no Canvas hudFrame while #uac-notice is overlaid');
  listener('state',{...baseState,session:desktopSession,fullscreen:true});
  assert.equal(nodes['uac-notice'].hidden,true);
  assert.deepEqual(
    commands.filter(([a])=>a==='layout').at(-1)[1],
    [0,0,fullW,fullH,1060,60,440,720]
  );
  assert.ok(hudFrames().length>framesBeforeUac,'clearing #uac-notice resumes Canvas HUD immediately');
  await Promise.resolve();
  const framesAfterUacClear=hudFrames().length;
  listener('nativeStats',{id:'fs-hud-1',sample:sample(7,120.0)});
  await Promise.resolve();
  assert.equal(hudFrames().length,framesAfterUacClear+1,'steady-state 1Hz Canvas HUD resumes cleanly after #uac-notice clears');

  // Clicking close button hides HUD and sends 8-element zero-hole layout immediately.
  closeBtn.dispatchEvent(new Event('click'));
  assert.equal(hud.hidden,true);
  const lastLayout=commands.filter(([a])=>a==='layout').at(-1)[1];
  assert.deepEqual(lastLayout,[0,0,fullW,fullH,0,0,0,0]);
});

test('toggling wifiHint (optimal <-> awdl_active) in canvasOverlayMode performs ZERO DOM mutations and ZERO structural layout callbacks while updating CPU canvas',async t=>{
  const {createPerformancePanel}=await import('../src/renderer/performance.mjs');
  const {createHudCanvasRenderer}=await import('../src/renderer/hud-canvas.mjs');

  let domMutations=0;
  let trackMutations=false;
  function makeTrackedDataset() {
    const raw={};
    return new Proxy(raw,{
      set(target,prop,val) {
        if (trackMutations && target[prop]!==val) domMutations++;
        target[prop]=val;
        return true;
      },
      deleteProperty(target,prop) {
        if (trackMutations && prop in target) domMutations++;
        delete target[prop];
        return true;
      }
    });
  }
  class TrackedClassList {
    #set=new Set();
    toggle(name,force) {
      const had=this.#set.has(name);
      const next=force===undefined?!had:Boolean(force);
      if (next!==had) {
        if (trackMutations) domMutations++;
        if (next) this.#set.add(name); else this.#set.delete(name);
      }
      return next;
    }
  }
  class TrackedNode extends EventTarget {
    children=[];
    attributes={};
    dataset=makeTrackedDataset();
    #text='';
    #hidden=false;
    #title='';
    classList=new TrackedClassList();
    get textContent(){return this.#text;}
    set textContent(v){
      const s=String(v??'');
      if (trackMutations && this.#text!==s) domMutations++;
      this.#text=s;
    }
    get hidden(){return this.#hidden;}
    set hidden(v){
      const b=Boolean(v);
      if (trackMutations && this.#hidden!==b) domMutations++;
      this.#hidden=b;
    }
    get title(){return this.#title;}
    set title(v){
      const s=String(v??'');
      if (trackMutations && this.#title!==s) domMutations++;
      this.#title=s;
    }
    append(...items){if (trackMutations) domMutations++; this.children.push(...items);}
    replaceChildren(...items){if (trackMutations) domMutations++; this.children=items;}
    setAttribute(k,v){
      const s=String(v);
      if (trackMutations && this.attributes[k]!==s) domMutations++;
      this.attributes[k]=s;
    }
    contains(n){return n===this || this.children.some(c=>c===n || c.contains?.(n));}
    find(id){
      if (this.id===id) return this;
      for (const c of this.children) {
        const m=c.find?.(id);
        if (m) return m;
      }
      return null;
    }
    getBoundingClientRect(){return {x:0,y:0,left:0,top:0,width:0,height:0};}
  }

  const hud=new TrackedNode();
  hud.id='perf-hud';
  hud.hidden=true;
  const toggleBtn=new TrackedNode();
  toggleBtn.id='perf-toggle';
  toggleBtn.title='显示或隐藏性能面板 (Ctrl/Cmd+Shift+S)';
  const savedDoc=global.document;
  t.after(()=>{
    if (savedDoc===undefined) delete global.document;
    else global.document=savedDoc;
  });
  global.document={
    getElementById:id=>id==='perf-hud'?hud:id==='perf-toggle'?toggleBtn:null,
    createElement:()=>new TrackedNode(),
    createElementNS:()=>new TrackedNode()
  };

  const dirtyEvents=[];
  const panel=createPerformancePanel({
    video:{closest:()=>null,focus(){}},
    onHudDirty:meta=>dirtyEvents.push(meta||{})
  });
  const canvasFx=createMockCanvasFactory();
  const renderer=createHudCanvasRenderer({createCanvas:canvasFx.createCanvas});

  const wifiCh149={
    connected:true,status:'optimal',channel:149,band:'5GHz',widthMHz:80,
    countryCode:'CN',recommendedChannel:149,recommendedWidthMHz:80,region:'CN',awdlActive:false
  };
  const wifiCh36={
    connected:true,status:'off_channel',channel:36,band:'5GHz',widthMHz:160,
    countryCode:'CN',recommendedChannel:149,recommendedWidthMHz:80,region:'CN',awdlActive:true
  };

  const makeSample=(n,{ack=6,transit=5,freeze=12}={})=>({
    transport:'metal',codec:'H265',width:3840,height:2160,drawableWidth:3024,drawableHeight:1898,
    elapsedMs:2000+n*1000,intervalMs:1000,frames:n*120,fps:120,presentFps:120,receiveFps:120,
    captureFps:120,encodeFps:120,sendFps:120,mbps:48,sendMbps:48,rtt:3.5,rttP50Ms:3.5,
    frameAgeMs:14,frameAgeP95Ms:16,ageSamples:120,decodeMs:2.1,encodeMs:5.3,renderMs:3.0,
    presentWaitMs:3.3,transitMs:3.4,transitP95Ms:transit,mediaAckMs:5.5,mediaAckP95Ms:ack,
    freezeMaxMs:freeze,clockBoundMs:1.5,presentIntervalMs:8.33,presentIntervalP95Ms:8.8,
    presentIntervalMaxMs:9.5,presentIntervalSamples:120,visibleAgeP95Ms:20,
    visibleAgeOver50Pct:0,visibleAgeOver100Pct:0,visibleAgeDurationMs:1000,
    dropped:0,captureDropped:0,lastFrameAgoMs:4,displaySync:false,
    powerEfficientEncoder:true,powerEfficientDecoder:true
  });

  panel.setPlatform('darwin');
  panel.setTarget({width:3840,height:2160,fps:120},true);
  panel.setWifiInfo(wifiCh149);
  panel.toggle(true);
  // Seed first live sample before entering steady-state fullscreen Direct-to-Display.
  panel.push(makeSample(1));
  panel.setCanvasOverlayMode(true);

  // Frozen DOM layoutHints captured while wifiHint was hidden (optimal Ch149).
  const frozenHints={
    padX:10,
    scrollHeight:740,
    clientHeight:720,
    sections:{
      head:{y:8,h:28},
      meta:{y:42,h:40},
      wifiHint:null,
      kpis:{y:88,h:56},
      charts:{y:150,h:144},
      pipeline:{y:300,h:58},
      delays:{y:364,h:180},
      visibleAge:{y:550,h:57},
      health:{y:613,h:52},
      flow:{y:671,h:22}
    },
    controls:{
      vsync:{x:230,y:9,w:78,h:26},
      export:{x:314,y:9,w:84,h:26},
      close:{x:404,y:9,w:26,h:26},
      flowSummary:{x:10,y:671,w:420,h:22}
    }
  };

  dirtyEvents.length=0;
  domMutations=0;
  trackMutations=true;

  // 1. Flip wifiInfo to Ch36 + push genuine AWDL spikes -> triggers wifiHint optimal -> awdl_active!
  panel.setWifiInfo(wifiCh36);
  for (let i=2;i<=4;i++) {
    panel.push(makeSample(i,{ack:68,transit:58,freeze:86}));
  }
  const warnSnap=panel.getCanvasSnapshot();
  assert.equal(warnSnap.wifiHint.visible,true,'awdl_active wifiHint must be active in canvas snapshot');
  assert.equal(warnSnap.wifiHint.severity,'warn');
  assert.match(warnSnap.wifiHint.title,/AWDL 离信道卡顿/);

  // Render on CPU canvas with frozen DOM hints (wifiHint:null) and verify zero vertical overlap with KPIs!
  const canvas=canvasFx.created[0] || (renderer.isSupported(), canvasFx.created[0]);
  canvas.texts.length=0;
  const warnFrame=renderer.render(warnSnap,{rect:[1060,60,440,720],dpr:2,layoutHints:frozenHints});
  assert.ok(warnFrame && warnFrame.bitmap.byteLength===880*1440*4);
  const hintTitleDraw=canvas.texts.find(t=>t.text.includes('AWDL 离信道卡顿'));
  const kpiLabelDraw=canvas.texts.find(t=>t.text==='解码帧率');
  assert.ok(hintTitleDraw,'CPU canvas must draw wifiHint title');
  assert.ok(kpiLabelDraw,'CPU canvas must draw KPI card label');
  assert.ok(hintTitleDraw.y >= 88 && kpiLabelDraw.y > hintTitleDraw.y + 30,
    `wifiHint (y=${hintTitleDraw.y}) must sit cleanly above shifted KPIs (y=${kpiLabelDraw.y}) with zero overlap`);

  // 2. Recover back to healthy Ch149 optimal (6 clean samples clear AWDL window -> awdl_active -> optimal).
  panel.setWifiInfo(wifiCh149);
  for (let i=5;i<=10;i++) {
    panel.push(makeSample(i,{ack:6,transit:5,freeze:12}));
  }
  const okSnap=panel.getCanvasSnapshot();
  assert.equal(okSnap.wifiHint.visible,false,'wifiHint must clear in canvas snapshot once optimal');

  canvas.texts.length=0;
  const okFrame=renderer.render(okSnap,{rect:[1060,60,440,720],dpr:2,layoutHints:frozenHints});
  assert.ok(okFrame);
  assert.equal(canvas.texts.some(t=>t.text.includes('AWDL')),false,'cleared wifiHint must not render on canvas');
  const restoredKpiDraw=canvas.texts.find(t=>t.text==='解码帧率');
  assert.equal(restoredKpiDraw.y,93,'KPIs must return to original y=88+5 when wifiHint disappears');

  // 3. Also test reverse frozen hints (HUD opened WITH wifiHint visible, then wifiHint disappears in fullscreen).
  const hintsWithBanner={
    ...frozenHints,
    sections:{
      ...frozenHints.sections,
      wifiHint:{y:88,h:54},
      kpis:{y:148,h:56}
    }
  };
  canvas.texts.length=0;
  renderer.render(okSnap,{rect:[1060,60,440,720],dpr:2,layoutHints:hintsWithBanner});
  const collapsedKpiDraw=canvas.texts.find(t=>t.text==='解码帧率');
  assert.equal(collapsedKpiDraw.y,93,'KPIs must collapse upward with zero blank hole when hinted wifiHint hides');

  trackMutations=false;

  // Verify ZERO DOM mutations and ZERO structural layout callbacks across ALL optimal <-> awdl_active flips!
  assert.equal(domMutations,0,'wifiHint flips during canvasOverlayMode must perform ZERO DOM mutations');
  assert.ok(dirtyEvents.length>=8,'expected non-structural dirty notifications for CPU canvas redraws');
  assert.equal(dirtyEvents.some(e=>e.structural===true),false,'wifiHint flips must NEVER fire structural:true / media.layout()');

  // 4. Re-trigger awdl_active in canvas mode, then exit canvasOverlayMode -> DOM flushes cleanly!
  panel.setWifiInfo(wifiCh36);
  for (let i=11;i<=13;i++) panel.push(makeSample(i,{ack:70,transit:60,freeze:88}));
  const wifiHintNode=hud.find('perf-wifi-hint');
  assert.equal(wifiHintNode.hidden,true,'DOM wifiHint stays untouched while in canvasOverlayMode');
  assert.equal(toggleBtn.dataset.wifiWarn,'','DOM toggleBtn stays untouched while in canvasOverlayMode');

  panel.setCanvasOverlayMode(false);
  assert.equal(wifiHintNode.hidden,false,'exiting canvasOverlayMode flushes wifiHint to DOM');
  assert.equal(wifiHintNode.dataset.severity,'warn');
  assert.equal(toggleBtn.dataset.wifiWarn,'true','exiting canvasOverlayMode flushes toolbar warnBadge to DOM');
});

function loadNativeVideoWithMockKoffi({includeHudOverlay=true}={}) {
  const source=fs.readFileSync(path.resolve(__dirname,'../src/main/native-video.cjs'),'utf8');
  const hudCalls=[];
  class FakeSocket extends EventEmitter {
    pipe(dest){return dest;}
    unpipe(){}
    destroy(){this.destroyed=true;}
  }
  const fakeLib={
    func(sig) {
      const name=sig.match(/([a-z0-9_]+)\s*\(/)?.[1];
      if (name==='ur_hud_overlay') {
        if (!includeHudOverlay) throw Error('missing symbol');
        return (...args)=>hudCalls.push(args);
      }
      if (name==='ur_version') return ()=>1;
      if (name==='ur_open' || name==='ur_open_login_viewer' || name==='ur_open_login') {
        return (...args)=>{
          const fdBuf=args.at(-1);
          if (Buffer.isBuffer(fdBuf)) fdBuf.writeInt32LE(42,0);
          return {ptr:name};
        };
      }
      if (name==='ur_status') return ()=>1;
      if (name==='ur_metrics') return ()=>0;
      if (name==='ur_login_visible' || name==='ur_login_source_ready') return ()=>true;
      if (name==='ur_flash_enable') return ()=>true;
      return ()=>true;
    }
  };
  const mod={exports:{}};
  vm.runInNewContext(source,{
    module:mod,
    Buffer,
    Uint8Array,
    require(name) {
      if (name==='koffi') return {load:()=>fakeLib};
      if (name==='node:net') return {Socket:FakeSocket};
      if (name==='node:fs') return {closeSync(){}};
      if (name==='node:path' || name==='node:os') return {};
      throw Error('unexpected dependency: '+name);
    },
    setInterval(){return 1;},
    clearInterval(){},
    setTimeout(){return 1;},
    clearTimeout(){}
  });
  const fakeWin={getNativeWindowHandle:()=>Buffer.alloc(8,1)};
  const launch=mod.exports.loadVideo('/fake/UniVideo.dylib',fakeWin,1,{flashLab:true});
  return {launch,hudCalls,FakeSocket};
}

test('native-video loadVideo binds ur_hud_overlay, validates inputs, and refuses login/host/trial/stopped handles',()=>{
  const format={width:3840,height:2160,fps:120,kbps:100000,codec:'H265'};
  const loginFormat={width:1920,height:1080,fps:30,kbps:40000,codec:'H265'};

  // 1. Old dylib lacking ur_hud_overlay exposes hudOverlay=false and returns false cleanly.
  const oldFx=loadNativeVideoWithMockKoffi({includeHudOverlay:false});
  assert.equal(oldFx.launch.hudOverlay,false);
  const oldViewer=oldFx.launch({
    role:'viewer',format,socket:new oldFx.FakeSocket(),authentication:false,
    onReady(){},onSample(){},onError(){}
  });
  assert.equal(oldViewer.hudOverlay(Buffer.alloc(16),2,2,[0,0,2,2]),false);
  assert.equal(oldViewer.hudOverlay(null,0,0,[0,0,0,0]),false);
  oldViewer.stop();

  // 2. New dylib with ur_hud_overlay exposes hudOverlay=true and enforces all guards.
  const fx=loadNativeVideoWithMockKoffi({includeHudOverlay:true});
  assert.equal(fx.launch.hudOverlay,true);

  const viewer=fx.launch({
    role:'viewer',format,socket:new fx.FakeSocket(),authentication:false,
    onReady(){},onSample(){},onError(){}
  });
  const goodBuf=Buffer.alloc(4*4*4,0x55);
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[1060,60,440,500]),true);
  assert.equal(fx.hudCalls.length,1);
  assert.equal(fx.hudCalls[0][1],goodBuf);
  assert.deepEqual(fx.hudCalls[0].slice(2),[4,4,1060,60,440,500]);

  // Explicit clear works.
  assert.equal(viewer.hudOverlay(null,0,0,[0,0,0,0]),true);
  assert.equal(fx.hudCalls.length,2);
  assert.equal(fx.hudCalls[1][1],null);
  assert.deepEqual(fx.hudCalls[1].slice(2),[0,0,0,0,0,0]);

  // Invalid dimensions / buffer length / rect must be refused without calling native.
  assert.equal(viewer.hudOverlay(goodBuf,4,3,[1060,60,440,500]),false);
  assert.equal(viewer.hudOverlay(Buffer.alloc(0),0,0,[1060,60,440,500]),false);
  assert.equal(viewer.hudOverlay(Buffer.alloc(4097*4),4097,1,[0,0,10,10]),false);
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[-1,60,440,500]),false);
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[1060,60,0,500]),false);
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[1060,60,NaN,500]),false);
  assert.equal(viewer.hudOverlay('not-a-buffer',4,4,[0,0,4,4]),false);
  assert.equal(fx.hudCalls.length,2);

  // Stopped handle refuses all calls.
  viewer.stop();
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[1060,60,440,500]),false);
  assert.equal(viewer.hudOverlay(null,0,0,[0,0,0,0]),false);
  assert.equal(fx.hudCalls.length,2);

  // Authentication/login viewer MUST refuse hudOverlay completely.
  const loginViewer=fx.launch({
    role:'viewer',format:loginFormat,socket:new fx.FakeSocket(),authentication:true,
    onReady(){},onSample(){},onError(){}
  });
  assert.equal(loginViewer.hudOverlay(goodBuf,4,4,[1060,60,440,500]),false);
  assert.equal(loginViewer.hudOverlay(null,0,0,[0,0,0,0]),false);
  assert.equal(fx.hudCalls.length,2);
  loginViewer.stop();

  // Host handle MUST refuse hudOverlay completely.
  const host=fx.launch({
    role:'host',format,displayId:1,socket:new fx.FakeSocket(),authentication:false,
    onReady(){},onSample(){},onError(){}
  });
  assert.equal(host.hudOverlay(goodBuf,4,4,[1060,60,440,500]),false);
  assert.equal(fx.hudCalls.length,2);
  host.stop();

  // Flash-lab trial viewer MUST refuse hudOverlay completely.
  const trialViewer=fx.launch({
    role:'viewer',format,socket:new fx.FakeSocket(),authentication:false,trialMode:0,
    onReady(){},onSample(){},onError(){}
  });
  assert.equal(trialViewer.hudOverlay(goodBuf,4,4,[1060,60,440,500]),false);
  assert.equal(fx.hudCalls.length,2);
  trialViewer.stop();
});

test('Metal HUD NDC mapping and 13pt rounded-box SDF match across 1x and 2x displays',()=>{
  const displays=[
    {name:'14" MBP native notch fullscreen @ 2x',bw:1512,bh:949,ow:3024,oh:1898,hud:[1060,60,440,500]},
    {name:'4K external display @ 2x',bw:1920,bh:1080,ow:3840,oh:2160,hud:[1468,60,440,520]},
    {name:'1080p display @ 1x',bw:1920,bh:1080,ow:1920,oh:1080,hud:[1468,60,440,520]}
  ];
  for (const d of displays) {
    const u=computeHudUniform(d.hud,d.bw,d.bh,d.ow,d.oh);
    const scale=d.ow/d.bw;
    const [ndcL,ndcT,ndcR,ndcB]=u.rectNdc;
    // Map Metal NDC back to top-left framebuffer pixels.
    const pxL=(ndcL+1)*0.5*d.ow;
    const pxR=(ndcR+1)*0.5*d.ow;
    const pxT=(1-ndcT)*0.5*d.oh;
    const pxB=(1-ndcB)*0.5*d.oh;
    assert(Math.abs(pxL-d.hud[0]*scale)<1e-9,d.name);
    assert(Math.abs(pxR-(d.hud[0]+d.hud[2])*scale)<1e-9,d.name);
    assert(Math.abs(pxT-d.hud[1]*scale)<1e-9,d.name);
    assert(Math.abs(pxB-(d.hud[1]+d.hud[3])*scale)<1e-9,d.name);
    assert.equal(u.radiusPx,13*scale,d.name);

    // Center is 100% opaque; all 4 quad corners outside 13pt arc are 0% alpha.
    assert.equal(evalHudSdfAlpha(0.5,0.5,u.sizePx[0],u.sizePx[1],u.radiusPx),1,d.name);
    for (const [cu,cv] of [[0,0],[1,0],[0,1],[1,1]]) {
      assert.equal(evalHudSdfAlpha(cu,cv,u.sizePx[0],u.sizePx[1],u.radiusPx),0,`${d.name} corner (${cu},${cv})`);
    }
    // Exactly on the rounded corner arc has dist == 0 -> alpha == 0.5 (smooth 1px AA).
    const r=u.radiusPx;
    const arcX=(r-r*Math.SQRT1_2)/u.sizePx[0];
    const arcY=(r-r*Math.SQRT1_2)/u.sizePx[1];
    assert(Math.abs(evalHudSdfAlpha(arcX,arcY,u.sizePx[0],u.sizePx[1],u.radiusPx)-0.5)<1e-6,d.name);
  }
});

test('compiled UniVideo.dylib exports ur_hud_overlay and ur_layout_overlays symbols and Koffi ABI matches when available',t=>{
  const dylib=path.resolve(__dirname,'../work/native/UniVideo.dylib');
  if (process.platform!=='darwin' || process.arch!=='arm64' || !fs.existsSync(dylib)) {
    t.skip('UniVideo.dylib not built in this environment');
    return;
  }
  const symbols=execFileSync('nm',['-gU',dylib],{encoding:'utf8'});
  assert.match(symbols,/\b_ur_hud_overlay\b/);
  assert.match(symbols,/\b_ur_layout_overlays\b/);

  let koffi=null;
  try { koffi=require('koffi'); } catch {}
  if (koffi) {
    const lib=koffi.load(dylib);
    const fn=lib.func('void ur_hud_overlay(void *, const uint8_t *, int, int, double, double, double, double)');
    const layoutOverlays=lib.func('void ur_layout_overlays(void *, double, double, double, double, double, double, double, double, double, double, double, double)');
    // Calling with nullptr endpoint is a safe no-op, proving symbol export + Koffi marshalling for both null & Buffer.
    fn(null,null,0,0,0,0,0,0);
    fn(null,Buffer.alloc(16,0xff),2,2,10,20,2,2);
    layoutOverlays(null,0,0,1512,949,1060,98,440,500,0,38,1512,51);
  }
});
