'use strict';

const CORE_GRAPHICS='/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics';

function makePermissions({platform=process.platform,systemPreferences,ffi}={}) {
  let library,preflight,prompt,posting;

  function preferences() {
    if (systemPreferences===undefined) systemPreferences=require('electron').systemPreferences ?? null;
    return systemPreferences;
  }

  // Keep the library alive for the lifetime of its bound symbols. Never cache
  // an authorization decision; the user can revoke access during a session.
  function bind(name) {
    try {
      if (library===undefined) {
        library=null;
        const api=ffi===undefined ? require('koffi') : ffi;
        library=api?.load(CORE_GRAPHICS) ?? null;
      }
      const fn=library?.func('bool '+name+'()');
      return typeof fn==='function' ? fn : null;
    } catch {return null;}
  }

  function screen() {
    if (preflight===undefined) preflight=bind('CGPreflightScreenCaptureAccess');
    try {
      // Fall back only for an unavailable API. A denial or failed call wins.
      if (preflight) return preflight()===true;
      return preferences()?.getMediaAccessStatus('screen')==='granted';
    } catch {return false;}
  }

  function input() {
    try {return preferences()?.isTrustedAccessibilityClient(false)===true;}
    catch {return false;}
  }

  function canPost() {
    if (platform!=='darwin') return null;
    if (posting===undefined) posting=bind('CGPreflightPostEventAccess');
    if (!posting) return null;
    try {
      const value=posting();
      return typeof value==='boolean'?value:null;
    } catch {return null;}
  }

  function check() {
    if (platform!=='darwin') return {screen:true,input:true};
    return {screen:screen(),input:input()};
  }

  // Only an explicit click on the corresponding local button may prompt.
  function request(which) {
    if (platform!=='darwin') return check();
    if (which==='screen') {
      if (screen()) return {screen:true,input:input()};
      if (prompt===undefined) prompt=bind('CGRequestScreenCaptureAccess');
      try {prompt?.();}
      catch {return {screen:false,input:input()};}
    } else if (which==='input') {
      if (input()) return {screen:screen(),input:true};
      try {preferences()?.isTrustedAccessibilityClient(true);}
      catch {return {screen:screen(),input:false};}
    }
    return check();
  }

  return Object.freeze({check,request,canPost});
}

module.exports={makePermissions};
