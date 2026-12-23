'use strict';
// The only inputs are ephemeral in-memory test identities and a build-local
// fixture binary. Never pass a key, certificate or proof on the command line.
const {spawn,spawnSync}=require('node:child_process');
const {once,EventEmitter}=require('node:events');
const {createHash,X509Certificate}=require('node:crypto');
const {createInterface}=require('node:readline');
const assert=require('node:assert/strict');
const tls=require('node:tls');
const selfsigned=require('selfsigned');
const {mediaTransport,VIDEO_ALPN}=require('../../src/main/media-tls.cjs');
const executable=process.argv[2];
const deadline=setTimeout(()=>{console.error('TLS fixtures timed out');process.exit(1);},30000);
deadline.unref();
assert(/^work\/first-tls\/build\.[A-Za-z0-9]+\/check-tls$/.test(executable));
const id=cert=>createHash('sha256').update(cert.raw).digest('hex');
const protocol='uni-remote/1';
async function generate(start=-1,end=1) {
  const value=await selfsigned.generate([{name:'commonName',value:'Uni Remote'}],{
    keyType:'ec',curve:'P-256',algorithm:'sha256',
    notBeforeDate:new Date(Date.now()+start*86400000),notAfterDate:new Date(Date.now()+end*86400000),
    extensions:[{name:'basicConstraints',cA:false},{name:'keyUsage',digitalSignature:true}]
  });
  return {credentials:{key:value.private,cert:value.cert},pin:id(new X509Certificate(value.cert))};
}

async function run() {
  const [host,viewer,other,past,future]=await Promise.all([
    generate(),generate(),generate(),generate(-2,-1),generate(1,2)]);
  const input={identity:JSON.stringify(host.credentials),pin:host.pin,peer:viewer.pin};
  let checked=0;
  function check(fields,expected=5) {
    const result=spawnSync(executable,[],{input:JSON.stringify({...input,...fields}),timeout:5000});
    assert.equal(result.status,expected);
    assert.equal(result.stdout.length,0);
    checked++;
  }
  check({},0);
  for (const invalid of ['',null,'a'.repeat(63),'A'.repeat(64),'g'.repeat(64)]) {
    check({peer:invalid});
    check({pin:invalid});
  }
  check({pin:other.pin});
  check({peer:host.pin});
  check({identity:' '.repeat(25000)+input.identity});
  check({identity:JSON.stringify({...host.credentials,key:'x'.repeat(1025)})});
  check({identity:JSON.stringify({...host.credentials,key:'invalid PEM'})});
  for (const issued of [past,future]) check({pin:issued.pin,identity:JSON.stringify(issued.credentials)});
  for (const identity of ['{','[]','null',JSON.stringify({cert:host.credentials.cert,key:other.credentials.key}),
    JSON.stringify({cert:host.credentials.cert,key:null}),JSON.stringify({cert:null,key:host.credentials.key}),
    JSON.stringify({...host.credentials,extras:1}),JSON.stringify({cert:'-----BEGIN CERTIFICATE-----END CERTIFICATE-----',key:'abc'})])
    check({identity});
  console.log('PASS local identity, key matching, date bounds and malformed inputs',checked);
  async function peer(name,{approved=viewer,client=approved,alpn=protocol,version='TLSv1.3',media='valid'}={}) {
    const child=spawn(executable,[],{stdio:['pipe','pipe','inherit']});
    const done=once(child,'exit');
    child.stdin.on('error',()=>{});
    const lines=createInterface({input:child.stdout});
    const portLine=once(lines,'line');
    child.stdin.end(JSON.stringify({...input,peer:approved.pin,listen:true}));
    const sockets=[];
    const session=new EventEmitter();
    try {
      const result=await Promise.race([portLine,done.then(()=>[])]);
      if (!result.length) throw Error('No loopback TLS listener');
      const port=Number(result[0]);
      assert(Number.isInteger(port) && port>0 && port<65536);
      const options={host:'127.0.0.1',port,minVersion:version,maxVersion:version,
        rejectUnauthorized:false,...client?.credentials,ALPNProtocols:alpn?[alpn]:[]};
      const control=tls.connect(options);
      sockets.push(control);
      let gotControl=false,gotVideo=false,err;
      const bad=message=>{err=message;control.destroy();};
      const verify=(socket,proto)=>socket.getProtocol()==='TLSv1.3' &&
        socket.alpnProtocol===proto && !socket.isSessionReused() && id(socket.getPeerX509Certificate())===host.pin;
      control.on('error',()=>{});
      control.once('data',bytes=>{
        if (!verify(control,protocol) || bytes.toString()!=='C') return bad('Control negotiation');
        gotControl=true;
        if (name!=='valid' && media==='valid') return bad('Unexpected control admission');
        if (media==='valid') {
          session.ready=true; session.nativeVideo=true;
          session.peerId=host.pin;
          session.close=()=>bad('Media rejected');
          const transport=mediaTransport(options,id);
          transport.attach(session,control,false);
          const opened=session.openVideo(socket=>{
            gotVideo=verify(socket,VIDEO_ALPN);
            session.ready=false;
            sockets.push(socket);
          });
          if (!opened) bad('Could not request media');
        } else {
          const opts={...options,ALPNProtocols:[VIDEO_ALPN]};
          if (media==='wrongPeer') Object.assign(opts,other.credentials);
          if (media==='missingPeer') {delete opts.cert;delete opts.key;}
          const video=tls.connect(opts);
          sockets.push(video);
          video.on('error',()=>{});
          video.once('secureConnect',()=>{
            if (!verify(video,VIDEO_ALPN)) return bad('Video negotiation');
            video.write(media==='wrongProof'?Buffer.alloc(32):
              control.exportKeyingMaterial(32,'EXPORTER-UniRemote-Media-v1',Buffer.alloc(0)));
          });
          video.once('data',()=>{gotVideo=true;});
        }
      });
      const [code,signal]=await done;
      await Promise.all(sockets.map(s=>new Promise(resolve=>s.closed?resolve():s.once('close',resolve))));
      assert.equal(signal,null,name);
      assert.equal(code,name==='valid'?0:3,name);
      assert(!err,err);
      assert.equal(gotControl,name==='valid'||media!=='valid',name);
      assert.equal(gotVideo,name==='valid',name);
      console.log('PASS',name);
    } finally {
      session.ready=false;
      session.emit('close');
      for (const socket of sockets) socket.destroy();
      lines.close();
      if (child.exitCode===null && !child.signalCode) child.kill('SIGTERM');
    }
  }
  await peer('valid');
  await peer('missing certificate',{client:null});
  await peer('wrong certificate',{client:other});
  await peer('expired certificate',{approved:past});
  await peer('not yet valid',{approved:future});
  await peer('missing ALPN',{alpn:null});
  await peer('media without control',{alpn:VIDEO_ALPN});
  await peer('unknown ALPN',{alpn:'other/1'});
  await peer('TLS 1.2 refused',{version:'TLSv1.2'});
  for (const media of ['wrongProof','wrongPeer','missingPeer']) await peer(media,{media});
}
run().catch(error=>{console.error('TLS fixture failure',error.message);process.exitCode=1;});
