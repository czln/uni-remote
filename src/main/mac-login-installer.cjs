'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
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

function samePackage(original,current) {
  return current?.isFile() && current.nlink===1 && current.dev===original.dev &&
    current.ino===original.ino && current.uid===original.uid && current.mode===original.mode &&
    current.size===original.size && current.ctimeMs===original.ctimeMs && current.mtimeMs===original.mtimeMs;
}

// A Finder copy can be group-writable. Never give Installer a mutable
// package in that case. Snapshot the verified inode into a private directory.
async function openPrivateCopy(source,expected,launch) {
  const noLinks=process.platform==='darwin' ? 0x20000000 : fs.constants.O_NOFOLLOW;
  if (expected.uid!==process.getuid?.() || expected.size<1 || expected.size>8*1024*1024) return false;
  const fd=fs.openSync(source,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|noLinks);
  let data;
  try {
    if (!samePackage(expected,fs.fstatSync(fd))) return false;
    data=Buffer.alloc(expected.size);
    if (fs.readSync(fd,data,0,data.length,0)!==data.length || !samePackage(expected,fs.fstatSync(fd))) return false;
  } finally {fs.closeSync(fd);}
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'uni-login-'));
  const copy=path.join(dir,path.basename(source));
  try {
    fs.writeFileSync(copy,data,{flag:'wx',mode:0o400});
    try {return await launch(copy);}
    finally {fs.unlinkSync(copy);}
  } finally {fs.rmdirSync(dir);}
}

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
    if (!pkg?.isFile() || pkg.nlink!==1 || (pkg.mode&0o6002) ||
        await machine.verifyLoginInstaller()!==true || problem() || allowed()!==true) return false;
    if (!samePackage(pkg,stat(packages[action]))) return false;
    const launch=async file=>{
      await run('/usr/bin/open',['-W','-n','-a',installer,file],{
        env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},maxBuffer:4096,encoding:'utf8',timeout:600000
      });
      // Installer closed. Only the caller can check the new verified generation.
      return true;
    };
    return pkg.mode&0o020 ? openPrivateCopy(packages[action],pkg,launch) : launch(packages[action]);
  }
  return Object.freeze({present,problem,open});
}
module.exports={macLoginInstaller};
