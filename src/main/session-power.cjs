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
  function start(type,route) {
    const reuse=current?.type===type;
    const id=reuse ? current.id : power.start(type);
    if (!reuse) release(current);
    // Handoff discards the stream's route before the next stream can fail.
    // Bind it to this lease, including when taking over an existing assertion.
    current={id,type,route};
  }
  function stop(restoring) {
    const lease=current;
    if (!lease) return;
    if (!restoring || lease.route!=='headless') return release(lease);
    const done=()=>release(lease);
    Promise.resolve(restoring).then(done,done);
  }
  return {start,stop};
}
module.exports={createSessionPower};
