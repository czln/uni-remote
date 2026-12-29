// Counters are converted to rates on the machine that recorded them.
// Age means time since receipt, not a difference between two host clocks.
const MAX_SAMPLES = 1800;
const HOST_TTL_MS = 2500;
const PING_TTL_MS = 9500;
const REPORT_GRACE_MS = 500;
const isNativeTransport = value => value === 'metal' || value === 'd3d11';
// Mirror main/metrics.cjs HOST_STATS_KEYS at the browser boundary. In
// particular, neither a missing nor a late viewer result may be supplied by
// the peer. The renderer cannot import CommonJS from the sandboxed page.
const hostKeys = new Set([
  'captureFps','encodeFps','sendFps','sendMbps','encodeMs','packetQueueMs',
  'powerEfficientEncoder','limitation','captureMs','captureDropped','captureQueueMs','captureCoalesced',
  'tcpPackets','tcpRetransmits','tcpRetransmitBytes','tcpBufferedBytes',
  'mediaAckMs','mediaAckP95Ms','targetKbps','hostIntervalMs','hostSampleId',
  'skipOther','skipCredit','skipLatest','skipEncoder','skipAdmission','skipCodec',
  'packetQueueP95Ms','encodeP95Ms','hostLoopLagMaxMs','relayBlockedMs','tcpPeakBufferedBytes',
  'hostCpuPct','audioHostActive','audioSendPps','audioSendDropped'
]);
const nativePeriod = ms => Number.isFinite(ms) && ms>=750 && ms<=1250;
const numbered = entry => Number.isSafeInteger(entry.sample.hostSampleId) &&
  nativePeriod(entry.sample.hostIntervalMs);

// A short delivery stall can move a complete host interval into the following
// viewer interval. Only amend the last empty row, and only with a consecutive,
// timed pair whose arrival straddles the midpoint between adjacent viewer
// ticks. Neither endpoint sends a wall clock or its boot time.
function fitsGap(rows, older, newer, t, start, local) {
  const prev=rows.at(-1), base=rows.at(-2);
  if (prev?.transport!==local.transport || base?.transport!==local.transport ||
      prev.hostSampleId!=null || prev.hostSampleAgeMs!=null || !nativePeriod(prev.intervalMs) ||
      !nativePeriod(local.intervalMs) || !Number.isSafeInteger(base.hostSampleId) ||
      base.hostSampleAgeMs==null || base.hostSampleAgeMs>REPORT_GRACE_MS ||
      older.sample.hostSampleId!==base.hostSampleId+1 ||
      newer.sample.hostSampleId!==older.sample.hostSampleId+1) return false;
  const last=start+prev.elapsedMs;
  const predicted=start+base.elapsedMs-base.hostSampleAgeMs+older.sample.hostIntervalMs;
  return nativePeriod(last-start-base.elapsedMs) && nativePeriod(t-last) &&
    older.at>last && older.at-last<=REPORT_GRACE_MS && older.at<(last+t)/2 &&
    newer.at>(last+t)/2 && t-newer.at<=REPORT_GRACE_MS &&
    Math.abs(predicted-last)<=REPORT_GRACE_MS &&
    Math.abs(predicted+newer.sample.hostIntervalMs-t)<=REPORT_GRACE_MS;
}

export function createHistory(now = () => performance.now()) {
  const rows = [], pending = [];
  const start = now();
  let ping, correction, lastHostId=0, pingCount=0, pingMax=0;
  return {
    host(sample) {
      // Host and viewer tick independently. A late report can arrive right
      // beside the next one. Carry at most one extra to the next tick and
      // never repeat a count when there is no new report. Older peers have
      // no ordinal, but each incoming event is still consumed only once.
      if (!sample) return;
      // The main process already filters host reports. Keep the local layer
      // state and transport authoritative on both merge and late backfill.
      const host=Object.create(null);
      for (const key of Object.keys(sample)) if (hostKeys.has(key)) host[key]=sample[key];
      if (!Object.keys(host).length) return;
      const id=host.hostSampleId;
      if (id!=null && (!Number.isSafeInteger(id) || id<=lastHostId)) return;
      if (id!=null) lastHostId=id;
      pending.push({sample:host, at:now()});
      if (pending.length>2) pending.shift();
    },
    ping(ms) {
      if (!Number.isFinite(ms) || ms<0 || ms>60000) return;
      ping={ms,at:now()};
      pingMax=Math.max(pingMax,ms);
      pingCount++;
    },
    push(local) {
      const t = now();
      while (pending.length && (t<pending[0].at || t-pending[0].at>HOST_TTL_MS)) pending.shift();
      correction=undefined;
      if (isNativeTransport(local.transport) && pending.length===2 && pending.every(numbered)) {
        // An unassignable older report must not leave all later samples one
        // interval behind. Preserve the hole if the timing is ambiguous.
        const older=pending.shift();
        if (fitsGap(rows,older,pending[0],t,start,local)) {
          const prior=rows.at(-1);
          correction=Object.freeze({...prior,...older.sample,
            hostSampleAgeMs:Math.round(t-older.at),
            hostLateMs:Math.max(1,Math.round(older.at-start-prior.elapsedMs))});
          rows[rows.length-1]=correction;
        }
      }
      const next=pending.shift();
      if (ping && (t < ping.at || t - ping.at > PING_TTL_MS)) ping = undefined;
      const row = {...local, ...next?.sample,
        ...(next ? {hostSampleAgeMs:Math.round(t-next.at)} : {}),
        controlRtt:ping?.ms ?? null, elapsedMs:Math.max(0, Math.round(t - start))};
      // A previous ping can still describe the last control response. Never
      // count it as a reply in this interval, or repeat its peak in a gap.
      if (isNativeTransport(row.transport)) {
        row.controlRttAgeMs=ping ? Math.round(t-ping.at) : null;
        row.controlRttCount=ping ? pingCount : 0;
        row.controlRttMaxMs=ping && pingCount ? pingMax : null;
        if (!pingCount) row.controlRtt=null;
      }
      pingMax=pingCount=0;
      if (!isNativeTransport(row.transport) || typeof row.displaySync!=='boolean') delete row.displaySync;
      rows.push(Object.freeze(row));
      if (rows.length > MAX_SAMPLES) rows.shift();
      return row;
    },
    correction() { return correction; },
    snapshot() { return rows.slice(); },
    clear() { rows.length = pending.length = 0; lastHostId=pingCount=pingMax=0; ping=correction=undefined; }
  };
}
