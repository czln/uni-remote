'use strict';
const {TLSSocket}=require('node:tls');
const {VIDEO_ALPN}=require('./media-tls.cjs');

const MAX_TRANSFER=64*1024;
const MAX_CHUNK=256*1024; // The media socket's high water mark.
const PACKET_SIZE=72;

// media-tls.cjs has already checked the peer's pin and per-session proof.
// Never accept an ordinary TCP stream or hand a Windows descriptor to libuv.
function isLoginSocket(socket) {
  try {
    return socket instanceof TLSSocket && socket.encrypted===true &&
      socket.readable && socket.writable && !socket.destroyed && !socket.connecting &&
      socket.alpnProtocol===VIDEO_ALPN && socket.getProtocol()==='TLSv1.3' &&
      socket.isSessionReused()===false;
  } catch {return false;}
}

function attachLoginMedia(socket,receive,feedback,ended,host=false) {
  // The native relay owns the packet parser and copies bytes synchronously.
  // Retain at most one TLS chunk when the native reader falls behind.
  let pending=null, blocked=false, stopped=false, timer;
  const replies=Buffer.alloc(host ? MAX_CHUNK : PACKET_SIZE*128);

  function stop() {
    if (stopped) return;
    stopped=true;
    clearInterval(timer);
    socket.off('data',data);
    socket.off('drain',drain);
    socket.off('error',fail);
    socket.off('close',fail);
    socket.off('end',fail);
    pending?.fill(0);
    pending=null;
    replies.fill(0);
  }
  function fail() {
    if (stopped) return;
    stop();
    ended();
  }
  function feed() {
    while (!stopped && pending) {
      const bytes=pending.subarray(0,MAX_TRANSFER);
      const n=receive(bytes);
      if (stopped) return;
      if (n===0) return socket.pause();
      if (n!==bytes.length) return fail();
      bytes.fill(0);
      pending=n===pending.length ? null : pending.subarray(n);
    }
  }
  function data(chunk) {
    if (stopped) return;
    if (pending || !Buffer.isBuffer(chunk) || !chunk.length || chunk.length>MAX_CHUNK) return fail();
    pending=chunk;
    try {feed();} catch {fail();}
  }
  function drain() { blocked=false; }
  function pump() {
    if (stopped) return;
    try {
      if (pending) {
        feed();
        if (stopped) return;
        if (!pending) socket.resume();
      }
      // Hosts drain HEVC/pong bytes, viewers drain fixed-size ACKs/pings.
      // The direction is determined by the local endpoint, never by the peer.
      if (stopped || blocked) return;
      const n=feedback(replies);
      if (stopped || n===0) return;
      if (!Number.isInteger(n) || n<0 || n>replies.length || (!host && n%PACKET_SIZE)) return fail();
      blocked=!socket.write(Buffer.from(replies.subarray(0,n)));
    } catch {fail();}
  }
  try {
    socket.once('error',fail);
    socket.once('close',fail);
    socket.once('end',fail);
    socket.on('drain',drain);
    timer=setInterval(pump,5);
    socket.on('data',data);
    socket.resume();
  } catch (error) {
    stop();
    throw error;
  }
  return {stop};
}

module.exports={isLoginSocket,attachLoginMedia};
