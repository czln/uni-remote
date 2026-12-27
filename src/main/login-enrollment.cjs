'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {t}=require('../shared/i18n-main.mjs');

// This is a second, explicit opt-in for one previously paired Mac. A saved
// enrollment is not by itself permission to serve a screen or accept input.
const fingerprint=id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id);
const encode=(owner,peer)=>Buffer.from(JSON.stringify({version:1,owner,peer}));
const shared=Buffer.from('{"enabled":true}');
const closed=Buffer.from('{"enabled":false}');
const authorized=Buffer.from('{"enabled":true,"firstLogin":true}');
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
  function validate(f) {
    if (!f.isFile() || f.uid!==BigInt(uid) || f.nlink!==1n ||
        (f.mode&0o7777n)!==0o600n || f.size<1n || f.size>256n) throw error();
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
      const bytes=Buffer.alloc(257);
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
    const {owner,peer}=JSON.parse(data.toString('utf8'));
    if (!fingerprint(owner) || !fingerprint(peer) || owner===peer || !data.equals(encode(owner,peer))) throw error();
    return {owner,peer,original};
  }
  function sharing() {
    const record=readChecked(preference);
    if (!record || record.data.equals(closed)) return null;
    if (record.data.equals(authorized)) return {active:true,original:record.original};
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
  function clearMarker(snapshot) {
    if (!snapshot?.active) return false;
    // Only downgrade a positively enabled, unchanged preference. A missing
    // or disabled preference is never created or rewritten by revocation.
    publish(preference,shared,()=>unchanged(preference,snapshot.original),true);
    return true;
  }
  function matches(owner,peer) {
    if (!fingerprint(owner) || !fingerprint(peer) || owner!==pairing.id || owner===peer) return false;
    const trusted=pairing.trusted().filter(p=>p.id===peer);
    return trusted.length===1 && trusted[0].platform==='darwin';
  }
  function read() {
    try {
      const stored=load();
      if (!stored || !matches(stored.owner,stored.peer) || !sharing()?.active) return null;
      unchanged(file,stored.original);
      return stored.peer;
    } catch {return null;}
  }
  function enable(peer) {
    const owner=pairing.id;
    function requireConsent() {
      try {
        if (eligible()===true && matches(owner,peer)) return;
      } catch {}
      throw denied();
    }
    requireConsent();
    let stored,gate;
    try { stored=load();gate=sharing(); } catch {throw error();}
    if (!gate) throw denied();
    if (stored && (stored.owner!==owner || stored.peer!==peer)) throw Error(t('main.loginEnrollment.revokeExistingFirst'));
    if (stored && gate.active) return peer;
    let created,committed;
    try {
      // If an earlier attempt to remove the marker failed, disarm that
      // orphan first. Only a fresh explicit consent may arm the new record.
      if (!stored && clearMarker(gate)) gate=sharing();
      if (!gate || gate.active) throw error();
      if (!stored) {
        publish(file,encode(owner,peer),()=>{
          requireConsent();
          unchanged(preference,gate.original);
        });
        stored=load();
        if (stored?.owner!==owner || stored.peer!==peer) throw error();
        created=stored.original;
      }
      committed=publish(preference,authorized,()=>{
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
            clearMarker(current);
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
  function disable() {
    // Both actions must be attempted. Either success by itself denies access
    // even after ordinary sharing is turned on or the same Mac is re-paired.
    let changed=false,failed=false;
    try { changed=clearMarker(sharing()); } catch {failed=true;}
    try {
      const stored=load();
      if (stored) {
        unchanged(file,stored.original);
        fs.unlinkSync(file);
        changed=true;
      }
    } catch {failed=true;}
    if (failed) throw error();
    return changed;
  }
  // For removing a stale opt-in only. An orphaned record is never a grant.
  function recordedPeer() { try {return load()?.peer??null;} catch {return null;} }
  return Object.freeze({read,recordedPeer,enable,disable});
}
module.exports={createEnrollment};
