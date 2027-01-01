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

function modeMatches(data,id,display,settings,sourceHz,extensionMain) {
  if (typeof data!=='object' || !data || !display?.bounds || !Number.isInteger(id) || id<=0 || id>0xffffffff) return false;
  if (![30,60,120].includes(settings?.fps) || !supportedSize(settings.width,settings.height)) return false;
  const expectedScale=settings.width>=2560 ? 2 : 1;
  if (display.scaleFactor!==expectedScale || data.pointWidth!==settings.width/expectedScale ||
      data.pointHeight!==settings.height/expectedScale) return false;
  if (extensionMain!==undefined && (!Number.isInteger(extensionMain) || extensionMain<=0 ||
      extensionMain>=0xffffffff || extensionMain===id || data.main!==extensionMain ||
      !Number.isInteger(data.x) || !Number.isInteger(data.y) ||
      data.x!==display.bounds.x || data.y!==display.bounds.y)) return false;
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
    const outputState=lib.func('int ur_output_state()');
    const layoutPermitted=lib.func('bool ur_layout_permitted()');
    const bareConsole=lib.func('bool ur_bare_console()');
    const physicallyDetached=lib.func('bool ur_physically_detached()');
    let probe;
    try {probe=lib.func('int ur_console_inventory(bool)');} catch {return {session,outputState,layoutPermitted,canHostLogin:false};}
    const base={session,outputState,layoutPermitted,bareConsole,physicallyDetached,canHostLogin:false,async inventory(){
      let result=probe(true);
      for (let i=0;result===-1 && i<90;i++) {
        await wait(50);
        result=probe(false);
      }
      if (result<0) return {available:false,reason:['pending','unavailable','denied','not-locked'][-result-1]||'unknown'};
      return {available:true,primary:!!(result&1),loginWindow:!!(result&2),signedByApple:!!(result&4),covering:!!(result&8),verifiedOwner:!!(result&16)};
    }};
    try {
      const ownsDesktop=lib.func('bool ur_owns_desktop()');
      base.ownsDesktop=()=>ownsDesktop()===true;
    } catch { /* An older library keeps the fresh-connection handoff. */ }
    // The inventory is also used by the viewer. Only a host needs the
    // restricted window selector, bound from this exact production/dev library.
    try {
      const supported=lib.func('bool ur_login_window_supported()');
      if (supported()===true) {
        const prepare=lib.func('int ur_prepare_window(int, void *)');
        if (typeof prepare==='function') {
          base.prepareLoginWindow=prepare;
          base.canHostLogin=true;
        }
      }
    } catch { /* Older components may still view a login or share an unlocked desktop. */ }
    try {
      const route=lib.func('int ur_local_path(const char *, int)');
      base.localPath=(host,port)=>new Promise(resolve=>{
        route.async(host,port,(error,value)=>resolve(error?0:value));
      });
    } catch { /* Older libraries have no path diagnostics. */ }
    // Capabilities are bound independently. The live display inventory,
    // authenticated request and current console authorize each operation.
    try {base.physicalState=lib.func('int ur_physical_state()');} catch {}
    try {base.primaryDrawable=lib.func('bool ur_primary_drawable()');} catch {}
    try {base.wakePhysical=lib.func('uint32_t ur_wake_physical(uint32_t,bool)');} catch {}
    try {
      Object.assign(base,{
        refreshDetached:lib.func('uint32_t ur_detached_refresh()'),
        refreshDetachedDesktop:lib.func('uint32_t ur_detached_desktop_refresh()'),
        finishDetached:lib.func('void ur_detached_finish(uint32_t)'),
        detachedDrawable:lib.func('bool ur_detached_drawable()'),
        detachedFallback:lib.func('bool ur_detached_fallback()')
      });
    } catch { /* No refresh without the complete checked interface. */ }
    try {base.detachedRetiring=lib.func('bool ur_display_retiring_headless()');} catch {}
    try {
      base.loginOutput={
        eligible:lib.func('bool ur_login_output_eligible()'),
        open:lib.func('uint32_t ur_login_output_open(int,int,int)'),
        state:lib.func('int ur_login_output_state(uint32_t)'),
        close:lib.func('void ur_login_output_close(uint32_t)')
      };
    } catch { /* Existing outputs can still be checked. */ }
    if (packaged) {
      try { base.firstLoginInstalled=lib.func('bool URInstalledPair()'); } catch {}
      try {
        const installation=lib.func('const char *URFirstLoginInstallation()');
        const verify=lib.func('bool URVerifyFirstLoginPackage(bool, const void *, size_t)');
        const copy=lib.func('bool URCopyFirstLoginInstallation(void *, size_t)');
        // Never advertise installation or enrollment on a partial native interface.
        base.firstLoginInstallation=installation;
        base.verifyLoginInstaller=(action,data)=>new Promise(resolve=>{
          verify.async(action==='remove',data,data.length,(error,result)=>resolve(!error && result===true));
        });
        // A Koffi worker may be reused before its completion callback runs.
        // Give each refresh its own result buffer instead of a thread-local pointer.
        base.firstLoginInstallationAsync=()=>new Promise(resolve=>{
          const out=Buffer.alloc(33);
          copy.async(out,out.length,(error,ok)=>resolve(!error && ok===true && !out[32] ?
            out.toString('utf8',0,32) : null));
        });
      } catch { /* Standard hosting needs no installer. */ }
    }
    // Optional display symbols must never affect the lock check.
    try {
      const supported=lib.func('bool ur_display_supported()');
      if (!supported()) return base;
      base.display={
        open:lib.func('void *ur_display_open_headless(int,int,int)'),
        extensionMain:lib.func('uint32_t ur_display_main()'),
        openExtension:lib.func('void *ur_display_open_extension(uint32_t,int,int,int)'),
        extensionState:lib.func('int ur_display_extension_state(void *)'),
        extensionBound:lib.func('bool ur_display_extension_bound(void *)'),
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
        async verify(id,display,settings,sourceHz,_pointer,extensionMain) {
          if (!Number.isInteger(id) || id<=0 || id>0xffffffff) return false;
          try {
            const args=extensionMain===undefined ? [String(id)] : ['--extension',String(id)];
            const {stdout}=await run(file.mode,args,{timeout:1200,maxBuffer:1024,encoding:'utf8',
              env:{PATH:'/usr/bin:/bin'},windowsHide:true});
            const data=JSON.parse(stdout);
            return modeMatches(data,id,display,settings,sourceHz,extensionMain) ? {hz:data.hz} : false;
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
      // The sleeping-display probe and its checked constructor are a pair.
      // Never substitute the generic constructor on an older host library.
      Object.assign(base.display,{
        sleepingPrimary:lib.func('bool ur_display_sleeping_primary(uint32_t)'),
        openSleeping:lib.func('void *ur_display_open_sleeping(uint32_t,int,int,int)')
      });
      // A snapshot is never opened unless all three operations are bound.
      Object.assign(base.display,{
        sleepSnapshot:lib.func('void *ur_display_sleep_snapshot(uint32_t)'),
        closeSleepSnapshot:lib.func('void ur_display_sleep_snapshot_close(void *)'),
        openChecked:lib.func('void *ur_display_open_checked(void *,int,int,int)')
      });
    } catch { /* Preserve console detection on unsupported display systems. */ }
    return base;
  } catch {return null;}
}
module.exports={files,macConsole,decodeFlags,modeMatches,decodeReusableModes};
