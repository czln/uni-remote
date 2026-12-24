'use strict';
// Run once from the isolated arm64 Mac lab checkout. The caller provides an
// already known numeric LAN endpoint and the one private temporary host tree.
// No discovery, real application profile, screen capture or OS input here.
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {observe}=require('../window-rtt.cjs');
const {check,lines,options,sshArgs,peerInfo}=require('./protocol.cjs');
const {receive}=require('./receiver.cjs');

function hostLease(remote,o,id,fail) {
  const peer=Promise.withResolvers(),closed=Promise.withResolvers();
  let closing=false,received=false,senderResponsive,tail='',bytes=0;
  const stdout=lines(line=>{
    check(!received);
    const endpoint=peerInfo(o,line);
    check(endpoint.id!==id);
    received=true;
    peer.resolve(endpoint);
  },4096);
  remote.on('error',()=>fail('ssh-spawn'));
  for (const stream of remote.stdio) stream.on('error',()=>fail('ssh-channel'));
  remote.stdout.on('data',chunk=>{
    try {stdout.feed(chunk);} catch {fail('host-protocol');}
  });
  remote.stdout.once('end',()=>{
    try {stdout.finish();} catch {fail('host-protocol');}
    if (!closing) fail('host-closed');
  });
  // Some reference builds also print progress. Only retain the bounded tail
  // needed for a split service-class marker, never the diagnostics themselves.
  remote.stderr.on('data',chunk=>{
    bytes+=chunk.length;
    if (bytes>1024*1024) return fail('host-output');
    const text=tail+chunk.toString('latin1');
    const end=text.lastIndexOf('\n');
    tail=text.slice(end+1).slice(-80);
    for (const m of text.slice(0,end+1).matchAll(/Sender responsive class (true|false)\r?\n/g)) {
      if (senderResponsive!==undefined) return fail('host-service');
      senderResponsive=m[1]==='true';
    }
  });
  remote.once('close',(status,signal)=>{
    if (!closing) fail('host-closed');
    closed.resolve(status===0 && !signal);
  });
  return {
    peer:peer.promise,
    async stop() {
      closing=true;
      remote.stdin.end();
      const timer=setTimeout(()=>{fail('host-stop-timeout');remote.kill('SIGKILL');},4000);
      try {
        if (!await closed.promise) fail('host-exit');
        if (typeof senderResponsive!=='boolean' || !remote.stdout.readableEnded) fail('host-service');
        return senderResponsive;
      } finally {clearTimeout(timer);}
    }
  };
}

function localBuild(root,cwd) {
  const file=path.join(root,'work/bench/Fixture.dylib');
  for (const name of [path.join(cwd,'PairViewer'),file]) {
    const st=fs.lstatSync(name);
    check(st.isFile() && fs.realpathSync(name)===name && st.uid===process.getuid() && !(st.mode&0o022));
  }
  fs.accessSync(path.join(cwd,'PairViewer'),fs.constants.X_OK);
  const lib=require('koffi').load(file);
  check(lib.func('uint32_t ur_version()')()===101);
  return lib.func('bool ur_responsive_media(int)');
}

function save(folder,{samples,echo,info}) {
  // The directory was created exclusively by this invocation. Write the
  // completion record last and never overwrite a previous run.
  const created=[];
  try {
    for (const [name,data] of [['samples.csv',samples],['echo.csv',echo],['info.json',JSON.stringify(info)+'\n']]) {
      const file=path.join(folder,name);
      const fd=fs.openSync(file,'wx',0o600);
      created.push(file);
      try {fs.writeFileSync(fd,data);} finally {fs.closeSync(fd);}
    }
  } catch (e) {
    for (const file of created) fs.unlinkSync(file);
    throw e;
  }
}

async function main() {
  let stage='arguments',failure='',remote,viewer,out,dir,folder,deadline,endpointDeadline;
  const aborted=Promise.withResolvers();
  // Resolve, then check explicitly. A signal can arrive during cleanup, when
  // there is no outstanding race and no unhandled rejection should be made.
  const fail=code=>{if (!failure) {failure=code;aborted.resolve();}};
  const until=async promise=>{
    const result=await Promise.race([aborted.promise,promise]);
    check(!failure);
    return result;
  };
  const cancel=()=>fail('interrupted');
  const signals=['SIGINT','SIGTERM','SIGHUP'];
  try {
    const o=options(process.argv.slice(2),process.env);
    check(process.platform==='darwin' && process.arch==='arm64' && process.getuid()>0 && !process.versions.electron);
    stage='local-build';
    const root=fs.realpathSync(path.resolve(__dirname,'../../..'));
    const cwd=path.join(root,'work/lan-pair');
    const classify=localBuild(root,cwd);
    const {makePairing}=require('../../../src/main/pairing.cjs');
    const {createHistory}=await import('../../../src/renderer/history.mjs');
    stage='unique-directory';
    const target=path.join(cwd,o.tag);
    fs.mkdirSync(target,{mode:0o700});
    folder=target;
    for (const sig of signals) process.on(sig,cancel);
    try {
      stage='temporary-pairing';
      dir=fs.mkdtempSync(path.join(cwd,'loop-'));
      const pairing=await makePairing({name:'接收测试',platform:'darwin',dir,nativeVideo:true,heartbeatMs:1000});
      check(!failure);
      stage='host-start';
      const ssh=spawn('/usr/bin/ssh',sshArgs(o,pairing.id),{stdio:['pipe','pipe','pipe']});
      remote=hostLease(ssh,o,pairing.id,fail);
      endpointDeadline=setTimeout(()=>fail('host-timeout'),12000);
      const endpoint=await until(remote.peer);
      clearTimeout(endpointDeadline);
      stage='measurement';
      deadline=setTimeout(()=>fail('session-timeout'),(o.seconds+35)*1000);
      viewer=receive(o,endpoint,pairing,{cwd,classify,spawn,observe,createHistory,fail});
      out=await until(viewer.measure());
    } finally {
      clearTimeout(endpointDeadline);
      clearTimeout(deadline);
      try {await viewer?.stop();} finally {
        try {
          if (remote) {
            const responsive=await remote.stop();
            if (out) out.info.senderResponsive=responsive;
          }
        } finally {
          if (dir) fs.rmSync(dir,{recursive:true,force:true});
        }
      }
    }
    stage='export';
    check(!failure);
    save(folder,out);
    return true;
  } catch {
    if (folder) {try {fs.rmdirSync(folder);} catch {}}
    // Never echo raw SSH, TLS, child process, identity or filesystem errors.
    const exit=viewer?.exit();
    console.error('Pair experiment failed ('+(failure || stage)+(exit===undefined || exit==='unknown'?'':', viewer='+exit)+').');
    return false;
  } finally {
    for (const sig of signals) process.off(sig,cancel);
  }
}
if (require.main===module) {
  main().then(ok=>{process.exitCode=ok?0:1;});
}
module.exports={hostLease};
