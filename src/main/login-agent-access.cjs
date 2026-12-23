'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFile}=require('node:child_process');

const agent='/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginAgent.app';
const size=Buffer.byteLength('UR_ACCESS 0 0\n');
const noLinks=process.platform==='darwin'?0x20000000:fs.constants.O_NOFOLLOW; // O_NOFOLLOW_ANY
const same=(a,b)=>a.ino===b.ino && a.dev===b.dev;
const snapshot={bigint:true};

// Launch Services must evaluate the signed agent as its own application.
// This preflight describes the current Aqua session only. The LoginWindow
// agent must still independently check its environment on every launch.
function launch(run,file) {
  const args=['-n','-g','-W','--stdout',file,'--stderr','/dev/null',agent,'--args','--check-access'];
  const options={env:{PATH:'/usr/bin:/bin'},shell:false,timeout:6000,maxBuffer:256};
  return new Promise(resolve=>{
    // The wait is bounded even if the launcher leaves a pipe open on exit.
    const deadline=setTimeout(()=>resolve(false),options.timeout+250);
    function done(error,stdout,stderr) {
      clearTimeout(deadline);
      resolve(!error && !stdout?.length && !stderr?.length);
    }
    try {run('/usr/bin/open',args,options,done);} catch {done(true);}
  });
}

async function probe(uid,installed,run,io) {
  const root=io.realpathSync.native(os.tmpdir());
  if (!path.isAbsolute(root)) return null;
  const dir=io.mkdtempSync(path.join(root,'ur-agent-access-'));
  const parent=io.lstatSync(dir,snapshot);
  const file=path.join(dir,'access');
  const directory=s=>s.isDirectory() && s.uid===uid && (s.mode&0o7777n)===0o700n;
  const regular=s=>s.isFile() && s.uid===uid && s.nlink===1n && (s.mode&0o7777n)===0o600n;
  const unchanged=()=>{const s=io.lstatSync(dir,snapshot);return directory(s) && same(parent,s);};
  if (!directory(parent)) {
    if (parent.isDirectory() && parent.uid===uid) io.rmdirSync(dir);
    return null;
  }
  let created=false;
  try {
    // Keep this exact inode open for the entire launch. No second open of
    // untrusted output, even if the pathname is replaced while waiting.
    const fd=io.openSync(file,fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_EXCL|noLinks,0o600);
    created=true;
    try {
      const original=io.fstatSync(fd,snapshot);
      const linked=()=>{const s=io.lstatSync(file,snapshot);return regular(s) && same(original,s);};
      if (!regular(original) || original.size!==0n || !unchanged() || !linked()) return null;
      if (!await launch(run,file) || installed()!==true || !unchanged() || !linked()) return null;
      const before=io.fstatSync(fd,snapshot);
      if (!regular(before) || !same(original,before) || before.size!==BigInt(size)) return null;
      const data=Buffer.alloc(size+1);
      if (io.readSync(fd,data,0,data.length,0)!==size) return null;
      const after=io.fstatSync(fd,snapshot);
      if (!regular(after) || !same(before,after) || after.size!==before.size ||
          after.ctimeNs!==before.ctimeNs || after.mtimeNs!==before.mtimeNs || !unchanged() || !linked()) return null;
      // 'ascii' masks high bits. latin1 preserves each byte for the exact grammar.
      const match=/^UR_ACCESS ([01]) ([01])\n$/.exec(data.toString('latin1',0,size));
      return match?{screen:match[1]==='1',input:match[2]==='1'}:null;
    } finally {io.closeSync(fd);}
  } finally {
    // Never traverse another directory or recursively remove unexpected files.
    if (!unchanged()) throw Error('Temporary directory changed');
    if (created) io.rmSync(file,{force:true});
    io.rmdirSync(dir);
  }
}

// Only the fixed, local installation can be queried. No arguments from IPC.
function createAgentAccess({installed,platform=process.platform,user=process,run=execFile,io=fs}={}) {
  let busy=false;
  return async function checkAccess() {
    if (platform!=='darwin' || busy) return null;
    busy=true;
    try {
      const uid=user.getuid(),gid=user.getgid();
      if (!Number.isInteger(uid) || uid<501 || uid>0x7fffffff || user.geteuid()!==uid ||
          !Number.isInteger(gid) || gid<1 || gid>0x7fffffff || user.getegid()!==gid || installed()!==true) return null;
      return await probe(BigInt(uid),installed,run,io);
    } catch {return null;}
    finally {busy=false;}
  };
}
module.exports={createAgentAccess};
