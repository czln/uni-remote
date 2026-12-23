'use strict';
const fs = require('node:fs');
const os = require('node:os');

const root = '/Library/PrivilegedHelperTools/local.uniremote.readiness';
const parents = ['/Library', '/Library/PrivilegedHelperTools', root];
const fields = ['available','console','loginDone','screen','canPost','accessibility','display'];
// Darwin sys/fcntl.h. Node.js doesn't expose this through fs.constants on macOS.
const noFollowAny = 0x20000000;

function safeFile(stat) {
  return stat.isFile() && stat.uid===0 && stat.gid===0 && (stat.mode & 0o7777)===0o644 &&
    stat.nlink===1 && Number.isSafeInteger(stat.size) && stat.size>0 && stat.size<192;
}

// Local diagnostics only. Never use these flags as an authorization decision,
// as an identity check, or to enable a listener, pairing, screen or input.
function readLoginReadiness({io=fs, platform=process.platform, uptime=os.uptime, now=Date.now}={}) {
  if (platform!=='darwin') return {status:'missing'};
  try {
    for (const path of parents) {
      const dir=io.lstatSync(path);
      if (!dir.isDirectory() || dir.uid!==0 || dir.gid!==0 || (dir.mode & 0o022)) return {status:'invalid'};
    }
    const path=root+'/result.json';
    const original=io.lstatSync(path);
    if (!safeFile(original)) return {status:'invalid'};
    const fd=io.openSync(path,fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollowAny);
    let bytes;
    try {
      const file=io.fstatSync(fd);
      if (!safeFile(file) || file.ino!==original.ino || file.dev!==original.dev) return {status:'invalid'};
      const clock=now(), age=uptime()*1000;
      if (!Number.isFinite(clock) || !Number.isFinite(age) || age<0 ||
          !Number.isFinite(file.mtimeMs) || file.mtimeMs>clock) return {status:'invalid'};
      if (file.mtimeMs<=clock-age) return {status:'stale'};
      const buf=Buffer.alloc(192);
      if (io.readSync(fd,buf,0,buf.length,0)!==file.size) return {status:'invalid'};
      bytes=buf.subarray(0,file.size);
    } finally {
      io.closeSync(fd);
    }
    const data=JSON.parse(bytes.toString('utf8'));
    const flags={};
    for (const key of fields) {
      if (!Object.hasOwn(data,key) || typeof data[key]!=='boolean') return {status:'invalid'};
      flags[key]=data[key];
    }
    // Reject additional or repeated fields, malformed UTF-8 and noncanonical
    // output. Never forward arbitrary input or filesystem metadata to the UI.
    if (!bytes.equals(Buffer.from(JSON.stringify(flags)+'\n'))) return {status:'invalid'};
    if ((!flags.available && (flags.console || flags.loginDone)) ||
        ((!flags.available || !flags.console || flags.loginDone) &&
          (flags.screen || flags.canPost || flags.accessibility || flags.display))) return {status:'invalid'};
    return {status:'current',...flags};
  } catch (error) {
    return {status:error?.code==='ENOENT' ? 'missing':'invalid'};
  }
}

module.exports={readLoginReadiness};
