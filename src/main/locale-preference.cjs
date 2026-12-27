'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {LOCALES,normalizePreference,t}=require('../shared/i18n.mjs');

const MODES=new Set(LOCALES);
const normalizeLocale=normalizePreference;

function localePreference(dir) {
  const file=path.join(dir,'locale.json');
  const valid=stat=>stat?.isFile() && stat.nlink===1 && stat.size<=64 &&
    (process.platform==='win32' || (stat.uid===process.getuid() && !(stat.mode&0o077)));
  function read() {
    try {
      const original=fs.lstatSync(file);
      if (!valid(original)) return 'system';
      const fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0) | (fs.constants.O_NONBLOCK??0));
      try {
        const opened=fs.fstatSync(fd);
        if (!valid(opened) || opened.dev!==original.dev || opened.ino!==original.ino) return 'system';
        const data=Buffer.alloc(65);
        const n=fs.readSync(fd,data,0,data.length,0);
        if (n!==opened.size) return 'system';
        const parsed=JSON.parse(data.toString('utf8',0,n));
        return normalizeLocale(parsed?.locale);
      } finally {fs.closeSync(fd);}
    } catch {return 'system';}
  }
  function save(locale) {
    if (!MODES.has(locale)) throw Error(t('core.locale.invalid'));
    const temp=file+'.'+randomUUID();
    const fd=fs.openSync(temp,'wx',0o600);
    let published=false;
    try {
      try {
        fs.writeFileSync(fd,JSON.stringify({locale}));
        fs.fsyncSync(fd);
      } finally {fs.closeSync(fd);}
      fs.renameSync(temp,file);
      published=true;
    } finally {if (!published) fs.unlinkSync(temp);}
  }
  return {read,save};
}

module.exports={localePreference,normalizeLocale,normalizePreference};
