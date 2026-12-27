'use strict';

const { EventEmitter } = require('node:events');
const { createHash, createPrivateKey, randomUUID, X509Certificate } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const selfsigned = require('selfsigned');

const {mediaTransport,VIDEO_ALPN} = require('./media-tls.cjs');
const ALPN = 'uni-remote/1';
const DIRECT_MEDIA_EXPORTER = 'EXPORTER-UniRemote-DirectMedia-v1';
const MAX_FRAME = 256 * 1024;
const platformSupported = value => value === 'darwin' || value === 'win32';
const ID = /^[0-9a-f]{64}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function normalizeIPv4(address) {
  if (typeof address !== 'string') return null;
  const raw = /^::ffff:/i.test(address) ? address.slice(7) : address;
  return net.isIPv4(raw) ? raw : null;
}

function isPrivateIPv4(address) {
  return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|169\.254\.)/.test(address);
}

function directAddresses(localRaw, remoteRaw) {
  const localAddress = normalizeIPv4(localRaw);
  const remoteAddress = normalizeIPv4(remoteRaw);
  if (!localAddress || !remoteAddress) return null;
  const bothPrivate = isPrivateIPv4(localAddress) && isPrivateIPv4(remoteAddress);
  const bothLoopback = localAddress === '127.0.0.1' && remoteAddress === '127.0.0.1';
  if (!bothPrivate && !bothLoopback) return null;
  return { localAddress, remoteAddress };
}

function extractP256DirectIdentity(certPem, keyPem) {
  let cert, jwk;
  try {
    cert = new X509Certificate(certPem);
    if (cert.publicKey.asymmetricKeyType !== 'ec' ||
        cert.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      return null;
    }
    const priv = createPrivateKey(keyPem);
    if (priv.asymmetricKeyType !== 'ec') return null;
    jwk = priv.export({ format: 'jwk' });
  } catch {
    return null;
  }
  if (jwk?.kty !== 'EC' || jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || typeof jwk.d !== 'string') {
    return null;
  }
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  const d = Buffer.from(jwk.d, 'base64url');
  try {
    if (x.length !== 32 || y.length !== 32 || d.length !== 32 || !d.some(b => b !== 0)) {
      return null;
    }
    const rawKey = Buffer.alloc(97);
    rawKey[0] = 0x04;
    x.copy(rawKey, 1);
    y.copy(rawKey, 33);
    d.copy(rawKey, 65);
    return { certDer: Buffer.from(cert.raw), rawKey };
  } finally {
    x.fill(0);
    y.fill(0);
    d.fill(0);
  }
}

// Local-only explanations. Socket messages contain endpoints and can include
// TLS data. Never forward them, and don't infer the peer's lock or trust state.
function dialFailure(code, platform) {
  switch (code) {
    case 'ECONNREFUSED':
      return '对方拒绝了连接。请核对端口，并确认对方已开启「允许被控」。';
    case 'ETIMEDOUT':
      return '连接超时。请核对地址，确认对方已唤醒且与你在同一局域网。';
    case 'EACCES': case 'EPERM': case 'EHOSTUNREACH': case 'ENETUNREACH': case 'EHOSTDOWN':
      return (platform==='darwin'
        ? '无法访问目标。请检查网络，并在本机「隐私与安全性 → 本地网络」中确认已允许 Uni Remote。'
        : '无法访问目标。请检查局域网连接及防火墙设置。') + '（'+code+'）';
    case 'ECONNRESET':
      return '连接在建立时被重置。请核对对方地址与端口，再重新连接。';
    default:
      return '未能建立网络连接。请检查目标地址、端口和本机网络设置。';
  }
}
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
    throw Error('设备身份或信任记录无法读取，请检查数据文件及访问权限。');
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
  return verifyIdentity(credentials);
}

function verifyIdentity({ cert, key }) {
  const certificate = new X509Certificate(cert);
  if (!certificate.checkPrivateKey(createPrivateKey(key))) throw new Error('本机身份文件不匹配');
  return { cert, key, id: fingerprint(certificate) };
}

const PROFILE_ERROR='无法核实已有主控资料，请重新选择原来的配对资料。';
const PROFILE_ONLY='这些主控资料只能连接双方已记住的设备。';

// A local selection supplies a single, read-only snapshot. Do not open its
// directory as an ordinary profile, even when validation or a later check fails.
function readOnlyViewer(options) {
  if (!Object.hasOwn(options,'viewerProfile')) return null;
  try {
    const profile=options.viewerProfile;
    if (!object(profile) || typeof profile.valid!=='function') throw Error();
    const verify=profile.valid;
    let stale=false;
    function valid() {
      if (!stale) {
        try { stale=verify()!==true; } catch { stale=true; }
      }
      return !stale;
    }
    if (!valid()) throw Error();
    const {credentials,saved}=profile;
    const record=(item,...fields)=>object(item) && Object.keys(item).length===fields.length &&
      fields.every(field=>Object.hasOwn(item,field));
    if (!record(credentials,'cert','key') || typeof credentials.cert!=='string' || typeof credentials.key!=='string' ||
        !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(credentials.cert) ||
        !/^-----BEGIN ((?:EC |RSA )?PRIVATE KEY)-----\r?\n[A-Za-z0-9+/=\r\n]+-----END \1-----\s*$/.test(credentials.key))
      throw Error();
    const local=verifyIdentity(credentials);
    if (!record(saved,'owner','peers') || saved.owner!==local.id ||
        !Array.isArray(saved.peers) || !saved.peers.length) throw Error();
    const pins=new Map();
    for (const p of saved.peers) {
      if (!record(p,'id','name','platform') || typeof p.id!=='string' || !ID.test(p.id) ||
          p.id===local.id || pins.has(p.id) || !label(p.name) || !platformSupported(p.platform)) throw Error();
      pins.set(p.id,Object.freeze({id:p.id,name:p.name,platform:p.platform}));
    }
    if (!valid()) throw Error();
    return {local,pins,valid};
  } catch { throw Error(PROFILE_ERROR); }
}

async function makePairing(config) {
  const { dir, name, platform = process.platform, timeoutMs = 60_000,
    heartbeatMs = 3000, nativeVideo = false, nativeAudio = false, nativeHdr = false, independentDisplay = false, lockScreen = false, displayHints = false }=config;
  if (!label(name) || !platformSupported(platform)) throw new Error('本机名称或平台无效');
  const viewer=readOnlyViewer(config);
  if (!viewer) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Native key decoders and JSON parsers can include fragments of their
  // input in error text. Never forward that text to a startup dialog.
  let localIdentity;
  try {localIdentity=viewer ? viewer.local : await identity(dir);} catch {
    throw Error('无法核实本机设备身份，请检查身份文件、系统时间和访问权限。');
  }
  const { cert, key, id }=localIdentity;
  const trustFile = viewer ? null : path.join(dir, 'trusted.json');
  const saved = viewer ? null : read(trustFile);
  const sessions = new Set();
  const pins = viewer ? viewer.pins : new Map();
  // A new local identity must not inherit the previous identity's peer approvals.
  if (saved?.owner === id && Array.isArray(saved.peers)) {
    for (const peer of saved.peers) {
      if (object(peer) && ID.test(peer.id) && label(peer.name) && platformSupported(peer.platform)) {
        pins.set(peer.id, Object.freeze({ id: peer.id, name: peer.name, platform: peer.platform }));
      }
    }
  }

  function updatePin(peerId, peer) {
    if (viewer) throw Error(PROFILE_ONLY);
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

  const media = platformSupported(platform) && nativeVideo ? mediaTransport(options,certificate=>{
    if (viewer && !viewer.valid()) throw Error(PROFILE_ERROR);
    return fingerprint(certificate);
  }) : null;

  const offersDisplay = platformSupported(platform) && !!media && independentDisplay === true;
  const offersAudio = platformSupported(platform) && !!media && nativeAudio === true;
  const offersHdr = platformSupported(platform) && !!media && nativeHdr === true;
  const offersLogin = platform === 'darwin' && !!media && lockScreen === true;

  function makeSession(socket,{incoming,expectedId,onSession,isLocked,lockedAtStart=false,host,port}) {
    const session = new EventEmitter();
    let state = 'tls';
    let peer = null, peerId, negotiated=false, pinnedAtStart=false;
    let display=false, audio=false, hdr=false, desktopState=false, near4k=false, canSuggest=false, login=false, trustedReconnect=false, loginRequired=false, firstLogin=false;
    let connected=incoming, connectionRefused=false, qosChecked=false;
    let localConsent, remoteConsent, timer, heartbeat, pendingPing;
    let frame = [], frameSize = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });

    function applyControlQos() {
      if (qosChecked || typeof config.classifyControl !== 'function' || socket.destroyed) return;
      const fd = socket._handle?.fd;
      if (!Number.isInteger(fd) || fd < 0) return;
      qosChecked = true;
      try { config.classifyControl(fd); } catch {}
    }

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

    // A change of console mode invalidates the handshake. Never turn a
    // pending desktop pairing into a lock-screen connection or vice versa.
    function sameConsole() {
      if (!incoming) return true;
      try { return isLocked() === lockedAtStart; } catch { return false; }
    }

    function sendHello() {
      if (viewer && !viewer.valid()) { stop(PROFILE_ERROR,false); return false; }
      if (!sameConsole()) { stop('系统状态已更改，请重新连接。',false); return false; }
      return write({ type: 'hello', name, platform, known: pinnedAtStart,
        video:media ? VIDEO_ALPN : undefined,
        // Older first-login services require the viewer hello's exact fields.
        // The new resolution is a host capability, independent of virtual mode.
        ...(incoming && media && {near4k:true}),
        ...(incoming && !lockedAtStart && offersAudio && {audio:true}),
        ...(incoming && !lockedAtStart && offersHdr && {hdr:true}),
        ...(incoming && !lockedAtStart && media && platform==='win32' && {desktopState:true}),
        // Only advertise the query to an already pinned login controller.
        // The hello itself never reports a display, resolution or refresh rate.
        ...(incoming && canSuggest && {displayHints:true}),
        ...(offersDisplay && {independentDisplay:true}),
        ...(offersLogin && {lockScreen:true}),
        ...(incoming && lockedAtStart && {loginRequired:true}) });
    }

    function ping() {
      if (state!=='ready') return;
      if (pendingPing !== undefined) {
        if (performance.now() - pendingPing >= heartbeatMs * 3) stop('连接心跳超时', false);
        return;
      }
      if (write({ type: 'ping' })) pendingPing = performance.now();
    }
    // Reuse the authenticated control socket. One outstanding ping and the
    // original liveness deadline apply regardless of the sampling interval.
    session.sampleDesktopRtt=()=>{
      if (state!=='ready' || incoming || !negotiated || loginRequired || firstLogin || heartbeatMs<=137) return;
      clearInterval(heartbeat);
      heartbeat=setInterval(ping,137);
    };
    function authorize() {
      state = 'ready';
      clearTimeout(timer);
      heartbeat = setInterval(ping,heartbeatMs);
      session.emit('ready', peer);
    }

    function finishPairing() {
      if (!localConsent || !remoteConsent || state !== 'pair') return;
      state = 'confirm';
      write({ type: 'confirmed' });
    }

    function receive(msg) {
      if (!object(msg)) return stop('无效数据', false);
      if (state !== 'ready' && !sameConsole()) return stop('系统状态已更改，请重新连接。',false);
      // The pre-login service can describe itself only in its first host
      // hello. Lock support, both existing pins and native mode are checked
      // below before the flag becomes visible to any consumer.
      if (Object.hasOwn(msg,'firstLogin') && (incoming || state!=='hello' || msg.type!=='hello' ||
          msg.firstLogin!==true || msg.loginRequired!==true)) return stop('首次登录标记无效。',false);
      if (msg.type==='message' && object(msg.payload) && Object.hasOwn(msg.payload,'firstLogin'))
        return stop('首次登录标记无效。',false);
      if (msg.type === 'bye') return stop(state === 'ready' ? '对方结束了会话' : '对方拒绝或取消了配对', false);
      if (state === 'hello' && msg.type === 'hello' && label(msg.name) && platformSupported(msg.platform) &&
          typeof msg.known === 'boolean') {
        if (viewer && !viewer.valid()) return stop(PROFILE_ERROR,false);
        const remembered=pinnedAtStart && pins.has(peerId) && msg.known;
        if (viewer && !remembered) return stop(PROFILE_ONLY,false);
        negotiated=!!media && platformSupported(msg.platform) && msg.video===VIDEO_ALPN;
        near4k=!incoming && negotiated && msg.near4k===true;
        display=negotiated && offersDisplay && platformSupported(msg.platform) && msg.independentDisplay===true;
        login=negotiated && offersLogin && msg.platform==='darwin' && msg.lockScreen===true;
        // Only the host can require login. A locked host waits for a matching
        // pinned hello before publishing its name, state or a session object.
        if (msg.loginRequired!==undefined && (incoming || typeof msg.loginRequired!=='boolean')) {
          return stop('会话模式无效',false);
        }
        const requiresLogin=incoming ? lockedAtStart : msg.loginRequired===true;
        if (requiresLogin && (!login || !remembered)) {
          return stop('系统登录需要双方预先记住设备，并支持原生登录。',false);
        }
        trustedReconnect=remembered;
        loginRequired=requiresLogin;
        firstLogin=requiresLogin && !incoming && msg.firstLogin===true;
        audio=!incoming && negotiated && !requiresLogin && msg.audio===true;
        hdr=!incoming && negotiated && !requiresLogin && msg.hdr===true;
        desktopState=!incoming && negotiated && !requiresLogin && msg.desktopState===true;
        canSuggest=!!(display && trustedReconnect && loginRequired && !firstLogin &&
          (incoming ? displayHints===true : near4k && msg.displayHints===true));
        peer = Object.freeze({ id: peerId, name: msg.name, platform: msg.platform });
        if (incoming && lockedAtStart) {
          onSession(session,socket.remoteAddress);
          if (state!=='hello' || !sendHello()) return;
        }
        if (trustedReconnect) return authorize();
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
      applyControlQos();
      try {
        if (socket.alpnProtocol !== ALPN || socket.isSessionReused()) throw new Error();
        peerId = fingerprint(socket.getPeerX509Certificate());
      } catch { return stop('无法验证对方设备证书', false); }
      if (peerId === id) return stop('不能连接本机身份', false);
      if (expectedId && expectedId !== peerId) return stop('设备身份已发生变化，请重新核对', false);
      pinnedAtStart=pins.has(peerId);
      // Manual addresses may have no discovery ID. Verify the actual TLS
      // identity before exposing any application hello or pairing prompt.
      if (viewer && !pinnedAtStart) return stop(PROFILE_ONLY,false);
      if (!sameConsole()) return stop('系统状态已更改，请重新连接。',false);
      if (incoming && lockedAtStart && !(offersLogin && pinnedAtStart)) return stop('无法接入',false);
      state = 'hello';
      socket.on('data', onData);
      if (incoming && lockedAtStart) return;
      if (incoming) onSession(session,socket.remoteAddress);
      if (state==='hello') sendHello();
    }

    Object.defineProperties(session, {
      nativeVideo: { get: () => negotiated },
      nativeAudio: { get: () => audio },
      nativeHdr: { get: () => hdr },
      desktopState: { get: () => desktopState },
      independentDisplay: { get: () => display },
      near4k: { get: () => near4k },
      displayHints: { get: () => canSuggest },
      lockScreen: { get: () => login },
      trustedReconnect: { get: () => trustedReconnect },
      loginRequired: { get: () => loginRequired },
      firstLogin: { get: () => firstLogin },
      connectionRefused: { get: () => connectionRefused },
      peer: { get: () => peer },
      ready: { get: () => state === 'ready' },
      peerId: { get: () => peerId },
    });
    media?.attach(session,socket,incoming);
    if ((incoming || viewer) && media) {
      // The control and media handshakes are separate. A console change
      // between reservation and proof must not expose the previous mode.
      const reserve=session.openVideo;
      const current=viewer ? viewer.valid : sameConsole;
      session.openVideo=use=>typeof use==='function' && current() && reserve(video=>{
        if (!current()) {
          video.destroy();
          return stop(viewer ? PROFILE_ERROR : '系统状态已更改，请重新连接。');
        }
        use(video);
      });
    }
    session.approve = (remember = false) => {
      if (viewer || state !== 'pair' || localConsent || typeof remember !== 'boolean') return false;
      if (!sameConsole()) { stop('系统状态已更改，请重新连接。',false); return false; }
      localConsent = { remember };
      if (!write({ type: 'approve', remember })) return false;
      finishPairing();
      return true;
    };
    session.send = payload => state === 'ready' && object(payload) && write({ type: 'message', payload });
    session.close = reason => stop(typeof reason === 'string' && reason ? reason : '已结束连接');
    session.directMediaMaterial = () => {
      if (state !== 'ready' || loginRequired || firstLogin || !peerId || !ID.test(peerId) || peerId === id) {
        return null;
      }
      if (viewer && !viewer.valid()) return null;
      if (incoming && !sameConsole()) return null;
      if (socket.destroyed || typeof socket.exportKeyingMaterial !== 'function') return null;
      const addresses = directAddresses(socket.localAddress, socket.remoteAddress);
      if (!addresses) return null;
      const identityMaterial = extractP256DirectIdentity(cert, key);
      if (!identityMaterial) return null;
      let proof;
      try {
        proof = socket.exportKeyingMaterial(32, DIRECT_MEDIA_EXPORTER, Buffer.alloc(0));
      } catch {
        identityMaterial.rawKey.fill(0);
        return null;
      }
      if (!Buffer.isBuffer(proof) || proof.length !== 32 || !proof.some(b => b !== 0)) {
        identityMaterial.rawKey.fill(0);
        return null;
      }
      const peerPin = Buffer.from(peerId, 'hex');
      if (peerPin.length !== 32 || !peerPin.some(b => b !== 0)) {
        identityMaterial.rawKey.fill(0);
        proof.fill(0);
        return null;
      }
      return {
        localAddress: addresses.localAddress,
        remoteAddress: addresses.remoteAddress,
        certDer: identityMaterial.certDer,
        rawKey: identityMaterial.rawKey,
        peerPin,
        proof,
      };
    };
    sessions.add(session);
    timer = setTimeout(() => stop(!incoming && !connected ? dialFailure('ETIMEDOUT',platform) : '连接或配对超时'), timeoutMs);
    socket.setNoDelay(true);
    if (incoming) applyControlQos();
    else socket.once('connect',()=>{connected=true;applyControlQos();});
    function disconnected(reason) {
      // A missing hello does not tell us whether the peer is locked. Offer
      // local troubleshooting only after TLS, without signalling back.
      const checkIdentity=!incoming && offersLogin && state==='hello';
      stop(checkIdentity?'对方未回应。请核对当前主控身份，锁屏登录需双方都记住对方。':reason,false);
    }
    socket.on('error',error=>{
      if (state==='closed' || state==='checkingPath') return;
      // Only a TCP refusal before even reaching TLS can indicate that the
      // user's desktop agent has not started yet. Never trust a peer string.
      if (state==='tls' && !connected && error?.code==='ECONNREFUSED' && error.syscall==='connect')
        connectionRefused=true;
      if (!incoming && state==='tls') {
        if (connected) return disconnected('已连到目标端口，但安全连接未建立。请核对端口、两端版本及系统时间。');
        const code=error?.syscall==='connect' ? error.code : null;
        const fallback=dialFailure(code,platform);
        if (!config.localPath || platform!=='darwin' || !['EACCES','EPERM','EHOSTUNREACH','ENETUNREACH','EHOSTDOWN'].includes(code))
          return disconnected(fallback);
        // Only diagnose the failed, user-selected endpoint. No discovery,
        // automatic retries, routing changes, or permission changes.
        state='checkingPath';
        clearTimeout(timer);
        timer=setTimeout(()=>disconnected(fallback),Math.min(1500,timeoutMs));
        Promise.resolve().then(()=>state==='checkingPath' ? config.localPath(host,port) : 0).then(result=>{
          if (state!=='checkingPath') return;
          if (result===2) config.onLocalNetworkDenied?.();
          const reason=result===2 ? 'macOS 阻止了本地网络访问。请在「系统设置 → 隐私与安全性 → 本地网络」允许 Uni Remote 后重试。'
            : result===3 ? '系统要求的 VPN 未连接。请检查本机网络设置后重试。'
            : result===1 ? '本地网络路径可用，但无法连接目标。请检查对方地址和防火墙。' : fallback;
          disconnected(reason);
        }).catch(()=>disconnected(fallback));
        return;
      }
      disconnected('无法连接或安全连接已中断');
    });
    socket.once('close', () => { if (state!=='checkingPath') disconnected('对方已断开连接'); });
    if (incoming) start();
    else socket.once('secureConnect', start);
    return session;
  }

  return {
    id,
    trusted: () => viewer && !viewer.valid() ? [] : [...pins.values()],
    forget(peerId) {
      if (viewer) throw Error(PROFILE_ONLY);
      for (const session of sessions) {
        if (session.peerId === peerId) session.close('已撤销设备信任');
      }
      if (!pins.has(peerId)) return false;
      updatePin(peerId, null);
      return true;
    },
    listen(config) {
      if (viewer) return Promise.reject(Error(PROFILE_ONLY));
      const { host, port, allowAddress, onSession, isLocked = () => false }=config;
      return new Promise((resolve, reject) => {
        const server = tls.createServer({ ...options, ALPNProtocols:media ? [ALPN,VIDEO_ALPN] : [ALPN], requestCert: true, handshakeTimeout: Math.min(timeoutMs, 10_000) }, socket => {
          if (!allowAddress(socket.remoteAddress)) return socket.destroy();
          let locked;
          try { locked=isLocked(); } catch { return socket.destroy(); }
          if (typeof locked!=='boolean') return socket.destroy();
          if (locked) {
            if (!offersLogin || socket.isSessionReused()) return socket.destroy();
            let peerId;
            try { peerId=fingerprint(socket.getPeerX509Certificate()); } catch { return socket.destroy(); }
            if (!pins.has(peerId)) return socket.destroy();
            if (socket.alpnProtocol===VIDEO_ALPN && ![...sessions].some(s =>
              s.ready && s.loginRequired && s.peerId===peerId)) return socket.destroy();
          }
          if (media && socket.alpnProtocol===VIDEO_ALPN) return media.accept(socket);
          makeSession(socket,{incoming:true,onSession,isLocked,lockedAtStart:locked});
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
      if (viewer) {
        if (!viewer.valid()) throw Error(PROFILE_ERROR);
        if (expectedId!==undefined && !pins.has(expectedId)) throw Error(PROFILE_ONLY);
      }
      return makeSession(tls.connect({ ...options, host, port }),{incoming:false,expectedId,host,port});
    },
  };
}

module.exports = { makePairing };
