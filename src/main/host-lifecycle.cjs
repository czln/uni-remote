'use strict';
const {t,translateKnownMessage}=require('../shared/i18n-main.mjs');

// server.close() stops accepting synchronously. Its callback can only run
// after the very control socket owned by the controller has closed.
function stopIncoming(state,listener,controller) {
  state.enabled=false;
  try { listener?.close(); } catch { /* A listener error may already have closed it. */ }
  if (state.session?.role==='host') controller.stop();
}

function mergeServiceState(state,snapshot,localSession) {
  const previous=state.winService.hostError || '';
  const message=typeof snapshot?.error==='string' ? translateKnownMessage(snapshot.error) : '';
  // A healthy status poll must not erase a failed mode switch or a local error.
  state.winService.hostError=message;
  if (previous && state.error===previous) state.error=message;
  else if (message && message!==previous && !localSession) state.error=message;
  if (!snapshot) return;
  state.enabled=snapshot.enabled===true;
  state.trusted=Array.isArray(snapshot.trusted) ? snapshot.trusted : [];
  if (!localSession) state.session=snapshot.session || null;
}

async function stopServiceSession(client,id,apply) {
  if (!id) throw Error(t('core.app.winServiceStopSessionFailed'));
  const snapshot=await client.sendCommand('stopSession',{id});
  if (!snapshot || snapshot.mode!=='service' || snapshot.session?.id===id)
    throw Error(t('core.app.winServiceStopSessionFailed'));
  apply(snapshot);
}

module.exports={stopIncoming,mergeServiceState,stopServiceSession};
