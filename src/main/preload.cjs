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
    if (action==='confirmLoginSurface' && (payload!==null || typeof id!=='string' ||
        !document.hasFocus() || document.hidden || !navigator.userActivation?.isActive)) return;
    if (action==='loginItem' || action==='firstLogin' || action==='firstPermissions') {
      if (id!==undefined || !document.hasFocus() || !navigator.userActivation?.isActive) return;
      if (action==='loginItem' && typeof payload!=='boolean') return;
      if (action==='firstPermissions' && payload!==undefined) return;
      if (action==='firstLogin' && payload!==null &&
          (typeof payload!=='string' || !/^[0-9a-f]{64}$/.test(payload))) return;
    }
    if (action==='theme') {
      if (id!==undefined || !['system','dark','light'].includes(payload)) return;
    }
    ipcRenderer.send('uni:cmd',action,payload,id);
  }
});
