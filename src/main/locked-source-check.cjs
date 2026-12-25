'use strict';
// Explicit diagnostic launch, one action after checking both running builds.
// No browser window, input, image storage or desktop fallback.
const fs=require('node:fs');
const path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const {files,decodeFlags}=require('./mac-console.cjs');
const {sharingPreference}=require('./sharing-preference.cjs');
const {makePermissions}=require('./mac-permissions.cjs');

async function check(app) {
  const report=data=>fs.writeSync(1,JSON.stringify(data)+'\n');
  const dir=path.join(app.getPath('appData'),'Uni Remote');
  if (process.platform!=='darwin' || !app.isPackaged) return app.exit(77);
  const paired=process.argv.includes('--check-paired-window');
  const mode=app.commandLine.getSwitchValue('trial-role');
  const peer=app.commandLine.getSwitchValue('trial-peer');
  const sourceMode=app.commandLine.getSwitchValue('trial-source');
  if (paired && (process.argv.includes('--check-locked-source') ||
      !['host-window','host-display','host-main','viewer'].includes(mode) ||
      !require('./discovery.cjs').allowed(peer))) return app.exit(77);
  if ((!paired || mode!=='viewer') && app.getPath('userData')!==dir) return app.exit(77);
  const library=require('koffi').load(files(true).video);
  const trial=library.func('int ur_preview_trial(int)');
  const flags=library.func('int ur_console_flags()');
  const outputState=library.func('int ur_output_state()');
  const steps=library.func('uint32_t ur_preview_steps(bool)');
  const permissions=makePermissions();
  const enabled=sharingPreference(dir);
  const permitted=()=>{
    const s=decodeFlags(flags());
    return s.known && s.console && s.loginDone && s.locked && enabled.read() &&
      outputState()===1 && permissions.check().screen;
  };
  const gate=new Promise(resolve=>process.once('SIGUSR2',resolve));
  const expire=setTimeout(()=>app.exit(75),150000);
  report({phase:'waiting',pid:process.pid,version:app.getVersion()});
  await gate;
  clearTimeout(expire);
  setTimeout(()=>app.exit(74),34000);
  if (paired) return require('./paired-window-check.cjs').run({app,mode,peer,report});
  const s=decodeFlags(flags());
  report({phase:'preflight',locked:s.locked,onConsole:s.console,loggedIn:s.loginDone,
    enabled:enabled.read(),...permissions.check(),canPost:permissions.canPost()});
  if (!permitted()) return app.exit(77);
  const strategies=sourceMode ? (/^[1245]$/.test(sourceMode)?[Number(sourceMode)]:[]) : [4,5,1,2];
  if (!strategies.length) return app.exit(64);
  for (const strategy of strategies) {
    if (!permitted()) return app.exit(77);
    steps(true);
    let result=trial(strategy);
    let stopping=false;
    while (result===0) {
      await wait(50);
      if (!stopping && !permitted()) {stopping=true;result=trial(3);}
      else result=trial(0);
    }
    if (stopping || !permitted()) return app.exit(77);
    report({phase:'result',strategy,result,steps:steps(false)});
    if ([-1,-2,-16,-17,-18,-27,-30].includes(result) || strategy===strategies.at(-1)) break;
    await wait(3600); // Allow system capture overlays to retire before a new inventory.
  }
  report({phase:'finished'});
  app.exit(0);
}
module.exports={check};
