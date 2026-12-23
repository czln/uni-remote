'use strict';
const {contextBridge,ipcRenderer}=require('electron');
// Expose no filesystem, dynamic channel names, or generic Electron objects.
contextBridge.exposeInMainWorld('uni',{
  listen(fn) {
    ipcRenderer.on('uni:event', (_event,type,body)=>fn(type,body));
    ipcRenderer.send('uni:cmd','initial');
  },
  command(action,payload,id) {
    ipcRenderer.send('uni:cmd',action,payload,id);
  }
});
