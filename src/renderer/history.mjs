// Counters are already converted to rates on the machine that recorded them.
// Use only the viewer clock for freshness, never subtract unrelated host clocks.
const MAX_SAMPLES = 1800;
const HOST_TTL_MS = 2500;
const PING_TTL_MS = 9500;

export function createHistory(now = () => performance.now()) {
  const rows = [];
  const start = now();
  let host, ping;
  return {
    host(sample) { host = {sample, at:now()}; },
    ping(ms) {
      if (Number.isFinite(ms) && ms >= 0) ping = {ms, at:now()};
    },
    push(local) {
      const t = now();
      if (host && t - host.at > HOST_TTL_MS) host = undefined;
      if (ping && t - ping.at > PING_TTL_MS) ping = undefined;
      const row = Object.freeze({...local, ...host?.sample, controlRtt:ping?.ms ?? null,
        elapsedMs:Math.max(0, Math.round(t - start))});
      rows.push(row);
      if (rows.length > MAX_SAMPLES) rows.shift();
      return row;
    },
    snapshot() { return rows.slice(); },
    clear() { rows.length = 0; host = ping = undefined; }
  };
}
