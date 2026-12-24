'use strict';
const {execFile} = require('node:child_process');
const {DISPLAY_SIZES,supportedSize} = require('./host-display.cjs');
const {promisify} = require('node:util');
const {setTimeout:wait} = require('node:timers/promises');
const path = require('node:path');
const run = promisify(execFile);

function files(packaged) {
  return packaged
    ? {video:path.join(process.resourcesPath,'../Frameworks/UniVideo.dylib'),
       mode:path.join(process.resourcesPath,'../Helpers/UniDisplayMode')}
    : {video:path.resolve(__dirname,'../../work/native/UniVideo.dylib'),
       mode:path.resolve(__dirname,'../../work/native/UniDisplayMode')};
}

function decodeFlags(bits) {
  return {known:!!(bits&1),console:!!(bits&2),loginDone:!!(bits&4),locked:!!(bits&8)};
}

function modeMatches(data,id,display,settings,sourceHz) {
  if (typeof data!=='object' || !data || !display?.bounds || !Number.isInteger(id) || id<=0 || id>0xffffffff) return false;
  if (![30,60,120].includes(settings?.fps) || !supportedSize(settings.width,settings.height)) return false;
  if (settings.width===3520 && (display.scaleFactor!==2 || data.pointWidth!==1760 || data.pointHeight!==990)) return false;
  const preferred=Math.max(60,settings.fps);
  const expected=sourceHz===undefined ? preferred : sourceHz;
  if (![60,120].includes(expected) || expected<preferred) return false;
  const electronHz=display.displayFrequency;
  return data.id===id && Number.isInteger(display.id) && (display.id>>>0)===id &&
    data.width===settings.width && data.height===settings.height &&
    data.pointWidth===display.bounds.width && data.pointHeight===display.bounds.height &&
    Number.isFinite(data.hz) && Math.abs(data.hz-expected)<1 &&
    (electronHz==null || electronHz===0 || (Number.isFinite(electronHz) && Math.abs(electronHz-expected)<=1)) &&
    Math.round(display.scaleFactor*data.pointWidth)===data.width &&
    Math.round(display.scaleFactor*data.pointHeight)===data.height;
}

function decodeReusableModes(raw) {
  if (typeof raw!=='string' || !/^(0|[1-9][0-9]{0,3})\n$/.test(raw) || Number(raw)>=2**(2*DISPLAY_SIZES.length)) return null;
  const mask=Number(raw);
  return DISPLAY_SIZES.flatMap(([width,height],i)=>{
    const modes=(mask>>(2*i))&3;
    return modes ? [{width,height,hz:modes&2 ? 120:60}] : [];
  });
}

function macConsole(packaged) {
  if (process.platform!=='darwin' || process.arch!=='arm64' || parseInt(require('node:os').release(),10)<23) return null;
  const file=files(packaged);
  try {
    const lib=require('koffi').load(file.video);
    const flags=lib.func('int ur_console_flags()');
    const session=()=>decodeFlags(flags());
    let probe;
    try {probe=lib.func('int ur_console_inventory(bool)');} catch {return {session};}
    const base={session,async inventory(){
      let result=probe(true);
      for (let i=0;result===-1 && i<90;i++) {
        await wait(50);
        result=probe(false);
      }
      if (result<0) return {available:false,reason:['pending','unavailable','denied','not-locked'][-result-1]||'unknown'};
      return {available:true,primary:!!(result&1),loginWindow:!!(result&2),signedByApple:!!(result&4),covering:!!(result&8),verifiedOwner:!!(result&16)};
    }};
    if (packaged) {
      try { base.firstLoginInstalled=lib.func('bool URInstalledPair()'); } catch {}
    }
    // Optional display symbols must never affect the lock check.
    try {
      const supported=lib.func('bool ur_display_supported()');
      if (!supported()) return base;
      base.display={
        open:lib.func('void *ur_display_open(int,int,int)'),
        id:lib.func('uint32_t ur_display_id(void *)'),
        promote:lib.func('int ur_display_promote(void *)'),
        valid:lib.func('bool ur_display_valid(void *)'),
        close:lib.func('void ur_display_close(void *)'),
        async reusable() {
          try {
            const {stdout}=await run(file.mode,['--reusable'],{timeout:1200,maxBuffer:64,
              encoding:'utf8',env:{PATH:'/usr/bin:/bin'},windowsHide:true});
            return decodeReusableModes(stdout);
          } catch {return null;}
        },
        async verify(id,primary,settings,sourceHz) {
          if (!Number.isInteger(id) || id<=0 || id>0xffffffff) return false;
          try {
            const {stdout}=await run(file.mode,[String(id)],{timeout:1200,maxBuffer:1024,encoding:'utf8',
              env:{PATH:'/usr/bin:/bin'},windowsHide:true});
            const data=JSON.parse(stdout);
            return modeMatches(data,id,primary,settings,sourceHz) ? {hz:data.hz} : false;
          } catch {return false;}
        }
      };
      // Older native builds only support closing the holder. Bind all
      // retirement functions together so a token is never treated as a pointer.
      Object.assign(base.display,{
        close:lib.func('uint32_t ur_display_retire(void *)'),
        restored:lib.func('int ur_display_restore_state(uint32_t)'),
        waiting:lib.func('bool ur_display_waiting()')
      });
      base.display.headless=lib.func('bool ur_display_headless()');
      base.display.hz=lib.func('int ur_display_hz(void *)');
    } catch { /* Preserve console detection on unsupported display systems. */ }
    return base;
  } catch {return null;}
}
module.exports={files,macConsole,decodeFlags,modeMatches,decodeReusableModes};
