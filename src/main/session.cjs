'use strict';

const {randomUUID} = require('node:crypto');
const {allowed,privateIP,PORT} = require('./discovery.cjs');
const {HOST_STATS_INTERVAL_MS,sanitizeHostStats,sanitizeControlRtt} = require('./metrics.cjs');
const SIZES = [[1920,1080],[2560,1600],[3024,1964],[3840,2160]];
function quality(q) {
  if (!q || !SIZES.some(([w,h]) => w === q.width && h === q.height) ||
      ![30,60,120].includes(q.fps)) throw Error('请选择支持的画质和帧率');
  // The M4 produced no RTP video with a native 4K/120 request. Older
  // controllers can still request it, so enforce the same cap on both sides.
  return {width:q.width,height:q.height,fps:q.width===3840?Math.min(60,q.fps):q.fps};
}
function validSignal(s, type) {
  if (!s || typeof s !== 'object') return false;
  if (s.type === 'ice') {
    const c = s.candidate;
    if (typeof c?.candidate!=='string' || c.candidate.length>2000 ||
        !/^candidate:[\w+/.-]+ 1 udp \d+ [\w.-]+ \d+ typ host(?: [\w+/.-]+)*$/i.test(c.candidate) ||
        c.sdpMLineIndex!==0 || /[\r\n]/.test(c.candidate)) return false;
    const [, , , ,addr,port]=c.candidate.split(' ');
    return (privateIP(addr) || addr==='127.0.0.1' || /^[a-f0-9-]{36}\.local\.?$/i.test(addr)) &&
      Number(port)>=1024 && Number(port)<=65535;
  }
  return s.type === type && typeof s.sdp === 'string' && s.sdp.length < 65536 &&
    s.sdp.startsWith('v=0') && (s.sdp.match(/^m=/gm)||[]).length === 1 &&
    /^m=video /m.test(s.sdp) && /^a=fingerprint:/m.test(s.sdp) && !/^a=candidate:/im.test(s.sdp);
}

// Retry immediately, while this session still owns its input object. No delayed
// key-up from an old session may affect a newly connected controller.
function releaseOnClose(input, resetFailed) {
  if (!input) return true;
  for (let attempt = resetFailed ? 1 : 0; attempt < 2; attempt++) {
    try {
      if (input.releaseAll() !== false) return true;
    } catch { /* Continue teardown even if a native binding failed. */ }
  }
  return false;
}

// Capture and native input are capabilities of the current, authenticated host session only.
// A renderer message must carry the local, unguessable session id even after a reconnect.
class Controller {
  constructor({pairing, state, update, emit, prepare, onEnd, onPair, isLocal = allowed, now = () => performance.now()}) {
    Object.assign(this,{pairing, state, update, emit, prepare, onEnd, onPair, isLocal, now});
  }
  connect(host,port,q) {
    if (this.active) throw Error('已有连接，请先断开');
    if (!this.isLocal(host) || !Number.isInteger(port) || port<1024 || port>65535) {
      throw Error('仅可连接同一局域网内的其他电脑，请检查 IP 和端口');
    }
    const settings = quality(q);
    const expectedId = this.state.devices.find(d=> d.host === host && d.port === port)?.id;
    this.attach(this.pairing.dial({host,port,expectedId}), 'viewer', host, settings);
  }
  incoming(session,host) {
    if (!this.state.enabled || this.active || !this.isLocal(host)) return session.close('当前无法接入');
    this.attach(session,'host',host);
  }
  attach(link,role,host,settings) {
    const id=randomUUID();
    const view={id,role,host,phase:'connecting',peer:{name:host,platform:''}};
    const current=this.active={id,link,view};
    this.state.session=view;
    this.state.error='';
    const show = (phase,peer=link.peer,code) => {
      if (this.active!==current) return;
      Object.assign(view,{phase,peer,code});
      this.update();
    };
    link.on('close',reason=>{
      if (this.active !== current) return;
      this.active=null;
      this.state.session=null;
      clearTimeout(current.timeout);
      const released = releaseOnClose(current.input, current.resetFailed);
      this.onEnd(role);
      this.state.error = released ? current.remoteError || (current.localStop ? '' : reason) :
        '共享已停止，部分键鼠按键未能释放。请在本机按下并松开相关按键，检查系统权限。';
      this.update();
    });
    link.on('pair',({code,peer})=>{
      show('pairing',peer,code);
      this.onPair(role);
    });
    link.on('ready',()=>{
      show('negotiating');
      current.timeout=setTimeout(()=>{
        const received=role==='viewer' && current.gotDescription;
        link.close(received
          ?'已配对，但未收到可显示的首帧。请降低分辨率或帧率，并检查局域网 UDP 通信。'
          :'等待视频超时，请检查被控端主屏、系统授权与网络。');
      },25000);
      if (role==='viewer') {
        link.send({type:'start',settings,stats:true});
        this.emit('begin',{id,role,settings});
      } else this.onPair(role);
    });
    link.on('latency',raw=>{
      if (this.active!==current || !link.ready || role!=='viewer') return;
      const ms=sanitizeControlRtt(raw);
      if (ms!==null) this.emit('controlRtt',{id,ms});
    });
    link.on('message',msg=>{
      if (this.active!==current || !link.ready) return;
      const fail = error=>{
        if (this.active!==current) return;
        link.send({type:'failure',message:error.message});
        link.close(error.message);
      };
      if (msg.type==='failure') {
        if (typeof msg.message==='string') current.remoteError='对方提示：'+msg.message.slice(0,160);
        return link.close('对方无法建立会话');
      }
      if (role==='host' && msg.type==='start' && !current.starting) {
        current.starting=true;
        current.statsRequested=msg.stats===true;
        Promise.resolve().then(async()=>{
          const settings=quality(msg.settings);
          if (this.active!==current) return;
          const source=await this.prepare();
          if (this.active!==current) return;
          current.input=source.input;
          this.emit('begin',{id,role,settings,sourceId:source.sourceId});
        }).catch(fail);
        return;
      }
      if (msg.type==='signal' && validSignal(msg.signal,role==='host'?'answer':'offer')) {
        if (msg.signal.type==='ice') {
          const fields=msg.signal.candidate.candidate.split(' ');
          // Restrict the video destination to the authenticated TLS peer. Chromium
          // sometimes supplies a random mDNS name instead of its private address.
          if (/\.local\.?$/i.test(fields[4])) {
            fields[4]=host;
            msg.signal.candidate.candidate=fields.join(' ');
          } else if (fields[4]!==host) return;
        }
        if (role==='host' && (!current.input || !current.offered)) return link.close('尚未准备好共享');
        if (msg.signal.type!=='ice') {
          if (current.gotDescription) return link.close('重复的视频协商');
          current.gotDescription=true;
        }
        this.emit('signal',{id,signal:msg.signal});
        return;
      }
      if (role==='host' && view.phase==='negotiating' && msg.type==='watching' && current.input && current.gotDescription && current.offered) {
        if (current.watching) return link.close('重复的就绪消息');
        current.watching=true;
        if (current.mediaReady) {clearTimeout(current.timeout);show('streaming');}
        return;
      }
      if (role==='host' && msg.type==='input' && current.watching && !current.mediaReady) return;
      if (role==='host' && msg.type==='input' && view.phase==='streaming' && current.input && this.state.enabled) {
        try {
          if (current.input.handle(msg.event) === false && msg.event?.type === 'reset') {
            current.resetFailed = true;
            fail(Error('重置键鼠失败，共享已停止。请检查被控端的输入权限。'));
          }
        } catch (err) { fail(err); }
        return;
      }
      if (role==='viewer' && msg.type==='hostStats') {
        if (view.phase!=='streaming') return;
        const sample=sanitizeHostStats(msg.sample);
        if (!sample) return;
        const t=this.now();
        if (current.lastHostStats!=null && t-current.lastHostStats<HOST_STATS_INTERVAL_MS) return;
        current.lastHostStats=t;
        this.emit('hostStats',{id,sample});
        return;
      }
      link.close('会话消息无效');
    });
    this.update();
  }
  command(id,action,payload) {
    const c=this.active;
    if (!c || id!==c.id) return;
    const {view,link} = c;
    if (action==='approve' && view.phase==='pairing' && link.approve(payload===true)) {
      view.phase='waiting'; this.update(); return;
    }
    if (!link.ready) return;
    if (view.role==='host' && action==='mediaReady' && c.input && c.offered && c.gotDescription) {
      c.mediaReady=true;
      if (c.watching && view.phase==='negotiating') {
        clearTimeout(c.timeout);
        view.phase='streaming'; this.update();
      }
    }
    if (view.role==='host' && action==='hostStats' && view.phase==='streaming' && c.statsRequested && this.state.enabled) {
      const sample=sanitizeHostStats(payload);
      if (!sample) return;
      const t=this.now();
      if (c.lastHostStatsSent!=null && t-c.lastHostStatsSent<HOST_STATS_INTERVAL_MS) return;
      c.lastHostStatsSent=t;
      link.send({type:'hostStats',sample});
    }
    if (action==='signal' && validSignal(payload,view.role==='host'?'offer':'answer')) {
      if (payload.type==='offer') c.offered=true;
      link.send({type:'signal',signal:payload});
    }
    if (action==='failure') {
      const message=String(payload).slice(0,160);
      link.send({type:'failure',message});
      link.close(message);
    }
    if (view.role!=='viewer') return;
    if (action==='watching' && view.phase==='negotiating' && c.gotDescription) {
      clearTimeout(c.timeout);
      view.phase='streaming';
      link.send({type:'watching'}); this.update();
    }
    if (action==='input' && view.phase==='streaming') link.send({type:'input',event:payload});
  }
  stop(message='') {
    if (this.active) {
      this.active.localStop=!message;
      this.active.link.close(message);
    }
  }
}
module.exports={Controller,quality,validSignal,PORT};
