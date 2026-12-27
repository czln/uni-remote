'use strict';
// Opt-in desktop comparison only. The caller owns a *previously pinned and
// proved* media TLS connection. Exchange the temporary leaf fingerprints
// and the selected trial/port only on that existing authenticated channel.
const tls=require('node:tls');
const net=require('node:net');
const os=require('node:os');
const fs=require('node:fs');
const {createHash,createHmac,createPrivateKey,X509Certificate,timingSafeEqual,constants}=require('node:crypto');
const {generate}=require('selfsigned');
const {privateIP,allowed}=require('./discovery.cjs');
const {VIDEO_ALPN}=require('./media-tls.cjs');
let translate;
try { ({t:translate}=require('../shared/i18n-main.mjs')); } catch {}

const ALPN='uni-remote/flash-1';
const TIMEOUT=8000;
const failure=code=>{
  const err=Error(translate ? translate('main.flashTransport.unavailable',{code}) : '实验视频通道不可用（'+code+'）。');
  err.code='FLASH_TRANSPORT_UNAVAILABLE';
  err.reason=code;
  return err;
};
const portOK=n=>Number.isSafeInteger(n) && n>=1024 && n<=65535;
const hash=der=>createHash('sha256').update(der).digest('hex');
const nonzero=b=>Buffer.isBuffer(b) && b.length===32 && b.some(v=>v!==0);

function sameLAN(local,remote) {
  if (!privateIP(local) || !privateIP(remote)) return false;
  const list=Object.entries(os.networkInterfaces());
  if (list.some(([,rows])=>rows?.some(i=>i.address===remote))) return false;
  return list.some(([name,rows])=>/^en\d+$/.test(name) && rows?.some(i=>{
    if (i.internal || i.family!=='IPv4' || i.address!==local || !net.isIPv4(i.netmask)) return false;
    const hosts=~i.netmask.split('.').reduce((x,n)=>x*256+Number(n),0)>>>0;
    return !(hosts & (hosts+1)) && allowed(remote,[i]) &&
      allowed(local,[{address:remote,netmask:i.netmask}]);
  }));
}
function activeTLS(socket,alpn) {
  return socket instanceof tls.TLSSocket && socket.encrypted===true && socket.readable &&
    socket.writable && !socket.destroyed && !socket.connecting && socket.alpnProtocol===alpn &&
    socket.getProtocol()==='TLSv1.3' && socket.isSessionReused()===false;
}
function validLeaf(cert) {
  return cert instanceof X509Certificate && !cert.ca && cert.subject===cert.issuer &&
    cert.publicKey.asymmetricKeyType==='ec' && cert.publicKey.asymmetricKeyDetails?.namedCurve==='prime256v1' &&
    cert.verify(cert.publicKey) && Date.parse(cert.validFrom)<=Date.now() && Date.now()<=Date.parse(cert.validTo);
}
async function ephemeral() {
  const now=Date.now();
  const pair=await generate([{name:'commonName',value:'Uni Remote Trial'}],{
    keyType:'ec',curve:'P-256',algorithm:'sha256',
    notBeforeDate:new Date(now-300000),notAfterDate:new Date(now+7200000),
    extensions:[{name:'basicConstraints',cA:false},{name:'keyUsage',digitalSignature:true},
      {name:'extKeyUsage',serverAuth:true,clientAuth:true}]
  });
  const cert=new X509Certificate(pair.cert);
  if (!validLeaf(cert) || !cert.checkPrivateKey(createPrivateKey(pair.private))) throw failure(1);
  return {cert:pair.cert,key:Buffer.from(pair.private),der:cert.raw,fingerprint:hash(cert.raw)};
}
function rawKey(key) {
  const jwk=createPrivateKey(key).export({format:'jwk'});
  const result=Buffer.alloc(97);
  result[0]=4;
  if (jwk.crv!=='P-256' || [jwk.x,jwk.y,jwk.d].some((v,i)=>result.write(v,1+i*32,'base64url')!==32)) {
    result.fill(0);
    throw failure(2);
  }
  return result;
}

// A fresh control exporter covers direction, transport choice and ordinal.
// Neither side sends the exporter itself. No video bytes or input can be
// passed to the caller before mutual confirmation on this child channel.
function establishNode(r,identity) {
  const {server,local,remote,port,peer,proof}=r;
  const opts={key:identity.key,cert:identity.cert,ALPNProtocols:[ALPN],
    minVersion:'TLSv1.3',maxVersion:'TLSv1.3',secureOptions:constants.SSL_OP_NO_TICKET,
    // Each endpoint pins the exact self-signed leaf from the approved channel.
    rejectUnauthorized:false};
  let listener,raw,socket,servicePort=port;
  r.dispose=()=>{
    listener?.close();
    socket?.destroy();
    raw?.destroy();
  };
  function authenticate(s) {
    if (r.closed || (socket && s!==socket)) return s.destroy();
    socket=s;
    s.once('error',()=>r.fail(3));
    s.once('close',()=>r.fail(4));
    try {
      const cert=s.getPeerX509Certificate();
      if (!r.live() || !activeTLS(s,ALPN) || !validLeaf(cert) || hash(cert.raw)!==peer ||
          s.localAddress!==local || s.remoteAddress!==remote ||
          (server?s.localPort:s.remotePort)!==servicePort) return r.fail(5);
      const nonce=s.exportKeyingMaterial(32,'EXPORTER-UniRemote-Flash-Node-v1',Buffer.alloc(0));
      if (!nonzero(nonce)) return r.fail(6);
      const sign=sender=>createHmac('sha256',proof).update(sender?'server':'client').update(nonce).digest();
      s.setNoDelay(true);
      if (!server) s.write(sign(false));
      function accept() {
        if (r.closed) return;
        try {
          const bytes=s.read(32);
          if (!bytes) return;
          s.off('readable',accept);
          if (!r.live() || !timingSafeEqual(bytes,sign(!server))) return r.fail(7);
          if (server) {
            listener.close();
            listener=null;
            s.write(sign(true));
          }
          r.ready(s);
        } catch {r.fail(8);}
      }
      s.on('readable',accept);
    } catch {r.fail(9);}
  }
  if (!server) {
    socket=tls.connect({...opts,host:remote,localAddress:local,family:4,port});
    socket.once('error',()=>r.fail(10));
    socket.once('close',()=>r.fail(11));
    socket.once('secureConnect',()=>authenticate(socket));
    return;
  }
  listener=tls.createServer({...opts,requestCert:true,handshakeTimeout:TIMEOUT},authenticate);
  listener.maxConnections=1;
  listener.on('error',()=>r.fail(12));
  listener.on('tlsClientError',()=>r.fail(13));
  listener.prependListener('connection',s=>{
    if (raw || r.closed || s.localAddress!==local || s.localPort!==servicePort ||
        s.remoteAddress!==remote) return s.destroy();
    raw=s;
  });
  listener.listen({host:local,port:0,backlog:1,exclusive:true},()=>{
    if (r.closed) return listener.close();
    const addr=listener.address();
    if (addr?.address!==local || !portOK(addr.port)) return r.fail(14);
    servicePort=addr.port;
    r.listening(servicePort);
  });
}

function nativeBindings(lib) {
  return {
    open:lib.func('void *ur_flash_wire_open(bool,bool,const char *,const char *,uint16_t,'+
      'const uint8_t *,uint32_t,const uint8_t *,uint32_t,const uint8_t *,const uint8_t *,void *)'),
    status:lib.func('int ur_flash_wire_status(void *)'),
    fd:lib.func('int ur_flash_wire_fd(void *)'),
    close:lib.func('void ur_flash_wire_close(void *)')
  };
}
function establishNative(r,identity,api) {
  const {server,local,remote,port}=r;
  let handle,pipe,timer;
  r.dispose=()=>{
    clearInterval(timer);
    pipe?.destroy();
    if (handle) api.close(handle);
  };
  function poll() {
    if (r.closed) return;
    try {
      const state=api.status(handle);
      if (state===0) return;
      if (state!==1) return r.fail(state>=-29 && state<0 ? 100-state : 100);
      clearInterval(timer);
      if (!r.live()) return r.fail(15);
      const fd=api.fd(handle);
      if (!Number.isInteger(fd) || fd<0) return r.fail(16);
      try {pipe=new net.Socket({fd,readable:true,writable:true,allowHalfOpen:false});}
      catch {fs.closeSync(fd);return r.fail(17);}
      pipe.once('error',()=>r.fail(18));
      pipe.once('close',()=>r.fail(19));
      r.ready(pipe);
    } catch {r.fail(20);}
  }
  // Binding a listener may take up to two seconds. Keep it off the UI
  // thread, and own these private copies until the asynchronous import ends.
  const key=rawKey(identity.key),proof=Buffer.from(r.proof);
  const pin=Buffer.from(r.peer,'hex'),out=Buffer.alloc(2);
  try {
    api.open.async(server,r.path==='quic',local,remote,port,identity.der,identity.der.length,
      key,key.length,pin,proof,out,(error,result)=>{
        key.fill(0);
        proof.fill(0);
        if (r.closed) {if (result) api.close(result);return;}
        handle=result;
        const actual=out.readUInt16LE();
        if (error || !handle || !portOK(actual) || (!server && port!==actual)) return r.fail(21);
        if (server) r.listening(actual);
        timer=setInterval(poll,5);
        poll();
      });
  } catch {
    key.fill(0);
    proof.fill(0);
    r.fail(22);
  }
}

async function createTrialTransport({control,server,lib}) {
  const local=control?.localAddress,remote=control?.remoteAddress;
  let identity,api,active,pinned,closed=false;
  const used=new Set();
  function live() {
    try {
      return !closed && activeTLS(control,VIDEO_ALPN) && control.localAddress===local &&
        control.remoteAddress===remote && sameLAN(local,remote);
    } catch {return false;}
  }
  if (typeof server!=='boolean' || !live()) throw failure(23);
  try {identity=await ephemeral();} catch {throw failure(24);}
  if (!live()) {identity.key.fill(0);throw failure(25);}
  const ended=['end','error','close'];
  function close() {
    if (closed) return;
    closed=true;
    for (const event of ended) control.off(event,close);
    active?.fail(26);
    identity.key.fill(0);
  }
  for (const event of ended) control.once(event,close);
  function open({peerFingerprint:peer,path,trial,port}) {
    if (active || !live() || !['node','tls','quic'].includes(path) ||
        !Number.isSafeInteger(trial) || trial<1 || trial>256 || used.has(trial) ||
        (server ? port!==0 : !portOK(port)) || typeof peer!=='string' || !/^[0-9a-f]{64}$/.test(peer) ||
        peer===identity.fingerprint || peer==='0'.repeat(64) || (pinned && pinned!==peer)) throw failure(27);
    const pins=server?[identity.fingerprint,peer]:[peer,identity.fingerprint];
    let proof;
    try {
      proof=control.exportKeyingMaterial(32,'EXPORTER-UniRemote-Flash-v1',
        Buffer.from([path,String(trial),...pins].join('/'),'ascii'));
      if (!nonzero(proof)) throw failure(28);
    } catch {throw failure(28);}
    used.add(trial);
    pinned=peer;
    const listening=Promise.withResolvers(),connection=Promise.withResolvers();
    // The caller can be awaiting the port while an error closes both
    // promises. Also handle disposal before it reaches either await.
    listening.promise.catch(()=>{});
    connection.promise.catch(()=>{});
    const r=active={server,local,remote,port,peer,path,proof,live,closed:false,
      listening:listening.resolve,
      ready(socket) {
        if (r.closed) return socket.destroy();
        clearTimeout(timeout);
        proof.fill(0);
        connection.resolve(socket);
      },
      fail(code) {
        if (r.closed) return;
        r.closed=true;
        clearTimeout(timeout);
        clearInterval(guard);
        active=null;
        proof.fill(0);
        const reason=failure(code);
        listening.reject(reason);
        connection.reject(reason);
        r.dispose?.();
      }
    };
    const timeout=setTimeout(()=>r.fail(29),TIMEOUT);
    const guard=setInterval(()=>{if(!live())close();},1000);
    if (!server) listening.resolve(port);
    try {
      if (path==='node') establishNode(r,identity);
      else establishNative(r,identity,api??=nativeBindings(lib));
    } catch {r.fail(30);}
    return {connected:connection.promise,listening:listening.promise,close:()=>r.fail(31)};
  }
  return {fingerprint:identity.fingerprint,open,close};
}
module.exports={createTrialTransport};
