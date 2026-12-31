'use strict';
const {contextBridge,ipcRenderer}=require('electron');
// Expose no filesystem, dynamic channel names, or generic Electron objects.
contextBridge.exposeInMainWorld('uni',{
  listen(fn) {
    ipcRenderer.on('uni:event', (_event,type,body)=>fn(type,body));
    ipcRenderer.send('uni:cmd','initial');
  },
  command(action,payload,id) {
    if (action==='flash' && (id!==undefined || !document.hasFocus() || document.hidden ||
        !navigator.userActivation?.isActive || !['pilot','full','codec','network'].includes(payload))) return;
    if ((action==='confirmLoginSurface' || action==='wakeDisplay') && (payload!==null || typeof id!=='string' ||
        !document.hasFocus() || document.hidden || !navigator.userActivation?.isActive)) return;
    if (action==='openLogin' && typeof process!=='undefined' && process.platform==='win32' &&
        ((payload!==null && !Number.isSafeInteger(payload)) || typeof id!=='string' || !id ||
         !document.hasFocus() || document.hidden || !navigator.userActivation?.isActive)) return false;
    if (action==='loginItem' || action==='firstLogin' || action==='firstLoginMode' || action==='revokeFirstLogin') {
      if (id!==undefined || !document.hasFocus() || document.hidden || !navigator.userActivation?.isActive) return;
      if (action==='firstLoginMode' && !['enable','disable','remove'].includes(payload)) return;
      if (action==='loginItem' && typeof payload!=='boolean') return;
      if ((action==='revokeFirstLogin' || (action==='firstLogin' && payload!==null)) &&
          (typeof payload!=='string' || !/^[0-9a-f]{64}$/.test(payload))) return;
    }
    if (action==='theme') {
      if (id!==undefined || !['system','dark','light'].includes(payload)) return;
    }
    if (action==='locale') {
      if (id!==undefined || !['system','zh-CN','en'].includes(payload)) return;
    }
    if (action==='hudFrame') {
      if (typeof id!=='string' || !payload || typeof payload!=='object' ||
          !ArrayBuffer.isView(payload.bitmap) || payload.bitmap.BYTES_PER_ELEMENT!==1 ||
          !Number.isInteger(payload.width) || !Number.isInteger(payload.height) ||
          payload.width<1 || payload.height<1 || payload.width>4096 || payload.height>4096 ||
          payload.bitmap.byteLength!==payload.width*payload.height*4 ||
          !Array.isArray(payload.rect) || payload.rect.length!==4 ||
          !payload.rect.every(n=>typeof n==='number' && Number.isFinite(n) && n>=0 && n<=32768) ||
          !(payload.rect[2]>0) || !(payload.rect[3]>0)) return;
    }
    if (action==='hudClear' && (typeof id!=='string' || (payload!==null && payload!==undefined))) return;
    if (action==='setAudio') {
      if (typeof id!=='string' || !id || !payload || typeof payload!=='object' || Array.isArray(payload) ||
          typeof payload.enabled!=='boolean' ||
          (payload.volume!==undefined &&
            (typeof payload.volume!=='number' || !Number.isFinite(payload.volume) ||
             payload.volume<0 || payload.volume>1))) return;
    }
    ipcRenderer.send('uni:cmd',action,payload,id);
  },
  winServiceAction(payload) {
    if (!document.hasFocus() || document.hidden || !navigator.userActivation?.isActive) {
      return Promise.resolve(null);
    }
    if (!payload || typeof payload!=='object' || Array.isArray(payload)) {
      return Promise.resolve(null);
    }
    const keys=Object.keys(payload);
    if (keys.length!==1 || keys[0]!=='action' ||
        !['install','start','stop','uninstall','refresh'].includes(payload.action)) {
      return Promise.resolve(null);
    }
    if (typeof ipcRenderer.invoke!=='function') return Promise.resolve(null);
    return ipcRenderer.invoke('uni-remote:win-service',{action:payload.action});
  }
});
