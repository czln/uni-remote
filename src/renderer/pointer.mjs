// Co-ordinates are fractions of the actual image, not of the black letterbox.
export function mapPoint(rect,w,h,x,y,clamp=false) {
  if (![w,h,rect.width,rect.height].every(v=>Number.isFinite(v)&& v>0)) return null;
  const scale=Math.min(rect.width/w,rect.height/h);
  x=(x-rect.left-(rect.width-w*scale)/2)/(w*scale);
  y=(y-rect.top-(rect.height-h*scale)/2)/(h*scale);
  if (!Number.isFinite(x+y) || (!clamp && (x<0||x>1||y<0||y>1))) return null;
  const limit=v=>Math.min(1,Math.max(0,v));
  return {x:limit(x),y:limit(y)};
}

export function attachInput(video,send) {
  const keys=new Set();
  // DOM button indices are left/middle/right, while buttons uses left/right/middle.
  const masks=[1,4,2];
  let buttons=0, pointerId=null, frame, move;
  function flush() {
    cancelAnimationFrame(frame);
    frame=0;
    if (move) send(move);
    move=null;
  }
  function reset() {
    const captured=pointerId;
    buttons=0; pointerId=null;
    keys.clear(); move=null;
    flush(); send({type:'reset'});
    if (captured!==null && video.hasPointerCapture(captured)) video.releasePointerCapture(captured);
  }
  function point(e) {
    return mapPoint(video.getBoundingClientRect(),video.videoWidth,video.videoHeight,
      e.clientX,e.clientY,buttons!==0);
  }
  function updateButtons(next,p) {
    if (next===buttons) return;
    flush();
    for (const [button,mask] of masks.entries()) {
      if ((buttons^next)&mask) send({type:'button',button,down:!!(next&mask),...p});
    }
    buttons=next;
  }
  video.addEventListener('contextmenu',e=>e.preventDefault());
  video.addEventListener('pointermove',e=>{
    if (pointerId!==null && pointerId!==e.pointerId) return;
    // The intermediate transitions of a chord arrive as pointermove, not down/up.
    // Never adopt a button that was first pressed outside the image.
    if (pointerId===null && e.buttons) return;
    const p=point(e); if (!p) return;
    if (pointerId!==null) updateButtons(e.buttons & 7,p);
    move={type:'move',...p};
    if (!frame) frame=requestAnimationFrame(flush);
  });
  video.addEventListener('pointerdown',e=>{
    if (pointerId!==null || !masks[e.button]) return;
    const p=point(e); if (!p) return;
    e.preventDefault();
    video.focus();
    try {video.setPointerCapture(e.pointerId);} catch {return;}
    pointerId=e.pointerId;
    updateButtons(masks[e.button],p);
  });
  video.addEventListener('pointerup',e=>{
    if (pointerId!==e.pointerId) return;
    const p=point(e); if (!p) return reset();
    e.preventDefault();
    updateButtons(0,p);
    pointerId=null;
  });
  function lost(e) {if (pointerId===e.pointerId) reset();}
  video.addEventListener('pointercancel',lost);
  video.addEventListener('lostpointercapture',lost);
  video.addEventListener('wheel',e=>{
    e.preventDefault();
    const p=point(e); if(!p) return;
    flush();
    const multiplier=e.deltaMode===1?16:e.deltaMode===2?video.clientHeight:1;
    send({type:'wheel',dx:e.deltaX*multiplier,dy:e.deltaY*multiplier,...p});
  },{passive:false});
  function release(code) {
    if (keys.delete(code)) send({type:'key',code,down:false});
  }
  function releaseChord() {
    // macOS may omit the keyup of normal keys while Command is held.
    for (const code of keys) if (!/^(Meta|Shift|Alt|Control)(Left|Right)$/.test(code)) release(code);
  }
  function key(e,down) {
    if(e.metaKey && ['KeyQ','KeyW','Tab'].includes(e.code)) return;
    e.preventDefault();
    const code=e.code;
    if (!code) return;
    if (code==='MetaLeft' || code==='MetaRight') {
      if (!down && !e.metaKey) releaseChord();
    } else if (!e.metaKey && (keys.has('MetaLeft') || keys.has('MetaRight'))) {
      // Recover if the OS swallowed Command-up itself.
      releaseChord();
      release('MetaLeft'); release('MetaRight');
    }
    if (!down) return release(code);
    if (e.metaKey && !e.repeat && keys.has(code)) release(code);
    keys.add(code);
    send({type:'key',code,down:true});
  }
  video.addEventListener('keydown',e=>key(e,true));
  video.addEventListener('keyup',e=>key(e,false));
  video.addEventListener('blur',reset);
  window.addEventListener('blur',reset);
  return reset;
}
