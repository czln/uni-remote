'use strict';
const os = require('node:os');
const net = require('node:net');
const dgram = require('node:dgram');
const PORT = 49762;
const GROUP = '239.255.71.83';
const SERVICE = 'uni-remote/1';
const TTL = 10500;

function ipNumber(address) {
  return address.split('.').reduce((v, i) => v * 256 + Number(i), 0) >>> 0;
}
function privateIP(address) {
  return net.isIPv4(address) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|169\.254\.)/.test(address);
}
function interfaces() {
  return Object.values(os.networkInterfaces()).flat().filter(
    i => !i.internal && i.family === 'IPv4' && privateIP(i.address) && net.isIPv4(i.netmask)
  );
}
function allowed(address, list = interfaces()) {
  if (!privateIP(address)) return false;
  const n = ipNumber(address);
  return list.some(i => {
    const mask = ipNumber(i.netmask);
    const ip = ipNumber(i.address);
    return mask !== 0 && (ip & mask) === (n & mask) && n !== ip &&
      ((~mask >>> 0) < 2 || ((n & ~mask) !== 0 && (n | mask) !== -1));
  });
}
function beacon(message, peer, self, list) {
  if (!Buffer.isBuffer(message) || message.length > 480 || !allowed(peer.address, list)) return;
  let data;
  try { data = JSON.parse(message.toString()); } catch { return; }
  if (data?.service !== SERVICE || data.id === self || typeof data.id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(data.id) || !['win32','darwin'].includes(data.platform) ||
      typeof data.name !== 'string' || !data.name.trim() || data.name.length > 64 ||
      /[\p{Cc}\p{Cf}]/u.test(data.name) || data.port !== PORT) return;
  return { id: data.id, name: data.name.trim(), platform: data.platform, host: peer.address, port: data.port };
}
function prune(peers, now) {
  let changed = false;
  for (const [id,val] of peers) if (now - val.time > TTL) { peers.delete(id); changed = true; }
  return changed;
}
// dgram.send() dispatches asynchronously while setMulticastInterface() mutates
// the socket synchronously. Chain sends one interface at a time so trailing
// virtual bridges (VM/Docker/OrbStack) never overwrite IP_MULTICAST_IF before
// earlier LAN interfaces actually transmit their beacon.
function sendMulticastAcross(socket, packet, addresses, port = PORT, group = GROUP,
    isAlive = () => true, onDone = () => {}) {
  const unique = [...new Set(addresses)];
  let index = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    onDone();
  };
  function next() {
    if (finished) return;
    while (index < unique.length) {
      if (!isAlive()) { finish(); return; }
      const addr = unique[index++];
      try {
        socket.setMulticastInterface(addr);
        socket.send(packet, port, group, () => { next(); });
        return;
      } catch {
        /* An interface can disappear during wake or reject multicast; continue. */
      }
    }
    finish();
  }
  next();
}
// Only the sender's observed address can be dialled. A beacon is a hint, never a grant.
function discover({identity, advertise, update, warn}) {
  const peers = new Map();
  const packet = Buffer.from(JSON.stringify({ ...identity, service: SERVICE, port: PORT }));
  let sock, timer, previous, bound = false, sending = false;
  const emit = () => update([...peers.values()].map(x => x.device));
  function tick() {
    const list = interfaces();
    const fingerprint = JSON.stringify(list.map(i => i.address + '/' + i.netmask));
    if (!sock || previous !== fingerprint) {
      if (sock) sock.close();
      bound = false;
      sending = false;
      if (peers.size) { peers.clear(); emit(); }
      previous = fingerprint;
      const socket = sock = dgram.createSocket({type: 'udp4', reuseAddr: true});
      socket.on('error', () => {
        if (socket !== sock) return;
        try { socket.close(); } catch {}
        sock = null;
        bound = false;
        sending = false;
        warn('局域网发现不可用，可手动输入 IP 连接。');
      });
      socket.on('message', (msg,remote) => {
        if (socket !== sock) return;
        const device = beacon(msg,remote,identity.id,list);
        if (!device) return;
        const old = peers.get(device.id);
        if (!old && peers.size >= 64) return;
        peers.set(device.id,{time: Date.now(),device});
        if (!old || JSON.stringify(old.device) !== JSON.stringify(device)) emit();
      });
      socket.bind(PORT, '0.0.0.0', () => {
        if (socket !== sock) return;
        bound = true;
        socket.setMulticastTTL(1);
        for (const i of list) {
          try { socket.addMembership(GROUP,i.address); } catch {}
        }
        send(socket, list);
      });
    } else if (bound) send(sock, list);
    if (prune(peers, Date.now())) emit();

    function send(socket, currentList) {
      if (!socket || socket !== sock || !bound || sending || !advertise()) return;
      sending = true;
      sendMulticastAcross(
        socket,
        packet,
        currentList.map(i => i.address),
        PORT,
        GROUP,
        () => socket === sock && bound && advertise(),
        () => { if (socket === sock) sending = false; }
      );
    }
  }
  tick();
  timer = setInterval(tick,3000);
  return {refresh:tick,close() {
    clearInterval(timer);
    const s = sock; sock = null;
    bound = false;
    sending = false;
    if (s) s.close();
  }};
}
module.exports = {interfaces,privateIP,allowed,beacon,prune,sendMulticastAcross,discover,PORT,TTL};
