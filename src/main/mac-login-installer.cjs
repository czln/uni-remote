'use strict';
const fs=require('node:fs');
const os=require('node:os');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {t}=require('../shared/i18n-main.mjs');

const root='/Applications/Uni Remote.app/Contents';
const installer='/System/Library/CoreServices/Installer.app';
const jobs=['/Library/LaunchAgents/local.uniremote.firstlogin.agent.plist',
  '/Library/LaunchDaemons/local.uniremote.firstlogin.broker.plist',
  '/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginBroker'];
const packages=Object.freeze({
  enable:root+'/Resources/FirstLogin/Enable.pkg',
  remove:root+'/Resources/FirstLogin/Remove.pkg'
});

// No path, account, command or credential can be supplied by a renderer.
// The system Installer owns the authorization UI. Its exit status is not an
// installation receipt. The caller reads the signed pair and fresh generation.
function macLoginInstaller({machine,executable=process.execPath,system=os.release(),
    stat=file=>fs.lstatSync(file,{throwIfNoEntry:false}),run=promisify(execFile)}) {
  function present() {
    try {return jobs.some(file=>!!stat(file));} catch {return true;}
  }
  function problem() {
    const [major,minor]=system.split('.').map(Number);
    if (!(major>23 || (major===23 && minor>=4))) return t('main.firstLogin.unsupported');
    if (executable!==root+'/MacOS/Uni Remote') return t('main.firstLogin.moveApp');
    try {
      if (typeof machine?.verifyLoginInstaller==='function' && typeof machine?.firstLoginInstallation==='function' &&
          Object.values(packages).every(file=>stat(file)?.isFile())) return '';
    } catch {}
    return t('main.firstLogin.signedBuild');
  }
  async function open(action,allowed) {
    if (typeof action!=='string' || !Object.hasOwn(packages,action) || problem() || allowed()!==true) return false;
    const pkg=stat(packages[action]);
    const prior=stat(jobs[1]);
    if (!pkg?.isFile() || pkg.nlink!==1 || (pkg.mode&0o022) ||
        await machine.verifyLoginInstaller()!==true || problem() || allowed()!==true) return false;
    const checked=stat(packages[action]);
    if (!checked?.isFile() || checked.dev!==pkg.dev || checked.ino!==pkg.ino ||
        checked.size!==pkg.size || checked.ctimeMs!==pkg.ctimeMs) return false;
    await run('/usr/bin/open',['-W','-n','-a',installer,packages[action]],{
      env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},maxBuffer:4096,encoding:'utf8',timeout:600000
    });
    // Installer can exit successfully even after Cancel. Require evidence of a
    // committed replacement in addition to the signature and generation checks.
    if (action==='remove') return true;
    const after=stat(jobs[1]);
    return !!after?.isFile() && after.uid===0 && after.gid===0 && after.nlink===1 &&
      (after.mode&0o7777)===0o644 && (!prior || prior.dev!==after.dev || prior.ino!==after.ino);
  }
  return Object.freeze({present,problem,open});
}
module.exports={macLoginInstaller};
