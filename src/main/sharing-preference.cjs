'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {t}=require('../shared/i18n-main.mjs');

// Only the separate first-login enrollment operation may add firstLogin.
// A normal user action writes a whole new record, never a partial update.
function sharingPreference(dir) {
  const file=path.join(dir,'sharing.json');
  const valid=stat=>stat?.isFile() && stat.nlink===1 && stat.size<=256 &&
    (process.platform==='win32' || (stat.uid===process.getuid() && !(stat.mode&0o077)));
  function read() {
    try {
      const original=fs.lstatSync(file);
      if (!valid(original)) return false;
      const fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0) | (fs.constants.O_NONBLOCK??0));
      try {
        const opened=fs.fstatSync(fd);
        if (!valid(opened) || opened.dev!==original.dev || opened.ino!==original.ino) return false;
        const data=Buffer.alloc(257);
        const n=fs.readSync(fd,data,0,data.length,0);
        if (n!==opened.size) return false;
        const raw=data.toString('utf8',0,n);
        // Both pending device selection and enrolled mode preserve ordinary hosting.
        return raw==='{"enabled":true}' || raw==='{"enabled":true,"firstLogin":true}' ||
          /^\{"enabled":true,"firstLogin(?:Setup)?":"[a-f0-9]{32}"\}$/.test(raw);
      } finally {fs.closeSync(fd);}
    } catch {return false;}
  }
  function save(enabled) {
    if (typeof enabled!=='boolean') throw Error(t('main.sharingPreference.invalid'));
    const temp=file+'.'+randomUUID();
    const fd=fs.openSync(temp,'wx',0o600);
    let published=false;
    try {
      try {
        fs.writeFileSync(fd,JSON.stringify({enabled}));
        fs.fsyncSync(fd);
      } finally {fs.closeSync(fd);}
      fs.renameSync(temp,file);
      published=true;
    } finally {if (!published) fs.unlinkSync(temp);}
  }
  return {read,save};
}
module.exports={sharingPreference};
