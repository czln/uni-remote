// Counters are converted to rates on the machine that recorded them.
// Age means time since receipt, not a difference between two host clocks.
const MAX_SAMPLES = 1800;
const HOST_TTL_MS = 2500;
const PING_TTL_MS = 9500;

export function createHistory(now = () => performance.now()) {
  const rows = [], pending = [];
  const start = now();
  let ping, lastHostId=0;
  return {
    host(sample) {
      // Host and viewer tick independently. A late report can arrive right
      // beside the next one. Carry at most one extra to the next tick and
      // never repeat a count when there is no new report. Older peers have
      // no ordinal, but each incoming event is still consumed only once.
      const id=sample?.hostSampleId;
      if (!sample || (id!=null && (!Number.isSafeInteger(id) || id<=lastHostId))) return;
      if (id!=null) lastHostId=id;
      pending.push({sample, at:now()});
      if (pending.length>2) pending.shift();
    },
    ping(ms) {
      if (Number.isFinite(ms) && ms >= 0) ping = {ms, at:now()};
    },
    push(local) {
      const t = now();
      while (pending.length && (t<pending[0].at || t-pending[0].at>HOST_TTL_MS)) pending.shift();
      const next=pending.shift();
      if (ping && (t < ping.at || t - ping.at > PING_TTL_MS)) ping = undefined;
      const row = Object.freeze({...local, ...next?.sample,
        ...(next ? {hostSampleAgeMs:Math.round(t-next.at)} : {}),
        controlRtt:ping?.ms ?? null, elapsedMs:Math.max(0, Math.round(t - start))});
      rows.push(row);
      if (rows.length > MAX_SAMPLES) rows.shift();
      return row;
    },
    snapshot() { return rows.slice(); },
    clear() { rows.length = pending.length = 0; lastHostId=0; ping=undefined; }
  };
}
