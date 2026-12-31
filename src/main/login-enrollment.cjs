'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {t}=require('../shared/i18n-main.mjs');

// A separate explicit opt-in is required per trusted controller. A saved
// enrollment is not by itself permission to serve a screen or accept input.
const fingerprint=id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id);
const supported=p=>p==='darwin' || p==='win32';
// Version 1 only ever granted a Mac. Never reinterpret it as Windows access.
const encode=(owner,peers)=>Buffer.from(JSON.stringify(peers.length===1 && peers[0].platform==='darwin'
  ? {version:1,owner,peer:peers[0].id} : {version:2,owner,peers:peers.map(({id,platform})=>({id,platform}))}));
const shared=Buffer.from('{"enabled":true}');
const closed=Buffer.from('{"enabled":false}');
const legacy=Buffer.from('{"enabled":true,"firstLogin":true}');
const validInstallation=value=>typeof value==='string' && /^[a-f0-9]{32}$/.test(value);
const marker=(installation,armed)=>Buffer.from(JSON.stringify(
  armed ? {enabled:true,firstLogin:installation} : {enabled:true,firstLoginSetup:installation}));
const error=()=>Error(t('main.loginEnrollment.recordUnavailable'));
const denied=()=>Error(t('main.loginEnrollment.cannotEnable'));
const sameFile=(a,b)=>a.dev===b.dev && a.ino===b.ino && a.ctimeNs===b.ctimeNs &&
    a.size===b.size && a.mtimeNs===b.mtimeNs && a.mode===b.mode && a.nlink===b.nlink && a.uid===b.uid;
const noLinks=process.platform==='darwin' ? 0x20000000 : fs.constants.O_NOFOLLOW; // O_NOFOLLOW_ANY

function createEnrollment({dir,pairing,eligible}) {
  const file=path.join(dir,'first-login.json');
  const preference=path.join(dir,'sharing.json');
  const uid=process.getuid?.();
  function checkDirectory() {
    if (!Number.isInteger(uid) || uid<=0 || uid!==process.geteuid?.() ||
        (process.platform==='darwin' && (uid<501 || uid>0x7fffffff || process.getgid()!==process.getegid() || process.getegid()===0)) ||
        !path.isAbsolute(dir) || fs.realpathSync.native(dir)!==dir) throw error();
    const d=fs.lstatSync(dir);
    if (!d.isDirectory() || d.uid!==uid || (d.mode&0o022)) throw error();
  }
  function validatePrivate(f) {
    if (!f.isFile() || f.uid!==BigInt(uid) || f.nlink!==1n ||
        (f.mode&0o7777n)!==0o600n) throw error();
  }
  function validate(f) {
    validatePrivate(f);
    if (f.size<1n || f.size>1048576n) throw error();
  }
  function unchanged(target,original) {
    const now=fs.lstatSync(target,{bigint:true});
    validate(now);
    if (!sameFile(original,now)) throw error();
  }
  function readChecked(target) {
    checkDirectory();
    const original=fs.lstatSync(target,{bigint:true,throwIfNoEntry:false});
    if (!original) return null;
    validate(original);
    const fd=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|noLinks);
    try {
      const before=fs.fstatSync(fd,{bigint:true});
      validate(before);
      if (!sameFile(original,before)) throw error();
      const bytes=Buffer.alloc(Number(before.size)+1);
      const n=fs.readSync(fd,bytes,0,bytes.length,0);
      if (BigInt(n)!==before.size || !sameFile(before,fs.fstatSync(fd,{bigint:true}))) throw error();
      unchanged(target,before);
      return {data:bytes.subarray(0,n),original};
    } finally {fs.closeSync(fd);}
  }
  function load() {
    const record=readChecked(file);
    if (!record) return null;
    const {data,original}=record;
    const entry=JSON.parse(data.toString('utf8'));
    const {owner}=entry;
    const peers=entry.version===1 ? [{id:entry.peer,platform:'darwin'}] : entry.peers;
    if (!fingerprint(owner) || !Array.isArray(peers) || !peers.length ||
        peers.some(p=>!fingerprint(p?.id) || p.id===owner || !supported(p.platform)) ||
        new Set(peers.map(p=>p.id)).size!==peers.length || !data.equals(encode(owner,peers))) throw error();
    return {owner,peers,original};
  }
  function sharing() {
    const record=readChecked(preference);
    if (!record || record.data.equals(closed)) return null;
    if (record.data.equals(legacy)) return {legacy:true,active:false,original:record.original};
    const match=/^\{"enabled":true,"firstLogin(Setup)?":"([a-f0-9]{32})"\}$/.exec(record.data.toString('utf8'));
    if (match) return {installation:match[2],active:!match[1],original:record.original};
    if (record.data.equals(shared)) return {active:false,original:record.original};
    throw error();
  }
  function publish(target,bytes,check,replace=false) {
    const temp=target+'.'+randomUUID();
    const fd=fs.openSync(temp,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|noLinks,0o600);
    let renamed=false;
    try {
      let written;
      try {
        fs.writeFileSync(fd,bytes);
        fs.fsyncSync(fd);
        written=fs.fstatSync(fd,{bigint:true});
        validate(written);
      } finally {fs.closeSync(fd);}
      checkDirectory();
      check();
      unchanged(temp,written);
      if (replace) {
        fs.renameSync(temp,target);
        renamed=true;
      } else {
        // Publish the opt-in exclusively. Readers reject the two-link state.
        fs.linkSync(temp,target);
      }
      return written;
    } finally {if (!renamed) fs.unlinkSync(temp);}
  }
  function clearMarker(snapshot,keepMode=false) {
    if (!snapshot?.installation && !snapshot?.legacy) return false;
    // Only downgrade a positively enabled, unchanged preference. A missing
    // or disabled preference is never created or rewritten by revocation.
    const next=keepMode && snapshot.installation ? marker(snapshot.installation,false) : shared;
    publish(preference,next,()=>unchanged(preference,snapshot.original),true);
    return true;
  }
  // Installer creates a fresh ID for every administrative approval. Device
  // grants from another installation can never be imported into a new one.
  function activate(installation) {
    const gate=sharing();
    if (!validInstallation(installation) || !gate || gate.installation || gate.legacy || load()) throw denied();
    publish(preference,marker(installation,false),()=>{
      unchanged(preference,gate.original);
      if (load()) throw denied();
    },true);
  }
  function mode() {
    try {return sharing()?.installation??null;} catch {return null;}
  }
  function migrateLegacy() {
    if (sharing()?.legacy) disable();
  }
  function trustedPlatform(owner,peer) {
    if (!fingerprint(owner) || !fingerprint(peer) || owner!==pairing.id || owner===peer) return;
    const trusted=pairing.trusted().filter(p=>p.id===peer);
    if (trusted.length===1 && supported(trusted[0].platform)) return trusted[0].platform;
  }
  function readAll() {
    try {
      const stored=load();
      if (!stored || stored.peers.some(p=>trustedPlatform(stored.owner,p.id)!==p.platform) || !sharing()?.active) return [];
      unchanged(file,stored.original);
      return stored.peers.map(p=>p.id);
    } catch {return [];}
  }
  function read() {return readAll()[0]??null;}
  function enable(peer,expectedPlatform) {
    const owner=pairing.id;
    let platform=expectedPlatform;
    function requireConsent() {
      try {
        const actual=trustedPlatform(owner,peer);
        if (eligible()===true && actual && (!platform || platform===actual)) {
          platform=actual;
          return;
        }
      } catch {}
      throw denied();
    }
    requireConsent();
    let stored,gate;
    try { stored=load();gate=sharing(); } catch {throw error();}
    if (!gate?.installation) throw denied();
    const present=stored?.peers.find(p=>p.id===peer);
    if (stored && (stored.owner!==owner || (present && present.platform!==platform) ||
        (!gate.active && (stored.peers.length!==1 || !present)))) throw Error(t('main.loginEnrollment.revokeExistingFirst'));
    if (stored && gate.active) {
      if (readAll().length!==stored.peers.length) throw error();
      if (present) return peer;
      const peers=[...stored.peers,{id:peer,platform}];
      const changed=publish(file,encode(owner,peers),()=>{
        requireConsent();
        unchanged(preference,gate.original);
        unchanged(file,stored.original);
      },true);
      if (!readAll().includes(peer)) {
        try {
          const current=load();
          if (current && current.original.dev===changed.dev && current.original.ino===changed.ino)
            publish(file,encode(owner,stored.peers),()=>unchanged(file,current.original),true);
        } catch {}
        throw error();
      }
      return peer;
    }
    let created,committed;
    try {
      // If an earlier attempt to remove the marker failed, disarm that
      // orphan first. Only a fresh explicit consent may arm the new record.
      if (!stored && gate.active && clearMarker(gate,true)) gate=sharing();
      if (!gate?.installation || gate.active) throw error();
      if (!stored) {
        publish(file,encode(owner,[{id:peer,platform}]),()=>{
          requireConsent();
          unchanged(preference,gate.original);
        });
        stored=load();
        if (stored?.owner!==owner || stored.peers.length!==1 || stored.peers[0].id!==peer || stored.peers[0].platform!==platform) throw error();
        created=stored.original;
      }
      committed=publish(preference,marker(gate.installation,true),()=>{
        requireConsent();
        unchanged(file,stored.original);
        unchanged(preference,gate.original);
      },true);
      if (read()!==peer) throw error();
      return peer;
    } catch {
      // A failed final recheck must not leave the marker armed against an
      // older, previously inactive grant. Preserve any newer preference.
      if (committed) {
        try {
          const current=sharing();
          if (current?.active && current.original.dev===committed.dev && current.original.ino===committed.ino)
            clearMarker(current,true);
        } catch {}
      }
      // Clean up only our newly published grant. A racing replacement or
      // an older inactive grant is never removed by a failed enable.
      if (created) {
        try { unchanged(file,created);fs.unlinkSync(file); } catch {}
      }
      throw error();
    }
  }
  function disable(peer) {
    let original,changed=false,failed=false;
    if (peer) {
      let stored;
      try {stored=load();} catch {
        // Even a corrupt grant file must not keep the independent gate armed.
        clearMarker(sharing());
        throw error();
      }
      if (!stored || !stored.peers.some(p=>p.id===peer)) return false;
      const remaining=stored.peers.filter(p=>p.id!==peer);
      if (remaining.length) {
        publish(file,encode(stored.owner,remaining),()=>unchanged(file,stored.original),true);
        return true;
      }
      original=stored.original;
    } else {
      // Full revocation needs no data from a damaged grant. Pin the private
      // file before updating the gate so we never remove a newer decision.
      try {
        checkDirectory();
        const candidate=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
        if (candidate) {validatePrivate(candidate);original=candidate;}
      } catch {failed=true;}
    }
    // Both actions must be attempted. Either success by itself denies access
    // even after ordinary sharing is turned on or the same Mac is re-paired.
    try { changed=clearMarker(sharing(),!!peer); } catch {failed=true;}
    try {
      if (original) {
        checkDirectory();
        if (!sameFile(original,fs.lstatSync(file,{bigint:true}))) throw error();
        fs.unlinkSync(file);
        changed=true;
      }
    } catch {failed=true;}
    if (failed) throw error();
    return changed;
  }
  // For removing a stale opt-in only. An orphaned record is never a grant.
  function recordedPeers() {try {return load()?.peers.map(p=>p.id)??[];} catch {return [];}}
  function recordedPeer() {return recordedPeers()[0]??null;}
  return Object.freeze({read,readAll,recordedPeer,recordedPeers,enable,disable,activate,mode,migrateLegacy});
}
module.exports={createEnrollment,validInstallation};
