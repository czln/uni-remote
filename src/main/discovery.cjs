'use strict';
const os = require('node:os');
const net = require('node:net');
const dgram = require('node:dgram');
const {t} = require('../shared/i18n-main.mjs');
const PORT = 49762;
const SERVICE = 'uni-remote/1';
const TTL = 10500;

function ipNumber(address) {
  return address.split('.').reduce((v, i) => v * 256 + Number(i), 0) >>> 0;
}
function broadcastAddress(address, netmask) {
  if (!net.isIPv4(address) || !net.isIPv4(netmask)) return null;
  const mask = ipNumber(netmask);
  const hostMask = (~mask) >>> 0;
  if (mask === 0 || hostMask < 2 || (hostMask & (hostMask + 1)) !== 0) return null;
  const bcast = (ipNumber(address) | hostMask) >>> 0;
  return [
    (bcast >>> 24) & 255,
    (bcast >>> 16) & 255,
    (bcast >>> 8) & 255,
    bcast & 255,
  ].join('.');
}
function privateIP(address) {
  return net.isIPv4(address) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|169\.254\.)/.test(address);
}
const VIRTUAL_IFACE_RE = /(?:^|[\s_-])(?:vethernet|wsl|hyper-v|docker|vmnet|vmware|vbox|virtualbox|utun|tun|tap|wg|tailscale|zerotier|meta|clash|mihomo|hamachi|radmin|bridge|vnic)(?:$|[\s_()\d-])/i;

function interfacePriority(name, address) {
  const virtual = typeof name === 'string' && VIRTUAL_IFACE_RE.test(name);
  if (/^169\.254\./.test(address)) return virtual ? 5 : 4;
  if (virtual) return 3;
  if (/^192\.168\./.test(address)) return 0;
  if (/^10\./.test(address)) return 1;
  return 2; // 172.16.0.0/12 non-virtual
}
function interfaces(raw = os.networkInterfaces()) {
  const entries = [];
  for (const [name, list] of Object.entries(raw || {})) {
    if (!Array.isArray(list)) continue;
    for (const i of list) {
      if (i && !i.internal && i.family === 'IPv4' && privateIP(i.address) && net.isIPv4(i.netmask)) {
        entries.push({ info: i, priority: interfacePriority(name, i.address) });
      }
    }
  }
  entries.sort((a, b) => a.priority - b.priority);
  return entries.map(e => e.info);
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
// Send sequentially across unique subnet directed broadcast targets so an error
// on one interface never stalls beacons on other LAN subnets.
function sendBroadcastAcross(socket, packet, targets, port = PORT,
    canContinue = () => true, done = () => {}) {
  const unique = [...new Set((targets || []).filter(t => typeof t === 'string' && net.isIPv4(t)))];
  let index = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    done();
  };
  function next() {
    if (finished) return;
    while (index < unique.length) {
      if (!canContinue()) { finish(); return; }
      const target = unique[index++];
      let settled = false;
      const resume = () => {
        if (settled) return;
        settled = true;
        next();
      };
      try {
        socket.send(packet, port, target, resume);
        return;
      } catch {
        if (settled) return;
        settled = true;
        /* An interface can disappear during wake or reject broadcast; continue. */
      }
    }
    finish();
  }
  next();
}
// Only the sender's observed address can be dialled. A beacon is a hint, never a grant.
function discover({identity, advertise, update, warn, outboundOnly = false}) {
  const peers = new Map();
  const packet = Buffer.from(JSON.stringify({ ...identity, service: SERVICE, port: PORT }));
  const emitOnly = outboundOnly === true;
  let sock, timer, previous, bound = false, sending = false;
  const emit = () => { if (!emitOnly && typeof update === 'function') update([...peers.values()].map(x => x.device)); };
  function tick() {
    const list = interfaces();
    const fingerprint = JSON.stringify(list.map(i => i.address + '/' + i.netmask));
    if (!sock || previous !== fingerprint) {
      if (sock) sock.close();
      bound = false;
      sending = false;
      if (!emitOnly && peers.size) { peers.clear(); emit(); }
      previous = fingerprint;
      const socket = sock = dgram.createSocket(emitOnly ? {type: 'udp4'} : {type: 'udp4', reuseAddr: true});
      socket.on('error', () => {
        if (socket !== sock) return;
        try { socket.close(); } catch {}
        sock = null;
        bound = false;
        sending = false;
        warn?.(t('main.discovery.unavailable'));
      });
      if (!emitOnly) {
        socket.on('message', (msg,remote) => {
          if (socket !== sock) return;
          const device = beacon(msg,remote,identity.id,list);
          if (!device) return;
          const old = peers.get(device.id);
          if (!old && peers.size >= 64) return;
          peers.set(device.id,{time: Date.now(),device});
          if (!old || JSON.stringify(old.device) !== JSON.stringify(device)) emit();
        });
      }
      socket.bind(emitOnly ? 0 : PORT, '0.0.0.0', () => {
        if (socket !== sock) return;
        bound = true;
        try { socket.setBroadcast(true); } catch {}
        send(socket, list);
      });
    } else if (bound) send(sock, list);
    if (!emitOnly && prune(peers, Date.now())) emit();

    function send(socket, currentList) {
      if (!socket || socket !== sock || !bound || sending || !advertise()) return;
      sending = true;
      const canContinue = () => socket === sock && bound && advertise();
      const finish = () => { if (socket === sock) sending = false; };
      const broadcasts = currentList.map(i => broadcastAddress(i.address, i.netmask)).filter(Boolean);
      sendBroadcastAcross(socket, packet, broadcasts, PORT, canContinue, finish);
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
module.exports = {interfaces,privateIP,allowed,beacon,prune,broadcastAddress,sendBroadcastAcross,discover,PORT,TTL};
