'use strict';
// Optional reference signal for the developer's own-window LAN test only.
// Never bundled with the desktop app or used in a login or regular session.
const {spawn}=require('node:child_process');
const {privateIP}=require('../../src/main/discovery.cjs');
const {isIPv4}=require('node:net');

function timing(text,host,start,span) {
  if (!(start instanceof Date) || !Number.isFinite(start.getTime()) ||
      !Number.isFinite(span) || span<0 || span>53000) throw Error('Unsupported timing interval');
  const seen=new Set(),rows=[];
  const zero=(start.getHours()*3600+start.getMinutes()*60+start.getSeconds())*1e3+start.getMilliseconds();
  for (const line of text.split('\n')) {
    const m=/^(\d\d):(\d\d):(\d\d)\.(\d{6}) \d+ bytes from ([\d.]+): icmp_seq=(\d+) ttl=\d+ time=(\d+(?:\.\d+)?) ms$/.exec(line);
    if (!m || m[5]!==host || +m[1]>23 || +m[2]>59 || +m[3]>59) continue;
    const id=+m[6],ms=+m[7];
    if (id>=450 || seen.has(id) || !Number.isFinite(ms) || ms>5000) continue;
    const clock=(+m[1]*3600 + +m[2]*60 + +m[3])*1e3+Number(m[4])/1000;
    const elapsed=(clock-zero+86400000)%86400000;
    if (elapsed>span) continue;
    seen.add(id);
    rows.push([id,elapsed.toFixed(3),m[7]]);
  }
  return rows;
}

function observe(host,start,seconds) {
  if (process.platform!=='darwin' || !isIPv4(host) || !privateIP(host) ||
      !(start instanceof Date) || !Number.isFinite(start.getTime()) || !Number.isInteger(seconds) || seconds<12 || seconds>45)
    throw Error('Unsupported local experiment');
  const child=spawn('/sbin/ping',['--apple-time','-n','-i','0.11','-c',String(10*seconds),
    '-t',String(seconds+1),host],{stdio:['ignore','pipe','ignore'],env:{LANG:'C',PATH:'/usr/bin:/bin'}});
  let raw='',failed=false;
  const stop=()=>{if (child.exitCode===null && !child.killed) child.kill('SIGINT');};
  const closed=new Promise(resolve=>{
    child.on('error',()=>{failed=true;resolve();});
    child.stdout.on('data',chunk=>{
      if (raw.length+chunk.length>65536) {failed=true;stop();}
      else raw+=chunk.toString('ascii');
    });
    child.once('close',resolve);
  });
  return {stop,async finish(){
    stop();
    await closed;
    const span=Date.now()-start.getTime();
    const rows=timing(raw,host,start,span);
    raw='';
    if (failed || rows.length<seconds*5 || span<seconds*1000 || span>seconds*1000+8000)
      throw Error('Insufficient independent replies');
    return ['ordinal,replyElapsedMs,rttMs',...rows.map(r=>r.join(','))].join('\n')+'\n';
  }};
}
module.exports={observe,timing};
