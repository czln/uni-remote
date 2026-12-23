'use strict';

const { EventEmitter } = require('node:events');
const { createHash, createPrivateKey, randomUUID, X509Certificate } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const selfsigned = require('selfsigned');

const ALPN = 'uni-remote/1';
const MAX_FRAME = 256 * 1024;
const platformSupported = value => value === 'darwin' || value === 'win32';
const ID = /^[0-9a-f]{64}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const label = value => typeof value === 'string' && value.length <= 128 &&
  value.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value);

function fingerprint(cert) {
  if (!cert || cert.subject !== cert.issuer || !cert.verify(cert.publicKey) ||
      !(Date.parse(cert.validFrom) <= Date.now() && Date.now() <= Date.parse(cert.validTo))) {
    throw new Error('设备证书无效，请检查两端时间');
  }
  return createHash('sha256').update(cert.raw).digest('hex');
}

function read(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function save(file, value) {
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
  try {
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function identity(dir) {
  const file = path.join(dir, 'identity.json');
  let credentials = read(file);
  if (credentials === undefined) {
    const generated = await selfsigned.generate([{ name: 'commonName', value: 'Uni Remote' }], {
      keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
      notBeforeDate: new Date(Date.now() - 86_400_000),
      notAfterDate: new Date(Date.now() + 3650 * 86_400_000),
      extensions: [{ name: 'basicConstraints', cA: false }, { name: 'keyUsage', digitalSignature: true }],
    });
    credentials = { key: generated.private, cert: generated.cert };
    // Never overwrite an established identity, including on a simultaneous first launch.
    try {
      fs.writeFileSync(file, JSON.stringify(credentials), { mode: 0o600, flag: 'wx', flush: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      credentials = read(file);
    }
  }
  const { cert, key } = credentials;
  const certificate = new X509Certificate(cert);
  if (!certificate.checkPrivateKey(createPrivateKey(key))) throw new Error('本机身份文件不匹配');
  return { cert, key, id: fingerprint(certificate) };
}

async function makePairing({ dir, name, platform = process.platform, timeoutMs = 60_000, heartbeatMs = 3000 }) {
  if (!label(name) || !platformSupported(platform)) throw new Error('本机名称或平台无效');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { cert, key, id } = await identity(dir);
  const trustFile = path.join(dir, 'trusted.json');
  const saved = read(trustFile);
  const sessions = new Set();
  const pins = new Map();
  // A new local identity must not inherit the previous identity's peer approvals.
  if (saved?.owner === id && Array.isArray(saved.peers)) {
    for (const peer of saved.peers) {
      if (object(peer) && ID.test(peer.id) && label(peer.name) && platformSupported(peer.platform)) {
        pins.set(peer.id, Object.freeze({ id: peer.id, name: peer.name, platform: peer.platform }));
      }
    }
  }

  function updatePin(peerId, peer) {
    const next = new Map(pins);
    if (peer) next.set(peerId, peer);
    else {
      // Revocation must take effect in memory even if local storage has failed.
      pins.delete(peerId);
      next.delete(peerId);
    }
    save(trustFile, { owner: id, peers: [...next.values()] });
    if (peer) pins.set(peerId, peer);
  }

  // No external CA or hostnames. TLS proves possession of both private keys.
  // Identity is authenticated by certificate pins or a joint exporter-code check.
  const options = {
    cert, key, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
    ALPNProtocols: [ALPN], rejectUnauthorized: false,
  };

  function makeSession(socket, incoming, expectedId, onSession) {
    const session = new EventEmitter();
    let state = 'tls';
    let peer = null, peerId;
    let localConsent, remoteConsent, timer, heartbeat, pendingPing;
    let frame = [], frameSize = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });

    function stop(reason, notify = true) {
      if (state === 'closed') return;
      state = 'closed';
      clearTimeout(timer);
      clearInterval(heartbeat);
      sessions.delete(session);
      if (notify && socket.writable && !socket.destroyed && peerId) {
        socket.end('{"type":"bye"}\n');
        const fallback = setTimeout(() => socket.destroy(), 500);
        fallback.unref();
        socket.once('close', () => clearTimeout(fallback));
      } else socket.destroy();
      session.emit('close', reason);
    }

    function write(packet) {
      if (state === 'closed' || !socket.writable) return false;
      let line;
      try { line = JSON.stringify(packet); } catch { return false; }
      if (Buffer.byteLength(line) > MAX_FRAME) return false;
      if (socket.writableLength > MAX_FRAME * 4) {
        stop('网络阻塞，已停止会话', false);
        return false;
      }
      socket.write(line + '\n');
      return true;
    }

    function authorize() {
      state = 'ready';
      clearTimeout(timer);
      heartbeat = setInterval(() => {
        if (pendingPing !== undefined) {
          if (performance.now() - pendingPing >= heartbeatMs * 3) stop('连接心跳超时', false);
          return;
        }
        pendingPing = performance.now();
        write({ type: 'ping' });
      }, heartbeatMs);
      session.emit('ready', peer);
    }

    function finishPairing() {
      if (!localConsent || !remoteConsent || state !== 'pair') return;
      state = 'confirm';
      write({ type: 'confirmed' });
    }

    function receive(msg) {
      if (!object(msg)) return stop('无效数据', false);
      if (msg.type === 'bye') return stop(state === 'ready' ? '对方结束了会话' : '对方拒绝或取消了配对', false);
      if (state === 'hello' && msg.type === 'hello' && label(msg.name) && platformSupported(msg.platform) &&
          typeof msg.known === 'boolean') {
        peer = Object.freeze({ id: peerId, name: msg.name, platform: msg.platform });
        if (msg.known && pins.has(peerId)) return authorize();
        const context = Buffer.from(incoming ? peerId + id : id + peerId, 'hex');
        const bytes = socket.exportKeyingMaterial(4, 'EXPORTER-UniRemote-Pair-v1', context);
        const code = String(bytes.readUInt32BE() % 100_000_000).padStart(8, '0');
        state = 'pair';
        return session.emit('pair', { code, peer });
      }
      if (state === 'pair' && msg.type === 'approve' && !remoteConsent && typeof msg.remember === 'boolean') {
        remoteConsent = { remember: msg.remember };
        return finishPairing();
      }
      if (state === 'confirm' && msg.type === 'confirmed') {
        if (localConsent.remember && remoteConsent.remember) {
          try { updatePin(peerId, peer); } catch { return stop('无法保存设备信任，配对已中止'); }
        }
        return authorize();
      }
      if (state === 'ready') {
        if (msg.type === 'message' && object(msg.payload)) return session.emit('message', msg.payload);
        if (msg.type === 'ping') return write({ type: 'pong' });
        if (msg.type === 'pong' && pendingPing !== undefined) {
          const elapsed = performance.now() - pendingPing;
          pendingPing = undefined;
          return session.emit('latency', elapsed);
        }
      }
      stop('收到不符合当前授权状态的数据', false);
    }

    // Newline-delimited UTF-8 JSON. Limit the partial frame before parsing, including
    // when it is split across many TLS records or coalesced with the next frame.
    function onData(chunk) {
      let offset = 0;
      while (offset < chunk.length && state !== 'closed') {
        const end = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, end === -1 ? chunk.length : end);
        frameSize += part.length;
        if (frameSize > MAX_FRAME || frame.length > 4096) return stop('收到超长数据', false);
        frame.push(part);
        if (end === -1) return;
        let msg;
        try { msg = JSON.parse(decoder.decode(Buffer.concat(frame, frameSize))); }
        catch { return stop('无效的消息格式', false); }
        frame = [];
        frameSize = 0;
        offset = end + 1;
        receive(msg);
      }
    }

    function start() {
      if (state !== 'tls') return;
      try {
        if (socket.alpnProtocol !== ALPN || socket.isSessionReused()) throw new Error();
        peerId = fingerprint(socket.getPeerX509Certificate());
      } catch { return stop('无法验证对方设备证书', false); }
      if (peerId === id) return stop('不能连接本机身份', false);
      if (expectedId && expectedId !== peerId) return stop('设备身份已发生变化，请重新核对', false);
      state = 'hello';
      socket.on('data', onData);
      write({ type: 'hello', name, platform, known: pins.has(peerId) });
    }

    Object.defineProperties(session, {
      peer: { get: () => peer },
      ready: { get: () => state === 'ready' },
      peerId: { get: () => peerId },
    });
    session.approve = (remember = false) => {
      if (state !== 'pair' || localConsent || typeof remember !== 'boolean') return false;
      localConsent = { remember };
      if (!write({ type: 'approve', remember })) return false;
      finishPairing();
      return true;
    };
    session.send = payload => state === 'ready' && object(payload) && write({ type: 'message', payload });
    session.close = reason => stop(typeof reason === 'string' && reason ? reason : '已结束连接');
    sessions.add(session);
    timer = setTimeout(() => stop('连接或配对超时'), timeoutMs);
    socket.setNoDelay(true);
    socket.on('error', () => stop('无法连接或安全连接已中断', false));
    socket.once('close', () => stop('对方已断开连接', false));
    if (incoming) {
      onSession(session, socket.remoteAddress);
      start();
    } else socket.once('secureConnect', start);
    return session;
  }

  return {
    id,
    trusted: () => [...pins.values()],
    forget(peerId) {
      for (const session of sessions) {
        if (session.peerId === peerId) session.close('已撤销设备信任');
      }
      if (!pins.has(peerId)) return false;
      updatePin(peerId, null);
      return true;
    },
    listen({ host, port, allowAddress, onSession }) {
      return new Promise((resolve, reject) => {
        const server = tls.createServer({ ...options, requestCert: true, handshakeTimeout: Math.min(timeoutMs, 10_000) }, socket => {
          if (!allowAddress(socket.remoteAddress)) return socket.destroy();
          makeSession(socket, true, null, onSession);
        });
        server.maxConnections = 8;
        // Drop disallowed sources before allocating a TLS session. Recheck at
        // secureConnection too: the user may disable sharing during a handshake.
        server.prependListener('connection', raw => {
          if (!allowAddress(raw.remoteAddress)) raw.destroy();
        });
        server.once('error', reject);
        server.listen({ host, port }, () => {
          server.removeListener('error', reject);
          resolve(server);
        });
      });
    },
    dial({ host, port, expectedId }) {
      return makeSession(tls.connect({ ...options, host, port }), false, expectedId);
    },
  };
}

module.exports = { makePairing };
