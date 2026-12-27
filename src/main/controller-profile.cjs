'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {t}=require('../shared/i18n-main.mjs');

const noLinks=process.platform==='darwin' ? 0x20000000 : fs.constants.O_NOFOLLOW; // O_NOFOLLOW_ANY
const {O_RDONLY,O_WRONLY,O_EXCL,O_CREAT,O_NONBLOCK}=fs.constants;
const denied=()=>Error(t('main.controllerProfile.denied'));
const check=ok=>{if (!ok) throw denied();};
const safe=fn=>{
  try {return fn();} catch {throw denied();}
};
const stat=file=>fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
const sameNode=(a,b)=>a && b && a.dev===b.dev && a.ino===b.ino && a.uid===b.uid && a.mode===b.mode;
const sameFile=(a,b)=>sameNode(a,b) && a.nlink===b.nlink && a.size===b.size &&
  a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
const absolute=dir=>typeof dir==='string' && path.isAbsolute(dir) && path.resolve(dir)===dir &&
  !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(dir);
const publicID=id=>typeof id==='string' && /^[0-9a-f]{64}$/.test(id);
const maxLocator=4096;

// The native chooser supplies the path. No search, userData redirection,
// selected profile writes or access to another profile's browser preferences.
function createControllerProfile({home,defaultDir}={}) {
  const uid=process.getuid?.();
  const locator=safe(()=>{
    check(Number.isInteger(uid) && uid>0 && uid===process.geteuid?.());
    check(absolute(home) && home!=='/' &&
      defaultDir===path.join(home,'Library','Application Support','Uni Remote'));
    return path.join(defaultDir,'controller-profile.json');
  });
  function selected(dir) {
    check(absolute(dir) && dir.startsWith(home+'/') && dir!==defaultDir &&
      !dir.startsWith(defaultDir+'/') && !defaultDir.startsWith(dir+'/'));
  }
  function directory(dir,probe=false) {
    // Check each component below home before following a path to any file.
    let name=home,info;
    for (const part of ['',...dir.slice(home.length+1).split('/')]) {
      if (part) name=path.join(name,part);
      info=stat(name);
      if (probe && part && !info) return null;
      check(info?.isDirectory());
      // Existing installations without a locator must not acquire stronger
      // path requirements just to start their ordinary default identity.
      if (!probe) check(info.uid===BigInt(uid) && !(info.mode&0o022n));
    }
    if (!probe) check(fs.realpathSync.native(dir)===dir);
    return info;
  }
  function privateFile(meta,limit) {
    check(meta?.isFile() && meta.uid===BigInt(uid) && meta.nlink===1n && (meta.mode&0o7777n)===0o600n);
    if (limit) check(meta.size>0n && meta.size<=BigInt(limit));
    return meta;
  }
  function exactFile(file,metadata,limit) {
    privateFile(metadata,limit);
    check(fs.realpathSync.native(file)===file);
    return metadata;
  }
  function checkedJSON(file,original) {
    const fd=fs.openSync(file,O_RDONLY|O_NONBLOCK|noLinks);
    try {
      check(sameFile(original,fs.fstatSync(fd,{bigint:true})));
      const bytes=Buffer.alloc(Number(original.size)+1);
      const n=fs.readSync(fd,bytes,0,bytes.length,0);
      check(BigInt(n)===original.size && sameFile(original,fs.fstatSync(fd,{bigint:true})) &&
        sameFile(original,stat(file)));
      const raw=bytes.subarray(0,n),value=JSON.parse(raw.toString('utf8'));
      // Both files are written by JSON.stringify. Re-encoding disallows
      // ambiguous duplicate fields, invalid UTF-8 and trailing content.
      check(value && typeof value==='object' && !Array.isArray(value) &&
        raw.equals(Buffer.from(JSON.stringify(value))));
      return value;
    } finally {fs.closeSync(fd);}
  }
  function snapshot(dir) {
    selected(dir);
    const root=directory(dir);
    const identity=path.join(dir,'identity.json'),trust=path.join(dir,'trusted.json');
    const a=exactFile(identity,stat(identity),65536),b=exactFile(trust,stat(trust),1048576);
    // Do not hold the parsed credentials in this closure. Unrelated cache
    // writes may change the directory timestamp, not its inode or modes.
    function valid() {
      try {
        return !!(sameNode(root,directory(dir)) && sameFile(a,stat(identity)) && sameFile(b,stat(trust)));
      } catch {return false;}
    }
    return {valid,identity,trust,a,b};
  }
  function inspect(dir) {
    return safe(()=>{
      const {valid,identity,trust,a,b}=snapshot(dir);
      const credentials=checkedJSON(identity,a),saved=checkedJSON(trust,b);
      check(valid());
      // Pairing validates the certificate, matching key, owner and peer pins.
      return Object.freeze({dir,credentials,saved,valid});
    });
  }
  // The startup probe must neither create folders nor open the locator.
  function present() {
    return safe(()=>{
      if (!directory(defaultDir,true)) return false;
      const file=stat(locator);
      if (!file) return false;
      directory(defaultDir);
      privateFile(file);
      return true;
    });
  }
  // Call only after an explicit local opt-in from another profile. Do not
  // manufacture a missing Library or Application Support hierarchy.
  function ensureDefault() {
    return safe(()=>{
      const parent=path.dirname(defaultDir),root=directory(parent);
      const existing=stat(defaultDir);
      if (!existing) fs.mkdirSync(defaultDir,{mode:0o700});
      const final=directory(defaultDir);
      check(sameNode(root,directory(parent)) &&
        (existing ? sameNode(existing,final) : (final.mode&0o7777n)===0o700n));
      return !existing;
    });
  }
  function load() {
    const root=directory(defaultDir),original=stat(locator);
    if (!original) return {root};
    const entry=checkedJSON(locator,exactFile(locator,original,maxLocator));
    const {dir,id}=entry;
    selected(dir); // Do not access the selected directory during startup here.
    check(publicID(id) && Object.hasOwn(entry,'id') && Object.hasOwn(entry,'dir') &&
      Object.keys(entry).length===2 && sameNode(root,directory(defaultDir)));
    return {root,original,entry};
  }
  function read() {return safe(()=>load().entry??null);}
  function set(dir,id) {
    return safe(()=>{
      check(publicID(id));
      const {valid}=snapshot(dir);
      const bytes=Buffer.from(JSON.stringify({dir,id}));
      check(bytes.length<=maxLocator);
      const {root,original}=load();
      const temp=locator+'.'+randomUUID();
      const fd=fs.openSync(temp,O_WRONLY|O_CREAT|O_EXCL|O_NONBLOCK|noLinks,0o600);
      let file,published=false;
      try {
        try {
          file=fs.fstatSync(fd,{bigint:true});
          fs.writeFileSync(fd,bytes);
          fs.fsyncSync(fd);
          file=privateFile(fs.fstatSync(fd,{bigint:true}),maxLocator);
          check(file.size===BigInt(bytes.length));
        } finally {fs.closeSync(fd);}
        check(valid() && sameNode(root,directory(defaultDir)) && sameFile(file,stat(temp)));
        const current=stat(locator);
        check(original ? sameFile(original,current) : !current);
        fs.renameSync(temp,locator);
        published=true;
        const stored=load();
        check(sameNode(file,stored.original) && stored.entry.dir===dir && stored.entry.id===id);
        if (!valid()) {
          // Do not leave a new opt-in behind if the selected files changed
          // during publication. A concurrent replacement belongs to its writer.
          if (sameNode(root,directory(defaultDir)) && sameFile(stored.original,stat(locator))) fs.unlinkSync(locator);
          throw denied();
        }
        return stored.entry;
      } finally {
        if (!published && sameNode(root,directory(defaultDir)) && sameNode(file,stat(temp))) fs.unlinkSync(temp);
      }
    });
  }
  function guardSelection() {
    return safe(()=>{
      const root=directory(defaultDir),original=exactFile(locator,stat(locator));
      return ()=>{
        try {return !!(sameNode(root,directory(defaultDir)) && sameFile(original,stat(locator)));}
        catch {return false;}
      };
    });
  }
  function clear() {
    return safe(()=>{
      // An invalid or obsolete locator can be removed even when its target
      // is gone. Never follow its contents or touch any profile file.
      const root=directory(defaultDir),original=stat(locator);
      if (!original) return false;
      exactFile(locator,original);
      check(sameNode(root,directory(defaultDir)) && sameFile(original,stat(locator)));
      fs.unlinkSync(locator);
      return true;
    });
  }
  return Object.freeze({inspect,read,set,clear,present,ensureDefault,guardSelection});
}
module.exports={createControllerProfile};
