'use strict';

// A headless display can disappear asynchronously after the session ends.
// Keep the existing assertion until the bounded restore check finishes. A
// successor can take it over without an intervening display power change.
function createSessionPower(power) {
  let current;
  function release(lease) {
    if (!lease || current!==lease) return;
    current=undefined;
    try {power.stop(lease.id);} catch {}
  }
  function start(type) {
    if (current?.type===type) {
      current={...current}; // Invalidate a previous session's deferred release.
      return;
    }
    const id=power.start(type);
    release(current);
    current={id,type};
  }
  function stop(restoring) {
    const lease=current;
    if (!lease) return;
    if (!restoring) return release(lease);
    const done=()=>release(lease);
    Promise.resolve(restoring).then(done,done);
  }
  return {start,stop};
}
module.exports={createSessionPower};
