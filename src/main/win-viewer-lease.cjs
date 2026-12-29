'use strict';
const {t}=require('../shared/i18n-main.mjs');

// The user process always owns the viewer. In service mode the SYSTEM host
// must also exclude incoming handshakes, even if it is currently disabled.
// The named pipe, not the device's persisted access preference, owns the lease.
function createWinViewerLease({client,serviceActive,refresh,available,connect,stop,update,warn}) {
  let current=null;
  const occupied=()=>Boolean(client.lastHostStatus?.session || client.lastHostStatus?.pairing);
  const owns=()=>serviceActive() && client.connected && client.lastHostStatus?.viewerLeaseSupported===true &&
    client.lastHostStatus.viewerReserved===true && client.lastHostStatus.viewerOwner===true && !occupied();
  function issue() {
    if (!serviceActive()) return '';
    if (!client.connected || !client.lastHostStatus) return t('main.winServiceClient.pipeConnectFailed');
    if (!client.lastHostStatus.viewerLeaseSupported) return t('main.session.winViewerServiceUpgrade');
    return '';
  }
  function busy() {
    return Boolean(current || (serviceActive() &&
      (client.lastHostStatus?.viewerReserved || occupied())));
  }
  function release(token) {
    if (!token || current!==token || token.releasing) return;
    token.cancelled=true;
    if (token.checking || token.acquiring) return; // First settle the pending request.
    if (!token.acquired || !owns()) {
      current=null;
      update();
      return;
    }
    token.releasing=true;
    update();
    void client.sendCommand('releaseViewer',{}, {autoConnect:false}).catch(error=>{
      if (current===token) warn(error.message || t('main.winServiceHost.notViewerOwner'));
    }).finally(()=>{
      if (current!==token) return;
      current=null;
      update();
    });
  }
  async function dial(payload) {
    if (busy()) throw Error(t('main.winServiceHost.viewerBusy'));
    const token={service:false,checking:true,acquiring:false,cancelled:false,releasing:false};
    current=token;
    try {
      // The SCM can have changed independently since the last GUI status.
      // Keep local incoming sessions and repeated dial clicks out while querying.
      update();
      try { await refresh(); }
      finally { token.checking=false; }
      if (token.cancelled) { release(token); return; }
      const problem=issue();
      if (problem) throw Error(problem);
      token.service=serviceActive();
      if (token.service) {
        if (client.lastHostStatus.viewerReserved || occupied())
          throw Error(t('main.winServiceHost.viewerBusy'));
        token.acquiring=true;
        update();
        try {
          await client.sendCommand('acquireViewer',{}, {autoConnect:false});
          token.acquired=true;
        }
        finally { token.acquiring=false; }
      }
      if (token.cancelled) { release(token); return; }
      if (current!==token || token.service!==serviceActive() || (token.service && !owns()))
        throw Error(t('main.winServiceHost.notViewerOwner'));
      if (!available()) throw Error(t('core.app.cannotVerifyUnlocked'));
      connect(payload);
    } catch (error) {
      release(token);
      throw error;
    }
  }
  function changed() {
    const token=current;
    if (!token || token.checking || token.releasing) return;
    if (token.service===serviceActive() && (!token.service || (client.connected &&
        (token.acquiring || owns())))) return;
    token.cancelled=true;
    current=null;
    if (!token.acquiring) stop(t('main.winServiceHost.notViewerOwner'));
    update();
  }
  return {dial,issue,busy,changed,end:()=>release(current),
    cancelPending() { if (current?.checking || current?.acquiring) current.cancelled=true; },
    get pending() { return !!(current?.checking || current?.acquiring || current?.releasing); }};
}

module.exports={createWinViewerLease};
