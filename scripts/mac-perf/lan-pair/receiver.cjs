'use strict';
// A single disposable Controller session. The only outbound events besides
// normal session negotiation are non-injecting probe markers from PairViewer.
const {Controller}=require('../../../src/main/session.cjs');
const {serializeCsv}=require('../../../src/main/report.cjs');
const {check,protocol}=require('./protocol.cjs');

// Only an OS exit status or a known signal may enter the diagnostic text.
function exitLabel(code,signal) {
  if (Number.isInteger(code) && code>=0 && code<=255 && signal==null) return String(code);
  return ['SIGHUP','SIGINT','SIGQUIT','SIGILL','SIGTRAP','SIGABRT','SIGBUS','SIGFPE','SIGKILL',
    'SIGSEGV','SIGPIPE','SIGALRM','SIGTERM','SIGSYS'].includes(signal)?signal:'unknown';
}

function receive(o,peer,pairing,{cwd,classify,spawn,observe,createHistory,fail}) {
  const state={enabled:false,nativeVideo:true,devices:[{host:o.host,port:peer.port,id:peer.id}],
    session:null,error:''};
  const result=Promise.withResolvers(),closed=Promise.withResolvers(),pending=[];
  let phase='control-connect',exit;
  let child,echo,history,channel,reader,viewerResponsive,firstMs,start,readyAt,sessionId,marker;
  let stopping=false,negotiated=false;
  const guard=(code,fn)=>(...args)=>{
    if (!stopping) {
      try { fn(...args); } catch { fail(typeof code==='function'?code():code); }
    }
  };
  // The final ACK socket, control link and stdout are independent streams.
  // At the end, let the stdout reader drain through 'close', even if the
  // control link has been released. The protocol still requires every row,
  // an explicit DONE record, EOF on a line boundary and a clean child exit.
  function detached() {
    if (!stopping && !reader?.complete() && (readyAt==null || performance.now()-readyAt<o.seconds*1000-200))
      fail(phase);
  }
  function native({role,authentication,socket,format,onReady}) {
    phase='media-format';
    check(!child && negotiated && role==='viewer' && authentication===false &&
      state.session?.id===sessionId && state.session.peer.id===peer.id &&
      socket.encrypted===true && socket.remoteAddress===o.host && socket.remotePort===peer.port &&
      Object.entries(o.format).every(([k,v])=>format[k]===v));
    phase='viewer-service';
    const fd=socket._handle?.fd;
    check(Number.isInteger(fd) && fd>=0);
    viewerResponsive=classify(fd)===true;
    phase='viewer-spawn';
    child=spawn('./PairViewer',[o.renderer,o.profile,String(o.seconds)],{
      cwd,stdio:['ignore','pipe','pipe','pipe']});
    child.on('error',()=>fail('viewer-spawn'));
    child.once('close',(code,signal)=>{
      exit=exitLabel(code,signal);
      closed.resolve();
      if (stopping) return;
      if (exit!=='0') return fail('viewer-exit');
      try {
        const marks=reader.close(code,signal);
        check(child.stdout.readableEnded);
        result.resolve(marks);
      } catch {fail('viewer-incomplete');}
    });
    phase='viewer-first-frame';
    child.stderr.on('error',()=>fail('viewer-stderr')).resume();
    const pipe=child.stdio[3];
    channel={stop(){
      socket.unpipe(pipe);
      pipe.unpipe(socket);
      pipe.destroy();
    },input(){
      // Controller.command synchronously takes just this one marker.
      check(Number.isInteger(marker));
      const value=marker;
      marker=undefined;
      return value;
    }};
    reader=protocol(o,{
      ready(){
        readyAt=performance.now();
        firstMs=Math.round(readyAt-start);
        onReady();
        check(state.session?.phase==='streaming' && state.session.id===sessionId);
        // The two exports share the viewer's origin. No absolute clock value
        // or endpoint metadata is returned to the export writer.
        const epoch=new Date();
        history=createHistory();
        try {echo=observe(o.host,epoch,o.seconds);} catch {return fail('echo-start');}
        phase='media-early-close';
      },
      mark(n){
        check(state.session?.id===sessionId && state.session.phase==='streaming' &&
          !state.session.authentication && marker===undefined);
        marker=n;
        controller.command(sessionId,'input',{type:'probe'});
        check(marker===undefined);
      },
      sample(row){
        // Mirror native-video's 80 ms grace for control-path host counters.
        // A terminal row already received belongs to this history even if
        // Controller releases the link during the grace period.
        const job=Promise.withResolvers();
        const timer=setTimeout(()=>{
          if (!stopping) history.push(row);
          job.resolve();
        },80);
        pending.push({timer,done:job.promise});
      }
    });
    child.stdout.on('data',guard(reader.stage,reader.feed));
    child.stdout.on('error',()=>fail('viewer-stdout'));
    pipe.on('error',detached);
    pipe.once('close',detached);
    socket.pipe(pipe,{end:false});
    pipe.pipe(socket,{end:false});
    return channel;
  }
  const controller=new Controller({pairing,state,native,
    isLocal:host=>host===o.host,canResume:()=>false,
    prepare(){ throw Error('Viewer only'); },
    update(){if (state.session?.authentication) fail('unexpected-login');},
    onEnd:detached,
    onPair:guard('pairing',role=>{
      const s=state.session;
      check(role==='viewer' && !sessionId && s?.phase==='pairing' && !s.authentication &&
        s.peer.id===peer.id && s.peer.platform==='darwin' && !controller.active.link.trustedReconnect &&
        controller.active.link.nativeVideo===true);
      phase='pairing-confirmation';
      sessionId=s.id;
      controller.command(sessionId,'approve',false);
    }),
    emit:guard('session',(event,value)=>{
      check(value.id===sessionId && !value.authentication);
      if (event==='begin') {
        check(!negotiated && value.native===true && value.role==='viewer' && sessionId &&
          !value.settings.virtual && Object.entries(o.requested).every(([k,v])=>value.settings[k]===v));
        negotiated=true;
        phase='media-handshake';
      } else if (event==='hostStats') history?.host(value.sample);
      else if (event==='controlRtt') history?.ping(value.ms);
      else fail('unexpected-session-event');
    })
  });
  return {
    async measure() {
      start=performance.now();
      try {controller.connect(o.host,peer.port,o.requested);}
      catch (e) {fail('control-connect');throw e;}
      const marks=await result.promise;
      let echoCsv;
      try {echoCsv=await echo.finish();} catch (e) {fail('echo-incomplete');throw e;}
      await Promise.all(pending.map(p=>p.done));
      const rows=history.snapshot();
      const requireData=(ok,code)=>{if (!ok) {fail(code);throw Error(code);}};
      requireData(rows.length===o.seconds,'sample-count');
      requireData(rows.some(r=>r.presentFps>0 && r.captureFps>0 && r.frameAgeMs>0),'host-timing');
      requireData(rows.some(r=>r.inputSamples>0 && r.inputFrameMs>0),'probe-timing');
      requireData(rows.every(r=>r.targetKbps==null || r.targetKbps===o.format.kbps),'target-kbps');
      let samples;
      try {samples=serializeCsv(rows);} catch (e) {fail('sample-export');throw e;}
      const {encoder,renderer,profile,seconds,sourceWidth,sourceHeight}=o;
      const {width,height,fps,kbps}=o.format;
      const {drawableWidth,drawableHeight}=rows[0];
      return {samples,echo:echoCsv,
        info:{encoder,renderer,profile,seconds,firstMs,width,height,fps,kbps,drawableWidth,drawableHeight,
          source:o.window?'window':'synthetic',sourceWidth,sourceHeight,sourceHz:peer.hz,viewerResponsive,marks}};
    },
    exit:()=>exit,
    async stop(){
      stopping=true;
      echo?.stop();
      for (const p of pending) clearTimeout(p.timer);
      controller.stop();
      channel?.stop();
      // On a failed startup, fd3 often closes just before Node gets the
      // native exit status. Reap it before falling back to a bounded kill.
      if (child && exit===undefined) {
        const timer=setTimeout(()=>{
          if (child.exitCode===null && !child.signalCode) child.kill('SIGKILL');
        },500);
        try {await closed.promise;} finally {clearTimeout(timer);}
      }
    }
  };
}
module.exports={receive,exitLabel};
