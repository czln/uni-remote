'use strict';
const tls = require('node:tls');
const {timingSafeEqual} = require('node:crypto');
const {t} = require('../shared/i18n-main.mjs');

const VIDEO_ALPN = 'uni-remote/video-2';
const MEDIA_HIGH_WATER_MARK = 262144;
const MAX_WAIT = 8000;

function tuneMediaSocket(socket) {
  for (const s of [socket, socket._parent]) {
    if (!s) continue;
    if (s._readableState && s._readableState.highWaterMark < MEDIA_HIGH_WATER_MARK)
      s._readableState.highWaterMark = MEDIA_HIGH_WATER_MARK;
    if (s._writableState && s._writableState.highWaterMark < MEDIA_HIGH_WATER_MARK)
      s._writableState.highWaterMark = MEDIA_HIGH_WATER_MARK;
  }
}

// The video connection uses the control listener's port, certificates and LAN
// restriction. A one-time, connection-specific proof also binds it to the
// authorized control session, even if the same peers connect again immediately.
function mediaTransport(options, fingerprint) {
  const waiting = new Map();
  const channel = {...options, ALPNProtocols:[VIDEO_ALPN]};
  function verify(socket) {
    if (socket.alpnProtocol !== VIDEO_ALPN || socket.isSessionReused()) throw Error(t('main.mediaTls.negotiationFailed'));
    return fingerprint(socket.getPeerX509Certificate());
  }
  function accept(socket) {
    socket.on('error', () => socket.destroy());
    let id;
    try { id=verify(socket); } catch { return socket.destroy(); }
    const candidate=waiting.get(id);
    if (!candidate || socket.remoteAddress!==candidate.address) return socket.destroy();
    const timer=setTimeout(()=>socket.destroy(),MAX_WAIT);
    socket.once('close',()=>clearTimeout(timer));
    function readProof() {
      const bytes=socket.read(32);
      if (!bytes) return;
      socket.off('readable',readProof);
      clearTimeout(timer);
      if (candidate !== waiting.get(id) || !timingSafeEqual(candidate.proof,bytes)) return socket.destroy();
      waiting.delete(id);
      tuneMediaSocket(socket);
      socket.setNoDelay(true);
      socket.write(Buffer.from([1]));
      candidate.use(socket);
    }
    socket.on('readable',readProof);
  }

  function attach(session, control, incoming) {
    let active, reservation, requested=false;
    let epoch=Buffer.alloc(0);
    const proof=()=>control.exportKeyingMaterial(32,'EXPORTER-UniRemote-Media-v1',epoch);
    // Never reuse a login proof, or let an old socket close the new stream.
    session.resetDesktopMedia=token=>{
      if (!session.ready || session.loginRequired || session.firstLogin) return false;
      if (reservation && waiting.get(session.peerId)===reservation) waiting.delete(session.peerId);
      const previous=active;
      active=reservation=undefined;
      requested=false;
      epoch=Buffer.from(token,'ascii');
      previous?.destroy();
      return true;
    };
    function track(socket) {
      active=socket;
      socket.on('error',()=>socket.destroy());
      socket.once('close',()=>{
        if (!session.ready || active!==socket) return;
        // An OS login surface can disappear just before the authenticated
        // control peer reports the transition. Hold only the control link.
        if (session.loginRequired && session.emit('loginMediaEnded')) return;
        if (!session.loginRequired && session.emit('desktopMediaEnded')) return;
        session.close(t('main.mediaTls.interrupted'));
      });
    }
    session.once('close',()=>{
      if (reservation && waiting.get(session.peerId)===reservation) waiting.delete(session.peerId);
      active?.destroy();
    });
    session.openVideo=use=>{
      if (!session.ready || !session.nativeVideo || requested || typeof use!=='function') return false;
      requested=true;
      const id=session.peerId;
      const connectionProof=proof();
      if (incoming) {
        if (waiting.has(id)) return false;
        reservation={address:control.remoteAddress,proof:connectionProof,use:socket=>{
          if (!session.ready) return socket.destroy();
          track(socket);
          use(socket);
        }};
        waiting.set(id,reservation);
      } else {
        const socket=tls.connect({...channel,highWaterMark:MEDIA_HIGH_WATER_MARK,host:control.remoteAddress,port:control.remotePort});
        track(socket);
        const timer=setTimeout(()=>socket.destroy(),MAX_WAIT);
        socket.once('close',()=>clearTimeout(timer));
        socket.once('secureConnect',()=>{
          try {
            if (!session.ready || socket!==active || verify(socket)!==id) return socket.destroy();
          } catch { return socket.destroy(); }
          socket.setNoDelay(true);
          socket.write(connectionProof);
          function ack() {
            const byte=socket.read(1);
            if (!byte) return;
            clearTimeout(timer);
            socket.off('readable',ack);
            if (!session.ready || socket!==active || byte[0]!==1) return socket.destroy();
            use(socket);
          }
          socket.on('readable',ack);
        });
      }
      return true;
    };
  }
  return {accept,attach};
}
module.exports={mediaTransport,VIDEO_ALPN};
