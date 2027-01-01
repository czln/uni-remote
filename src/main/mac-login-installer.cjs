'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {t}=require('../shared/i18n-main.mjs');

const root='/Applications/Uni Remote.app/Contents';
const installer='/System/Library/CoreServices/Installer.app';
const broker='system/local.uniremote.firstlogin.broker';
const brokerFile='/Library/LaunchDaemons/local.uniremote.firstlogin.broker.plist';
const brokerPath='/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginBroker';
const jobs=['/Library/LaunchAgents/local.uniremote.firstlogin.agent.plist',brokerFile,brokerPath];
const packages=Object.freeze({
  enable:root+'/Resources/FirstLogin/Enable.pkg',
  remove:root+'/Resources/FirstLogin/Remove.pkg'
});

function samePackage(original,current) {
  return current?.isFile() && current.nlink===1n && current.dev===original.dev &&
    current.ino===original.ino && current.uid===original.uid && current.gid===original.gid &&
    current.mode===original.mode && current.size===original.size &&
    current.ctimeNs===original.ctimeNs && current.mtimeNs===original.mtimeNs;
}

function readPackage(source,expected) {
  const noLinks=process.platform==='darwin' ? 0x20000000 : fs.constants.O_NOFOLLOW;
  if (!expected?.isFile() || expected.nlink!==1n || (expected.mode&0o6002n) ||
      (expected.uid!==0n && Number(expected.uid)!==process.getuid?.()) ||
      expected.size<1n || expected.size>8n*1024n*1024n) return null;
  const fd=fs.openSync(source,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|noLinks);
  try {
    if (!samePackage(expected,fs.fstatSync(fd,{bigint:true}))) return null;
    const data=Buffer.alloc(Number(expected.size));
    for (let offset=0;offset<data.length;) {
      const n=fs.readSync(fd,data,offset,data.length-offset,offset);
      if (!n) return null;
      offset+=n;
    }
    return samePackage(expected,fs.fstatSync(fd,{bigint:true})) ? data : null;
  } finally {fs.closeSync(fd);}
}

// Even a read-only package can live below a writable directory. Only hand
// Installer the bytes checked against the bundle's signature, for both actions.
async function openPrivateCopy(source,data,run) {
  // Use the system sticky directory, independent of a redirected TMPDIR.
  const tmp=process.platform==='darwin' ? '/private/tmp' : os.tmpdir();
  const dir=fs.mkdtempSync(path.join(tmp,'uni-login-'));
  const copy=path.join(dir,path.basename(source));
  try {
    fs.writeFileSync(copy,data,{flag:'wx',mode:0o400});
    // A timeout would kill only open, leaving Installer asking the administrator
    // to approve a package that the finally block had already deleted.
    await run('/usr/bin/open',['-W','-n','-a',installer,copy],{
      env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},maxBuffer:4096,encoding:'utf8'
    });
    return true;
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}

// No path, account, command or credential can be supplied by a renderer.
// The system Installer owns the authorization UI. Its exit status is not an
// installation receipt. The caller reads the signed pair and fresh generation.
function macLoginInstaller({machine,executable=process.execPath,system=os.release(),
    stat=file=>fs.lstatSync(file,{bigint:true,throwIfNoEntry:false}),run=promisify(execFile)}) {
  function present() {
    try {return jobs.some(file=>!!stat(file));} catch {return true;}
  }
  // A deleted plist can leave a live job. This read only controls cleanup
  // visibility. Setup independently checks the job before any bootout.
  async function loaded() {
    try {
      const {stdout}=await run('/bin/launchctl',['print',broker],{
        env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},maxBuffer:65536,encoding:'utf8',timeout:2000
      });
      return stdout.startsWith(broker+' = {\n') && stdout.includes('\n\tpath = '+brokerFile+'\n') &&
        stdout.includes('\n\tprogram = '+brokerPath+'\n') &&
        stdout.includes('\n\tusername = '+os.userInfo().username+'\n') ? true : null;
    } catch (error) {
      return error?.code===113 && !error.stdout ? false : null; // service not found
    }
  }
  function problem() {
    const [major,minor]=system.split('.').map(Number);
    if (!(major>23 || (major===23 && minor>=4))) return t('main.firstLogin.unsupported');
    if (executable!==root+'/MacOS/Uni Remote') return t('main.firstLogin.moveApp');
    try {
      if (typeof machine?.verifyLoginInstaller==='function' && typeof machine?.firstLoginInstallation==='function' &&
          typeof machine?.firstLoginInstallationAsync==='function' &&
          Object.values(packages).every(file=>stat(file)?.isFile())) return '';
    } catch {}
    return t('main.firstLogin.signedBuild');
  }
  async function open(action,allowed) {
    if (typeof action!=='string' || !Object.hasOwn(packages,action) || problem() || allowed()!==true) return false;
    const source=packages[action],pkg=stat(source);
    const data=readPackage(source,pkg);
    if (!data || await machine.verifyLoginInstaller(action,data)!==true ||
        problem() || allowed()!==true || !samePackage(pkg,stat(source))) return false;
    return openPrivateCopy(source,data,run);
  }
  return Object.freeze({present,loaded,problem,open});
}
module.exports={macLoginInstaller};
