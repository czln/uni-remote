// Describe concurrent observations only. A gap between stages does not
// identify a cause or a packet loss percentage. No samples leave the viewer.
import { perfText } from '../shared/i18n-perf.mjs';

const valid=n=>Number.isFinite(n) && n>=0;
const capped=fps=>[30,60,120].some(limit=>Math.abs(limit-fps)<=limit*.08);
const rates=['captureFps','encodeFps','sendFps','receiveFps','fps','presentFps'];
function tail(history) {
  const recent=[];
  let span=0,next,counter;
  for (let i=history.length-1;i>=0 && recent.length<5;i--) {
    const s=history[i];
    if (!s || typeof s!=='object' || Array.isArray(s) || s.transport!==history.at(-1).transport) break;
    const dt=s.intervalMs??1000;
    if (!valid(dt) || dt<250 || dt>2500 || (span+=dt)>5500) break;
    if (valid(s.elapsedMs)) {
      if (valid(next) && (next-s.elapsedMs<200 || next-s.elapsedMs>2500)) break;
      next=s.elapsedMs;
    }
    if (valid(s.tcpRetransmits)) {
      if (valid(counter) && s.tcpRetransmits>counter) break;
      counter=s.tcpRetransmits;
    }
    recent.unshift(s);
  }
  return recent;
}

function retries(samples) {
  const base=samples.find(s=>valid(s.mediaAckP95Ms))?.mediaAckP95Ms;
  function slow({mediaAckP95Ms:ms,controlRtt:rtt}) {
    if (!valid(ms)) return false;
    return valid(rtt) ? (ms>=60 && ms>=1.8*rtt+20) || (ms>=150 && ms>=base+40)
                       : ms>=100 || (ms>=80 && ms>=base+30);
  }
  let previous,increases=0;
  for (const {tcpRetransmits:n} of samples) if (Number.isSafeInteger(n) && n>=0) {
    if (n>previous) increases++;
    previous=n;
  }
  return increases>=2 && slow(samples.at(-1)) && samples.filter(slow).length>=2;
}

// Sender ACK and receiver transit tails can rise together while the host
// discards captures at its in-flight limit. Report those two observations
// before the stage loss. Neither identifies a cause or requires extra probes.
function slowPath(samples) {
  let previous=0,seen=0,latest=false;
  for (const s of samples) {
    latest=false;
    const id=s.hostSampleId;
    if (!Number.isSafeInteger(id) || id<=0) continue;
    if (id<=previous) return false;
    previous=id;
    if (s._framesUnchanged || !valid(s.hostSampleAgeMs) || s.hostSampleAgeMs>500 ||
        !valid(s.clockBoundMs) || s.clockBoundMs>10 ||
        !valid(s.receiveFps) || s.receiveFps<15 || !valid(s.presentFps) || s.presentFps<15 ||
        !valid(s.transitP95Ms) || s.transitP95Ms<40 || !valid(s.mediaAckP95Ms) || s.mediaAckP95Ms<40) continue;
    latest=true;
    ++seen;
  }
  return latest && seen>=3;
}

export function pressureHint(history) {
  const samples=Array.isArray(history)?tail(history):[];
  if (samples.length<3) return '';
  const last=samples.at(-1),active=rates.map(k=>last[k]).filter(valid);
  if (active.length && Math.max(...active)<=4) return '';
  const t = key => perfText(last.transport, key);
  const sustained=fn=>fn(last) && samples.filter(fn).length>=3;
  const short=(a,b,limited=true)=>s=>valid(s[a]) && valid(s[b]) && (!limited || !capped(s[b])) &&
    s[a]>=10 && s[a]-s[b]>=6 && s[b]<s[a]*.7;
  const skips=(key,rate)=>s=>valid(s[key]) && (s[key]>=2 ||
    (s[key]>0 && valid(s[rate]) && s[rate]>0 && s[key]>=s[rate]*.05));
  if (sustained(s=>valid(s.fps) && s.fps>=5 && valid(s.presentFps) && s.presentFps<=.5))
    return t('perf.pressure.decodedNotPresented');
  // Count replaced images, never wakeups or stale cumulative TCP totals.
  // The final gate identifies where each frame was held, not why the
  // downstream connection slowed down.
  const dominant=key=>s=>valid(s.hostSampleAgeMs) && s.hostSampleAgeMs<=500 &&
    valid(s.captureDropped) && s.captureDropped>=2 && Number.isSafeInteger(s[key]) &&
    s[key]<=s.captureDropped && s[key]*2>s.captureDropped;
  if (sustained(dominant('skipCredit'))) return t('perf.pressure.skipCredit');
  if (sustained(dominant('skipLatest'))) return t('perf.pressure.skipLatest');
  if (sustained(dominant('skipEncoder'))) return t('perf.pressure.skipEncoder');
  if (sustained(dominant('skipAdmission'))) return t('perf.pressure.skipAdmission');
  if (retries(samples)) return t('perf.pressure.retriesAck');
  if (slowPath(samples)) return t('perf.pressure.slowPath');
  if (sustained(skips('captureDropped','captureFps'))) return t('perf.pressure.captureDrops');
  if (sustained(short('fps','presentFps'))) return t('perf.pressure.presentBelowDecode');
  if (sustained(short('sendFps','receiveFps',false))) return t('perf.pressure.recvBelowSend');
  if (sustained(short('receiveFps','fps'))) return t('perf.pressure.decodeBelowRecv');
  if (sustained(short('encodeFps','sendFps'))) return t('perf.pressure.sendBelowEncode');
  if (sustained(skips('dropped','fps'))) return t('perf.pressure.recvDrops');
  if (sustained(s=>valid(s.controlRtt) && valid(s.mediaAckP95Ms) &&
      s.mediaAckP95Ms>=Math.max(100,s.controlRtt*2+40))) return t('perf.pressure.ackAboveRtt');
  if (sustained(s=>valid(s.controlRtt) && valid(s.transitP95Ms) &&
      s.transitP95Ms>=Math.max(80,s.controlRtt*1.5+30))) return t('perf.pressure.transitAboveRtt');
  if (sustained(s=>valid(s.presentFps) && s.presentFps>=15 && valid(s.presentIntervalP95Ms) &&
      s.presentIntervalP95Ms>=Math.max(50,2500/s.presentFps))) return t('perf.pressure.presentIntervalHigh');
  return '';
}
