'use strict';
// Independent two-Mac transport probe. No login, input, screen, profile or
// discovery. SSH pins fresh public identities, not the data path. Each media
// path gets a distinct exporter under the same short-lived control connection.
// node scripts/mac-perf/flash/lan-probe.cjs --local <IPv4> --peer <user>@<IPv4> \
//   --remote-root /private/tmp/uni-flash.XXXXXXXX --lib work/native/Wire.dylib \
//   [--quick | --rounds 2 --seconds 4] [--paths node,tls,quic]
// Output is JSON lines. ACK measurement includes both directions and frame
// integrity checking. It is not screen latency, network RTT, or presented FPS.
const crypto=require('node:crypto');
const fs=require('node:fs');
const net=require('node:net');
const os=require('node:os');
const path=require('node:path');
const tls=require('node:tls');
const {spawn}=require('node:child_process');
const {performance}=require('node:perf_hooks');
const {allowed,privateIP}=require('../../../src/main/discovery.cjs');
const {VIDEO_ALPN}=require('../../../src/main/media-tls.cjs');
const {createTrialTransport}=require('../../../src/main/flash-transport.cjs');

const BASE=path.resolve(__dirname,'../../..');
const SCRIPT='scripts/mac-perf/flash/lan-probe.cjs';
const PHASE_TIMEOUT=15000;
const names=['node','tls','quic'];
const sourceFiles=[SCRIPT,'src/main/flash-transport.cjs','src/main/discovery.cjs','src/main/media-tls.cjs'];
const cliKeys=['local','peer','remote-root','lib','remote-node','rounds','seconds','paths'];
const pinOK=p=>typeof p==='string' && /^[0-9a-f]{64}$/.test(p);
const portOK=p=>Number.isInteger(p) && p>=1024 && p<=65535;
const digest=data=>crypto.createHash('sha256').update(data).digest('hex');
const r3=x=>Math.round(x*1000)/1000;
const pct=(cpu,time)=>time>0?r3((cpu.user+cpu.system)/(time*10)):null;
const record=(obj,...keys)=>obj && typeof obj==='object' && !Array.isArray(obj) &&
  Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k));
class ProbeError extends Error {}
function check(ok,code='protocol') {
  if (!ok) throw new ProbeError(code);
}
function failCode(e) {
  if (e instanceof ProbeError) return e.message;
  const m=String(e?.message).match(/^实验视频通道不可用（([0-9]{1,3})）。$/);
  return m?'wire-'+m[1]:'internal';
}
function lan(local,peer,interfaces) {
  if (!privateIP(local) || !privateIP(peer) || local===peer) return false;
  const list=Object.entries(interfaces);
  if (list.some(([,rows])=>rows?.some(r=>r.address===peer))) return false;
  return list.some(([name,rows])=>/^en\d+$/.test(name) && rows?.some(r=>{
    if (r.family!=='IPv4' || r.internal || r.address!==local || !net.isIPv4(r.netmask)) return false;
    const hosts=~r.netmask.split('.').reduce((a,b)=>a*256+Number(b),0)>>>0;
    return hosts!==0 && !(hosts & (hosts+1)) && allowed(peer,[r]) &&
      allowed(local,[{address:peer,netmask:r.netmask}]);
  }));
}
function parse(argv) {
  const args=Object.create(null);
  for (let i=0;i<argv.length;i++) {
    const raw=argv[i];
    const k=raw.slice(2);
    check(raw.startsWith('--') && !Object.hasOwn(args,k),'args');
    if (['worker','quick'].includes(k)) args[k]=true;
    else {
      check(cliKeys.includes(k) && !!argv[i+1] && !argv[i+1].startsWith('--'),'args');
      args[k]=argv[++i];
    }
  }
  const worker=!!args.worker, quick=!!args.quick;
  const local=args.local;
  const peer=worker?args.peer:/^[a-zA-Z_][a-zA-Z0-9_-]{0,62}@([0-9.]+)$/.exec(args.peer)?.[1];
  check(net.isIPv4(local) && net.isIPv4(peer) && privateIP(local) && privateIP(peer) && local!==peer,'addresses');
  const root=args['remote-root'], lib=args.lib || 'work/native/UniVideo.dylib';
  const remoteNode=args['remote-node'] || '/opt/homebrew/bin/node';
  const safe=s=>typeof s==='string' && s.length<=512 && /^[a-zA-Z0-9_. /-]+$/.test(s) &&
    !s.split('/').some(n=>n==='..' || n==='.');
  check(worker?(!root && !args['remote-node']):safe(root) && root.startsWith('/') && root.length>1,'root');
  check(safe(lib) && !lib.startsWith('/') && lib.endsWith('.dylib') &&
    ['/opt/homebrew/bin/node','/usr/local/bin/node'].includes(remoteNode),'paths');
  check(!quick || (!args.rounds && !args.seconds),'quick');
  check(/^[123]$/.test(args.rounds??'1') && /^(?:[2-9]|10)$/.test(args.seconds??'4'),'duration');
  const paths=(args.paths??names.join(',')).split(',');
  check(paths.length<=3 && new Set(paths).size===paths.length && paths.every(p=>names.includes(p)),'transports');
  return {local,peer,login:worker?null:args.peer,worker,root,lib,remoteNode,quick,paths,
    rounds:Number(args.rounds??1),seconds:Number(args.seconds??4)};
}
function plan(opts) {
  const jobs=[];
  for (let i=0;i<opts.rounds;i++) {
    for (const fps of (opts.quick?[60]:(i%2?[120,60]:[60,120]))) {
      // Reversing and rotating avoid always measuring QUIC on a warm path.
      let order=opts.paths.slice(i%opts.paths.length).concat(opts.paths.slice(0,i%opts.paths.length));
      if (fps===120) order.reverse();
      for (const transport of order) jobs.push({trial:jobs.length+1,round:i+1,path:transport,fps,
        targetMbps:fps===60?60:100,frameBytes:fps===60?125000:104167,credit:fps===60?3:5,
        warmupFrames:opts.quick?0:fps,targetFrames:opts.quick?4:opts.seconds*fps});
    }
  }
  return jobs;
}
function version(opts,jobs) {
  const hash=crypto.createHash('sha256');
  for (const item of [...sourceFiles,opts.lib]) {
    const file=path.join(BASE,item);
    const info=fs.statSync(file);
    check(info.isFile() && info.size>0 && info.size<64*1024*1024,'files');
    hash.update(item).update('\0').update(digest(fs.readFileSync(file)));
  }
  return hash.update(JSON.stringify(jobs)).digest('hex');
}
const sshOptions=['BatchMode=yes','StrictHostKeyChecking=yes','UpdateHostKeys=no','ConnectTimeout=6',
  'ForwardAgent=no','ForwardX11=no','ClearAllForwardings=yes','RequestTTY=no',
  'NumberOfPasswordPrompts=0','PasswordAuthentication=no','KbdInteractiveAuthentication=no',
  'ControlMaster=no','ControlPath=none','PermitLocalCommand=no','RemoteCommand=none',
  'ProxyCommand=none','ProxyJump=none','ServerAliveInterval=5','ServerAliveCountMax=3'];
function launch(opts) {
  const args=[opts.remoteNode,SCRIPT,'--worker','--local',opts.peer,'--peer',opts.local,'--lib',opts.lib,
    '--paths',opts.paths.join(','),...(opts.quick?['--quick']:['--rounds',opts.rounds,'--seconds',opts.seconds])];
  const quote=x=>"'"+String(x).replaceAll("'","'\\''")+"'";
  const command='cd '+quote(opts.root)+' && exec '+args.map(quote).join(' ');
  return spawn('/usr/bin/ssh',[...sshOptions.flatMap(option=>['-o',option]),'-b',opts.local,
    '--',opts.login,command],{stdio:['pipe','pipe','ignore'],shell:false});
}
async function identity() {
  const now=Date.now();
  const out=await require('selfsigned').generate([{name:'commonName',value:'Uni LAN benchmark'}],{
    keyType:'ec',curve:'P-256',algorithm:'sha256',notBeforeDate:new Date(now-300000),
    notAfterDate:new Date(now+1800000),extensions:[{name:'basicConstraints',cA:false},
      {name:'keyUsage',digitalSignature:true},{name:'extKeyUsage',clientAuth:true,serverAuth:true}]});
  const leaf=new crypto.X509Certificate(out.cert);
  check(leaf.checkPrivateKey(crypto.createPrivateKey(out.private)),'certificate');
  return {cert:out.cert,key:Buffer.from(out.private),fingerprint:digest(leaf.raw)};
}

// A reader is reserved exclusively for control metadata. Never use readline
// with unbounded lines or a queue of arbitrary size on a network socket.
function lines(input,output) {
  let buffer=Buffer.alloc(0),pending,failure;
  const queue=[];
  function reject(error) {
    if (failure) return;
    failure=error;
    pending?.reject(error);
    pending=null;
  }
  function onData(chunk) {
    if (failure) return;
    try {
      check(Buffer.isBuffer(chunk) && chunk.length+buffer.length<=8192);
      buffer=Buffer.concat([buffer,chunk]);
      let end;
      while ((end=buffer.indexOf(10))>=0) {
        check(end>0 && end<=3072 && queue.length<3);
        const row=JSON.parse(buffer.toString('utf8',0,end));
        buffer=buffer.subarray(end+1);
        if (pending) {pending.resolve(row);pending=null;}
        else queue.push(row);
      }
      check(buffer.length<=3072);
    } catch {reject(new ProbeError('framing'));input.destroy();}
  }
  const closed=()=>reject(new ProbeError('control-closed'));
  input.on('data',onData);
  input.once('end',closed);input.once('error',closed);input.once('close',closed);
  output.on('error',closed);
  return {
    send(row) {
      if (failure) throw failure;
      const s=JSON.stringify(row)+'\n';
      check(s.length<=3073 && output.writable && output.write(s),'control-write');
    },
    read() {
      if (queue.length) return Promise.resolve(queue.shift());
      if (failure) return Promise.reject(failure);
      check(!pending);
      pending=Promise.withResolvers();
      return pending.promise;
    }
  };
}
function within(job,ms=PHASE_TIMEOUT) {
  let timer;
  const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new ProbeError('timeout')),ms);});
  return Promise.race([job,deadline]).finally(()=>clearTimeout(timer));
}
function tlsOptions(mine) {
  return {cert:mine.cert,key:mine.key,ALPNProtocols:[VIDEO_ALPN],secureOptions:crypto.constants.SSL_OP_NO_TICKET,
    minVersion:'TLSv1.3',maxVersion:'TLSv1.3',rejectUnauthorized:false};
}
function pin(socket,opts,mine,peerFP) {
  const cert=socket.getPeerX509Certificate();
  check(socket.localAddress===opts.local && socket.remoteAddress===opts.peer &&
    socket.alpnProtocol===VIDEO_ALPN && socket.getProtocol()==='TLSv1.3' && !socket.isSessionReused() &&
    pinOK(peerFP) && mine.fingerprint!==peerFP && cert && !cert.ca && cert.subject===cert.issuer &&
    cert.publicKey.asymmetricKeyType==='ec' && cert.publicKey.asymmetricKeyDetails?.namedCurve==='prime256v1' &&
    cert.verify(cert.publicKey) && Date.parse(cert.validFrom)<=Date.now() && Date.now()<=Date.parse(cert.validTo) &&
    digest(cert.raw)===peerFP && lan(opts.local,opts.peer,os.networkInterfaces()),'control-identity');
  socket.setNoDelay(true);
}
async function connect(opts,mine,boot,build,resources) {
  const slot=Promise.withResolvers();
  slot.promise.catch(()=>{});
  const abort=()=>slot.reject(new ProbeError('control-handshake'));
  if (opts.worker) {
    const req=await within(boot.read());
    check(record(req,'build','fingerprint') && req.build===build && pinOK(req.fingerprint),'build');
    const listener=resources.listener=tls.createServer({
      ...tlsOptions(mine),requestCert:true,handshakeTimeout:7500
    },s=>{
      try {pin(s,opts,mine,req.fingerprint);listener.close();slot.resolve(s);}
      catch (e) {s.destroy();slot.reject(e);}
    });
    listener.maxConnections=1;
    listener.on('error',abort);listener.on('tlsClientError',abort);
    listener.prependListener('connection',raw=>{
      if (raw.remoteAddress!==opts.peer || raw.localAddress!==opts.local || resources.raw) return raw.destroy();
      resources.raw=raw;
      raw.once('error',abort);
    });
    listener.listen({host:opts.local,port:0,exclusive:true,backlog:1},()=>{
      const addr=listener.address();
      if (!addr || addr.address!==opts.local || !portOK(addr.port)) return abort();
      try {boot.send({build,fingerprint:mine.fingerprint,port:addr.port});} catch {abort();}
    });
  } else {
    boot.send({build,fingerprint:mine.fingerprint});
    const info=await within(boot.read());
    check(record(info,'build','fingerprint','port') && info.build===build &&
      pinOK(info.fingerprint) && portOK(info.port),'build');
    const s=resources.raw=tls.connect({...tlsOptions(mine),host:opts.peer,
      localAddress:opts.local,family:4,port:info.port});
    s.once('secureConnect',()=>{
      try {pin(s,opts,mine,info.fingerprint);slot.resolve(s);}
      catch (e) {s.destroy();slot.reject(e);}
    });
    s.once('error',abort);
  }
  const socket=await within(slot.promise);
  socket.on('error',()=>{});
  return socket;
}

function quantile(sorted,p) {
  return sorted.length?r3(sorted[Math.ceil(sorted.length*p)-1]):null;
}
function bytesFor(job) {
  const body=Buffer.alloc(job.frameBytes-8);
  for (let i=0;i<body.length;i++) body[i]=(i*73+(i>>>3)+job.trial)&255;
  return body;
}
const DATA=0x554c4401,ACK=0x554c4101;
function stamp(buf,magic,id,index) {
  buf.writeUInt32BE(magic,0);buf.writeUInt16BE(id,4);buf.writeUInt16BE(index,6);
  return buf;
}
function validPacket(buf,magic,id,index) {
  return buf.length>=8 && buf.readUInt32BE(0)===magic &&
    buf.readUInt16BE(4)===id && buf.readUInt16BE(6)===index;
}

// One reliable stream carries exactly one warmup and one timed train. Flow
// control limits both queued writes and unacknowledged frames. When the sender
// misses an entire slot, record it and move the deadline, never send a burst
// to make the throughput look artificially high.
function transfer(socket,sender,job,warmup) {
  const n=warmup?job.warmupFrames:job.targetFrames;
  const offset=warmup?0:job.warmupFrames;
  const size=job.frameBytes, interval=1000/job.fps;
  const body=bytesFor(job);
  const frames=sender?Array.from({length:job.credit},()=>{
    const packet=Buffer.alloc(size);body.copy(packet,8);return packet;
  }):null;
  const times=new Float64Array(n);
  const samples=[];
  const start=performance.now(),cpu=process.cpuUsage();
  let sent=0,received=0,peak=0,pressure=0,throttled=0,skippedSlots=0;
  let next=start,first=null,last=null,timer,done=false,blockedAt=null,blockedMs=0;
  const reading=sender?8:size;
  const promise=new Promise(resolve=>{
    const timeout=setTimeout(()=>finish('timeout'),5000+Math.ceil(n*interval*2));
    function finish(code) {
      if (done) return;
      done=true;
      const end=performance.now(),duration=end-start,used=process.cpuUsage(cpu);
      clearTimeout(timer);clearTimeout(timeout);
      socket.off('readable',drainInput);
      socket.off('drain',drainOutput);
      for (const event of ['error','end','close']) socket.off(event,eof);
      if (blockedAt!==null) blockedMs+=end-blockedAt;
      if (code!=='ok') socket.destroy();
      samples.sort((a,b)=>a-b);
      const span=received>1 && last>first ? last-first:null;
      resolve({code,elapsedMs:r3(duration),cpuPct:pct(used,duration),frames:received,
        sentFrames:sent,videoBytes:received*size,writePressure:pressure,pressureMs:r3(blockedMs),
        peakUnacked:peak,creditWaits:throttled,missedSlots:skippedSlots,
        deliveredMbps:span?r3((received-1)*size*8/span/1000):null,
        deliveredFps:span?r3((received-1)*1000/span):null,
        ackN:samples.length,ackP50Ms:quantile(samples,.5),ackP95Ms:quantile(samples,.95),
        ackP99Ms:quantile(samples,.99),ackMaxMs:quantile(samples,1)});
    }
    function eof() {finish('closed');}
    function write(packet) {
      if (!socket.write(packet)) {pressure++;blockedAt=performance.now();}
    }
    function pump() {
      if (done || !sender || timer || blockedAt!==null || sent>=n) return;
      if (sent-received>=job.credit) {throttled++;return;}
      const now=performance.now(),delay=next-now;
      if (delay>0) {
        timer=setTimeout(()=>{timer=undefined;pump();},Math.ceil(delay));
        return;
      }
      const missed=Math.floor(Math.max(0,-delay)/interval);
      skippedSlots+=missed;
      next+=(missed+1)*interval;
      const packet=frames[sent%job.credit];
      stamp(packet,DATA,job.trial,offset+sent+1);
      times[sent++]=performance.now();
      peak=Math.max(peak,sent-received);
      try {write(packet);} catch {return eof();}
      pump();
    }
    function drainOutput() {
      if (blockedAt!==null) blockedMs+=performance.now()-blockedAt;
      blockedAt=null;
      if (sender) pump();else drainInput();
    }
    function drainInput() {
      try {
        while (!done && (sender || blockedAt===null)) {
          const packet=socket.read(reading);
          if (packet===null) break;
          const index=offset+received+1;
          if (packet.length!==reading || !validPacket(packet,sender?ACK:DATA,job.trial,index) ||
              (sender?received>=sent:!packet.subarray(8).equals(body))) return finish('invalid-frame');
          const now=performance.now();
          if (sender) samples.push(now-times[received]);
          else {write(stamp(Buffer.alloc(8),ACK,job.trial,index));sent++;}
          if (!received) first=now;
          last=now;
          if (++received===n) return finish('ok');
        }
        if (sender) pump();
      } catch {eof();}
    }
    socket.on('readable',drainInput);
    socket.on('drain',drainOutput);
    for (const event of ['error','end','close']) socket.on(event,eof);
    if (socket.destroyed || !socket.writable) return eof();
    // Force the initial read even when data arrived before callbacks were
    // installed. Large samples can exceed a Duplex's default high-water mark.
    drainInput();
  });
  return promise;
}

const fields=['elapsedMs','cpuPct','frames','sentFrames','videoBytes','writePressure',
  'pressureMs','peakUnacked','creditWaits','missedSlots','deliveredMbps','deliveredFps',
  'ackN','ackP50Ms','ackP95Ms','ackP99Ms','ackMaxMs'];
function validMetrics(data,job,warmup,sender) {
  const count=warmup?job.warmupFrames:job.targetFrames;
  return record(data,'code',...fields) && ['ok','closed','timeout','invalid-frame'].includes(data.code) &&
    fields.every(k=>data[k]===null || (Number.isFinite(data[k]) && data[k]>=0 && data[k]<1e10)) &&
    Number.isSafeInteger(data.frames) && data.frames>=0 && data.frames<=count &&
    data.videoBytes===data.frames*job.frameBytes && data.ackN===(sender?data.frames:0) &&
    (data.code!=='ok' || (data.frames===count && data.sentFrames===count));
}
async function exchange(io,job,stage,data,limit=PHASE_TIMEOUT) {
  io.send({trial:job.trial,stage,data});
  const received=await within(io.read(),limit);
  check(record(received,'trial','stage','data') && received.trial===job.trial && received.stage===stage);
  return received.data;
}
async function round(wire,io,peerFingerprint,server,job) {
  const base=performance.now();
  let stream,socket,port=0,error;
  try {
    if (!server) {
      const msg=await within(io.read());
      check(record(msg,'trial','port') && msg.trial===job.trial && (msg.port===0 || portOK(msg.port)));
      port=msg.port;
    }
    if (server || port) {
      try {
        stream=wire.open({peerFingerprint,path:job.path,trial:job.trial,port});
        if (server) port=await within(stream.listening);
      } catch (e) {error=failCode(e);}
    } else error='no-listener';
    if (server) io.send({trial:job.trial,port:error?0:port});
    if (!error) {
      try {socket=await within(stream.connected);}
      catch (e) {error=failCode(e);}
    }
    const status={code:error||'ok',connectMs:error?null:r3(performance.now()-base)};
    const other=await exchange(io,job,'ready',status);
    check(record(other,'connectMs','code') && typeof other.code==='string' &&
      /^(ok|internal|timeout|no-listener|wire-[0-9]{1,3})$/.test(other.code) &&
      (other.code==='ok'?Number.isFinite(other.connectMs) && other.connectMs>=0 && other.connectMs<60000:
        other.connectMs===null));
    const out={type:'trial',...job,host:server?status:other,viewer:server?other:status,
      phase:'open',ok:false,sender:null,receiver:null};
    if (status.code!=='ok' || other.code!=='ok') return out;
    for (const warmup of job.warmupFrames?[true,false]:[false]) {
      const label=warmup?'warmup':'steady';
      const mine=await transfer(socket,server,job,warmup);
      const peer=await exchange(io,job,label,mine,32000);
      check(validMetrics(peer,job,warmup,!server));
      out.phase=label;
      out.sender=server?mine:peer;
      out.receiver=server?peer:mine;
      if (mine.code!=='ok' || peer.code!=='ok') return out;
    }
    out.ok=true;
    return out;
  } finally {
    stream?.close();
  }
}

async function run(opts) {
  const jobs=plan(opts);
  check(lan(opts.local,opts.peer,os.networkInterfaces()),'lan');
  if (opts.worker) {
    const env=process.env.SSH_CONNECTION?.split(' ');
    check(env?.length===4 && env[0]===opts.peer && env[2]===opts.local,'ssh-endpoints');
  }
  const build=version(opts,jobs),mine=await within(identity());
  const resources={};
  let status=0;
  try {
    const child=resources.child=opts.worker?null:launch(opts);
    const finished=Promise.withResolvers();
    if (child) {
      child.on('error',()=>finished.resolve(-1));
      child.once('close',code=>finished.resolve(code));
    }
    const boot=lines(child?child.stdout:process.stdin,child?child.stdin:process.stdout);
    const control=resources.control=await connect(opts,mine,boot,build,resources);
    mine.key.fill(0);
    const io=lines(control,control);
    const lib=require('koffi').load(path.join(BASE,opts.lib));
    const wire=resources.wire=await within(createTrialTransport({control,lib,server:opts.worker}));
    const peer=await exchange(io,{trial:0},'fingerprint',wire.fingerprint);
    check(pinOK(peer) && peer!==wire.fingerprint,'temporary-pin');
    for (const job of jobs) {
      const result=await round(wire,io,peer,opts.worker,job);
      if (!result.ok) status=2;
      if (!opts.worker) process.stdout.write(JSON.stringify(result)+'\n');
    }
    // Complete the final barrier before closing the parent TLS socket.
    if (opts.worker) {
      const end=await within(io.read());
      check(record(end,'done') && end.done===jobs.length);
    } else {
      io.send({done:jobs.length});
      const code=await within(finished.promise);
      check(code===status,'remote-exit');
      process.stdout.write(JSON.stringify({type:'finished',quick:opts.quick,
        trials:jobs.length,allPassed:status===0})+'\n');
    }
    return status;
  } finally {
    mine.key.fill(0);
    resources.wire?.close();
    resources.control?.destroy();
    resources.raw?.destroy();
    resources.listener?.close();
    if (resources.child) {
      resources.child.stdin.end();
      if (resources.child.exitCode===null) resources.child.kill('SIGTERM');
    }
    if (opts.worker) process.stdin.pause();
  }
}

if (require.main===module) {
  const guard=setTimeout(()=>process.exit(124),420000);
  (async()=>{
    const opts=parse(process.argv.slice(2));
    process.exitCode=await run(opts);
  })().catch(error=>{
    process.stderr.write(JSON.stringify({type:'aborted',code:failCode(error)})+'\n');
    process.exitCode=1;
  }).finally(()=>clearTimeout(guard));
}
module.exports={parse,plan,validPacket,bytesFor,transfer,validMetrics,lan};
