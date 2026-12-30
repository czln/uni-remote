'use strict';

const { EventEmitter } = require('node:events');
const { createHash, createPrivateKey, randomUUID, X509Certificate } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const selfsigned = require('selfsigned');

const {mediaTransport,VIDEO_ALPN} = require('./media-tls.cjs');
const {t} = require('../shared/i18n-main.mjs');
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
      return t('main.pairing.dialRefused');
    case 'ETIMEDOUT':
      return t('main.pairing.dialTimeout');
    case 'EACCES': case 'EPERM': case 'EHOSTUNREACH': case 'ENETUNREACH': case 'EHOSTDOWN':
      return t(platform==='darwin' ? 'main.pairing.dialUnreachableMac' : 'main.pairing.dialUnreachableOther', { code });
    case 'ECONNRESET':
      return t('main.pairing.dialReset');
    default:
      return t('main.pairing.dialGeneric');
  }
}
const label = value => typeof value === 'string' && value.length <= 128 &&
  value.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value);

function fingerprint(cert) {
  if (!cert || cert.subject !== cert.issuer || !cert.verify(cert.publicKey) ||
      !(Date.parse(cert.validFrom) <= Date.now() && Date.now() <= Date.parse(cert.validTo))) {
    throw new Error(t('main.pairing.invalidCert'));
  }
  return createHash('sha256').update(cert.raw).digest('hex');
}

function read(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw Error(t('main.pairing.unreadableStorage'));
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
  if (!certificate.checkPrivateKey(createPrivateKey(key))) throw new Error(t('main.pairing.keyMismatch'));
  return { cert, key, id: fingerprint(certificate) };
}

const profileError = () => t('main.pairing.profileError');
const profileOnly = () => t('main.pairing.profileOnly');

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
  } catch { throw Error(profileError()); }
}

// Names are display metadata. Only the complete certificate fingerprint can
// select a peer. Never import approvals belonging to another local identity.
function savedPins(saved, owner) {
  const result = new Map();
  if (saved?.owner !== owner || !Array.isArray(saved.peers)) return result;
  const conflicts = new Set();
  for (const peer of saved.peers) {
    if (!object(peer) || typeof peer.id !== 'string' || !ID.test(peer.id) || peer.id === owner ||
        !label(peer.name) || !platformSupported(peer.platform) || conflicts.has(peer.id)) continue;
    if (result.has(peer.id) && result.get(peer.id).platform !== peer.platform) {
      result.delete(peer.id);
      conflicts.add(peer.id);
      continue;
    }
    result.set(peer.id, Object.freeze({ id: peer.id, name: peer.name, platform: peer.platform }));
  }
  return result;
}

async function makePairing(config) {
  const { dir, name, platform = process.platform, timeoutMs = 60_000,
    heartbeatMs = 3000, nativeVideo = false, nativeAudio = false, nativeHdr = false,
    independentDisplay = false, viewerIndependentDisplay = independentDisplay,
    lockScreen = false, displayHints = false }=config;
  if (!label(name) || !platformSupported(platform)) throw new Error(t('main.pairing.invalidNameOrPlatform'));
  const viewer=readOnlyViewer(config);
  if (!viewer) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Native key decoders and JSON parsers can include fragments of their
  // input in error text. Never forward that text to a startup dialog.
  let localIdentity;
  try {localIdentity=viewer ? viewer.local : await identity(dir);} catch {
    throw Error(t('main.pairing.identityUnverified'));
  }
  const { cert, key, id }=localIdentity;
  const trustFile = viewer ? null : path.join(dir, 'trusted.json');
  const sessions = new Set();
  // Only the interactive Windows client supplies this callback. The SYSTEM
  // host must never read a user's outbound-only approvals.
  const serviceTrust = !viewer && platform === 'win32' && typeof config.serviceTrust === 'function'
    ? config.serviceTrust : null;
  const viewerFile = serviceTrust && path.join(dir, 'viewer-trusted.json');
  const viewerPins = viewerFile ? savedPins(read(viewerFile), id) : new Map();
  const revoked = new Set();
  let pins = viewer ? viewer.pins : serviceTrust ? null : savedPins(read(trustFile), id);
  function localPins() {
    // While the service owns sharing, the local copy may predate a revocation.
    return pins ??= savedPins(read(trustFile), id);
  }

  function serviceSnapshot() {
    if (!serviceTrust) return null;
    try {
      const status = serviceTrust();
      if (status === null) return null;
      if (object(status) && typeof status.id === 'string' && ID.test(status.id) && Array.isArray(status.trusted)) {
        const trusted = savedPins({ owner: status.id, peers: status.trusted }, status.id);
        if (status.id === id) {
          for (const peerId of revoked) if (!trusted.has(peerId)) revoked.delete(peerId);
        }
        const usable = status.viewerLeaseSupported === true && status.viewerReserved === true &&
          status.viewerOwner === true && !status.session && !status.pairing;
        return { id: status.id, trusted, usable };
      }
    } catch {}
    // An unavailable service snapshot is distinct from an inactive service.
    return { id: '', trusted: new Map(), usable: false };
  }

  function viewerTrusted() {
    if (viewer && !viewer.valid()) return [];
    const service = serviceSnapshot();
    const visible = new Map(service ? service.trusted : localPins());
    for (const [peerId, peer] of viewerPins) {
      if (!visible.has(peerId)) visible.set(peerId, { ...peer, viewerOnly: true });
    }
    return [...visible.values()];
  }

  function updatePin(peerId, peer, viewerOnly = false) {
    if (viewer) throw Error(profileOnly());
    const current = viewerOnly ? viewerPins : localPins();
    const next = new Map(current);
    if (peer) next.set(peerId, peer);
    else {
      // Revocation must take effect in memory even if local storage has failed.
      current.delete(peerId);
      next.delete(peerId);
    }
    save(viewerOnly ? viewerFile : trustFile, { owner: id, peers: [...next.values()] });
    if (peer) current.set(peerId, peer);
  }

  // No external CA or hostnames. TLS proves possession of both private keys.
  // Identity is authenticated by certificate pins or a joint exporter-code check.
  const options = {
    cert, key, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
    ALPNProtocols: [ALPN], rejectUnauthorized: false,
  };

  const media = platformSupported(platform) && nativeVideo ? mediaTransport(options,certificate=>{
    if (viewer && !viewer.valid()) throw Error(profileError());
    return fingerprint(certificate);
  }) : null;

  const offersAudio = platformSupported(platform) && !!media && nativeAudio === true;
  const offersHdr = platformSupported(platform) && !!media && nativeHdr === true;
  // Only the installed SYSTEM service has a Windows login source.
  // A viewer-only grant must never become authorization for incoming control.
  const offersLogin = !!media && lockScreen === true &&
    (platform === 'darwin' || (!viewer && config.winLoginViewer === true));
  const windowsHost = !!media && !viewer && platform==='win32' && lockScreen===true &&
    config.hostLockScreen===true && config.winLoginHost===true;
  const hostsLogin = windowsHost || (platform === 'darwin' && offersLogin && config.hostLockScreen !== false);

  function pinFor(peerId, incoming, service) {
    if (incoming || !serviceTrust) return localPins().get(peerId);
    const standard = service
      ? service.id === id && !revoked.has(peerId) && service.trusted.get(peerId)
      : localPins().get(peerId);
    const outbound = viewerPins.get(peerId);
    if (standard && outbound && standard.platform !== outbound.platform) return undefined;
    return standard || outbound;
  }

  // Re-evaluate the same directional approval used for TLS. The combined
  // list shown by the GUI can also contain service-only or stale approvals.
  function trustedLoginPeer(peerId, role, expectedPlatform) {
    if (typeof peerId !== 'string' || !ID.test(peerId) || peerId === id) return false;
    try {
      if (role === 'host') {
        const pin=localPins().get(peerId);
        return !viewer && hostsLogin && !!pin && (!expectedPlatform || pin.platform===expectedPlatform);
      }
      if (role !== 'viewer' || !offersLogin || (viewer && !viewer.valid())) return false;
      const service = serviceSnapshot();
      if (service && (!service.usable || service.id === peerId)) return false;
      const platform=pinFor(peerId,false,service)?.platform;
      return platformSupported(platform) && platform===(expectedPlatform??'darwin');
    } catch { return false; }
  }

  function makeSession(socket,{incoming,expectedId,onSession,isLocked,lockedAtStart=false,host,port,serviceId}) {
    // The host creates the virtual display. A viewer can request one even
    // when its own machine has no virtual display driver.
    const offersDisplay = !!media && (incoming ? independentDisplay : viewerIndependentDisplay) === true;
    const loginCapable = incoming ? hostsLogin : offersLogin;
    const session = new EventEmitter();
    let state = 'tls';
    let service = null;
    let peer = null, peerId, negotiated=false, pinnedAtStart=false;
    let display=false, audio=false, hdr=false, desktopState=false, near4k=false, canSuggest=false, login=false, trustedReconnect=false, loginRequired=false, firstLogin=false;
    let displayRecovery=false, mediaEpoch=Buffer.alloc(0);
    let unlockContinuation=false, unlockToken, continued=false, lockedCapture, lockedMediaOpened=false;
    let connected=incoming, connectionRefused=false, connectUnavailable=false, qosChecked=false;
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
        stop(t('main.pairing.networkCongested'), false);
        return false;
      }
      socket.write(line + '\n');
      return true;
    }

    function activePin() {
      return pinFor(peerId, incoming, service);
    }

    // A console, service identity or lease change invalidates the handshake.
    // In particular, never convert an outgoing approval into hosting rights
    // when the service stops while a pairing dialog is open.
    function sameConsole() {
      if (serviceTrust) {
        service = serviceSnapshot();
        if (service?.id !== serviceId || (service && !service.usable)) return false;
        if (trustedReconnect && activePin()?.platform !== peer?.platform) return false;
      }
      if (!incoming) return true;
      try {
        return isLocked()===lockedAtStart && (!continued || config.ownsDesktop()===true);
      } catch { return false; }
    }

    function sendHello() {
      if (viewer && !viewer.valid()) { stop(profileError(),false); return false; }
      if (!sameConsole()) { stop(t('main.pairing.systemStateChanged'),false); return false; }
      return write({ type: 'hello', name, platform, known: pinnedAtStart,
        video:media ? VIDEO_ALPN : undefined,
        // Older first-login services require the viewer hello's exact fields.
        // The new resolution is a host capability, independent of virtual mode.
        ...(incoming && media && {near4k:true}),
        ...(incoming && !lockedAtStart && media && config.displayRecovery===true && {displayRecovery:true}),
        ...(incoming && !lockedAtStart && offersAudio && {audio:true}),
        ...(incoming && !lockedAtStart && offersHdr && {hdr:true}),
        ...(incoming && !lockedAtStart && media && platform==='win32' && {desktopState:true}),
        // Only advertise the query to an already pinned login controller.
        // The hello itself never reports a display, resolution or refresh rate.
        ...(incoming && canSuggest && {displayHints:true}),
        ...(offersDisplay && {independentDisplay:true}),
        ...(loginCapable && (platform==='darwin' || (pinnedAtStart && (incoming || activePin()?.platform==='darwin'))) &&
          {lockScreen:true}),
        ...(!incoming && loginCapable && platform==='win32' && pinnedAtStart &&
          activePin()?.platform==='win32' && {windowsLoginViewer:true}),
        ...(incoming && lockedAtStart && windowsHost && {windowsLock:true}),
        // Only the locked host advertises this. In particular, keep the
        // viewer hello compatible with the strict system login service.
        ...(incoming && unlockContinuation && {unlockContinuation:true}),
        ...(incoming && lockedCapture && {lockedCapture}),
        ...(incoming && lockedAtStart && {loginRequired:true}) });
    }

    function ping() {
      if (state!=='ready') return;
      if (serviceTrust && !sameConsole()) return stop(t('main.pairing.systemStateChanged'),false);
      if (pendingPing !== undefined) {
        if (performance.now() - pendingPing >= heartbeatMs * 3) stop(t('main.pairing.heartbeatTimeout'), false);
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
      if (!object(msg)) return stop(t('main.pairing.invalidData'), false);
      if ((state !== 'ready' || (serviceTrust && loginRequired)) && !sameConsole())
        return stop(t('main.pairing.systemStateChanged'),false);
      // The pre-login service can describe itself only in its first host
      // hello. Lock support, both existing pins and native mode are checked
      // below before the flag becomes visible to any consumer.
      if (Object.hasOwn(msg,'firstLogin') && (!offersLogin || msg.platform!=='darwin' || incoming || state!=='hello' || msg.type!=='hello' ||
          msg.firstLogin!==true || msg.loginRequired!==true)) return stop(t('main.pairing.invalidFirstLoginFlag'),false);
      if (msg.type==='message' && object(msg.payload) && Object.hasOwn(msg.payload,'firstLogin'))
        return stop(t('main.pairing.invalidFirstLoginFlag'),false);
      if (msg.type === 'bye') return stop(state === 'ready' ? t('main.pairing.peerEndedSession') : t('main.pairing.peerRejectedPair'), false);
      if (state === 'hello' && msg.type === 'hello' && label(msg.name) && platformSupported(msg.platform) &&
          typeof msg.known === 'boolean') {
        if (viewer && !viewer.valid()) return stop(profileError(),false);
        const pin = pinnedAtStart && activePin();
        if (serviceTrust && pin && pin.platform !== msg.platform) return stop(t('main.pairing.identityChanged'),false);
        const remembered=!!pin && msg.known;
        if (viewer && !remembered) return stop(profileOnly(),false);
        negotiated=!!media && platformSupported(msg.platform) && msg.video===VIDEO_ALPN;
        near4k=!incoming && negotiated && msg.near4k===true;
        display=negotiated && offersDisplay && platformSupported(msg.platform) && msg.independentDisplay===true;
        if (Object.hasOwn(msg,'windowsLock') && (incoming || msg.windowsLock!==true ||
            msg.platform!=='win32' || msg.loginRequired!==true || msg.firstLogin!==undefined))
          return stop(t('main.pairing.invalidSessionMode'),false);
        const sourceIsSupported=incoming ? hostsLogin : msg.platform==='darwin' || msg.windowsLock===true;
        const remoteLogin=msg.lockScreen===true || (incoming && windowsHost && msg.platform==='win32' &&
          msg.windowsLoginViewer===true && remembered && pin.platform==='win32');
        login=negotiated && loginCapable && remoteLogin && sourceIsSupported &&
          ((platform==='darwin' && msg.platform==='darwin') || (remembered && pin.platform===msg.platform));
        // Only the host can require login. A locked host waits for a matching
        // pinned hello before publishing its name, state or a session object.
        if (msg.loginRequired!==undefined && (incoming || typeof msg.loginRequired!=='boolean')) {
          return stop(t('main.pairing.invalidSessionMode'),false);
        }
        const requiresLogin=incoming ? lockedAtStart : msg.loginRequired===true;
        if (requiresLogin && (!login || !remembered || pin.platform!==msg.platform)) {
          return stop(t('main.pairing.loginNeedsTrust'),false);
        }
        displayRecovery=!!(config.displayRecovery===true && negotiated && !requiresLogin && (incoming || msg.displayRecovery===true));
        trustedReconnect=remembered;
        loginRequired=requiresLogin;
        firstLogin=requiresLogin && !incoming && msg.firstLogin===true;
        unlockContinuation=requiresLogin && !firstLogin && !serviceTrust && config.unlockContinuation===true &&
          platform==='darwin' && msg.platform==='darwin' &&
          (incoming ? typeof config.ownsDesktop==='function' : msg.unlockContinuation===true);
        if (unlockContinuation && config.lockedCapture===true) {
          // A host can advertise its own display route. No display ID or
          // window identifier can be requested by the controller.
          const route=incoming ? config.captureRoute?.() : msg.lockedCapture;
          if (route==='primary' || (display && route==='headless')) lockedCapture=route;
        }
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
          const viewerOnly = !incoming && (!!service || (viewerPins.has(peerId) && !localPins().has(peerId)));
          try { updatePin(peerId, peer, viewerOnly); } catch { return stop(t('main.pairing.saveTrustFailed')); }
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
      stop(t('main.pairing.unexpectedAuthState'), false);
    }

    // Newline-delimited UTF-8 JSON. Limit the partial frame before parsing, including
    // when it is split across many TLS records or coalesced with the next frame.
    function onData(chunk) {
      let offset = 0;
      while (offset < chunk.length && state !== 'closed') {
        const end = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, end === -1 ? chunk.length : end);
        frameSize += part.length;
        if (frameSize > MAX_FRAME || frame.length > 4096) return stop(t('main.pairing.oversizedFrame'), false);
        frame.push(part);
        if (end === -1) return;
        let msg;
        try { msg = JSON.parse(decoder.decode(Buffer.concat(frame, frameSize))); }
        catch { return stop(t('main.pairing.invalidMessageFormat'), false); }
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
      } catch { return stop(t('main.pairing.peerCertFailed'), false); }
      if (peerId === id || peerId === serviceId) return stop(t('main.pairing.cannotConnectSelf'), false);
      if (expectedId && expectedId !== peerId) return stop(t('main.pairing.identityChanged'), false);
      if (!sameConsole()) return stop(t('main.pairing.systemStateChanged'),false);
      pinnedAtStart=!!activePin();
      // Manual addresses may have no discovery ID. Verify the actual TLS
      // identity before exposing any application hello or pairing prompt.
      if (viewer && !pinnedAtStart) return stop(profileOnly(),false);
      if (incoming && lockedAtStart && !(hostsLogin && pinnedAtStart)) return stop(t('main.pairing.cannotAccept'),false);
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
      displayRecovery: { get: () => displayRecovery },
      lockScreen: { get: () => login },
      trustedReconnect: { get: () => trustedReconnect },
      loginRequired: { get: () => loginRequired },
      unlockContinuation: { get: () => unlockContinuation },
      lockedCapture: { get: () => loginRequired && unlockContinuation ? lockedCapture : undefined },
      firstLogin: { get: () => firstLogin },
      windowsLock: { get: () => loginRequired && (incoming ? windowsHost : peer?.platform==='win32') },
      connectionRefused: { get: () => connectionRefused },
      connectUnavailable: { get: () => connectUnavailable },
      peer: { get: () => peer },
      ready: { get: () => state === 'ready' },
      peerId: { get: () => peerId },
    });
    media?.attach(session,socket,incoming);
    if ((incoming || viewer || serviceTrust) && media) {
      // The control and media handshakes are separate. A console change
      // between reservation and proof must not expose the previous mode.
      const reserve=session.openVideo;
      const current=viewer ? viewer.valid : sameConsole;
      session.openVideo=use=>typeof use==='function' && current() && reserve(video=>{
        if (!current()) {
          video.destroy();
          return stop(viewer ? profileError() : t('main.pairing.systemStateChanged'));
        }
        use(video);
      });
    }
    session.approve = (remember = false) => {
      if (viewer || state !== 'pair' || localConsent || typeof remember !== 'boolean') return false;
      if (!sameConsole()) { stop(t('main.pairing.systemStateChanged'),false); return false; }
      localConsent = { remember };
      if (!write({ type: 'approve', remember })) return false;
      finishPairing();
      return true;
    };
    session.send = payload => {
      if (state !== 'ready' || !object(payload)) return false;
      // A service snapshot or GUI pipe may change between heartbeats.
      // Revalidate ownership before sending even the next login event.
      if (serviceTrust && loginRequired && !sameConsole()) {
        stop(t('main.pairing.systemStateChanged'),false);
        return false;
      }
      return write({ type: 'message', payload });
    };
    session.close = reason => stop(typeof reason === 'string' && reason ? reason : t('main.pairing.connectionEnded'));
    // End only the login media lifetime. Both ends recheck the actual TLS
    // peer and the current directional pin. Only the host can establish
    // that this same logged-in account has regained its unlocked desktop.
    function mayContinueUnlock() {
      if (!unlockContinuation || state!=='ready' || !loginRequired || firstLogin ||
          !trustedReconnect || socket.destroyed || !peerId || peer?.id!==peerId ||
          !trustedLoginPeer(peerId,incoming?'host':'viewer','darwin')) return false;
      try { return !incoming || (isLocked()===false && config.ownsDesktop()===true); }
      catch { return false; }
    }
    session.offerUnlockedDesktop=()=>{
      if (!incoming || unlockToken || !mayContinueUnlock()) return null;
      unlockToken=randomUUID();
      return {token:unlockToken,audio:offersAudio,hdr:offersHdr,displayRecovery:config.displayRecovery===true};
    };
    session.beginUnlockEpoch=offer=>{
      if (!mayContinueUnlock() || !object(offer) || Object.keys(offer).length!==4 ||
          typeof offer.token!=='string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(offer.token) ||
          !['audio','hdr','displayRecovery'].every(k=>typeof offer[k]==='boolean') ||
          (incoming && (!unlockToken || offer.token!==unlockToken))) return false;
      // The old stream and its exporter material must not be reusable by
      // the new decoder. Leave a failed transition terminal.
      unlockContinuation=loginRequired=lockedAtStart=canSuggest=false;
      continued=true;
      if (!session.resetDesktopMedia?.(offer.token)) {
        stop(t('main.pairing.systemStateChanged'),false);
        return false;
      }
      mediaEpoch=Buffer.from(offer.token,'ascii');
      displayRecovery=config.displayRecovery===true && offer.displayRecovery;
      audio=!incoming && offer.audio;
      hdr=!incoming && offer.hdr;
      return true;
    };
    session.beginDisplayEpoch = token => {
      if (state!=='ready' || !displayRecovery || loginRequired || firstLogin || !sameConsole() ||
          typeof token!=='string' || !/^[a-f0-9-]{36}$/.test(token) ||
          (viewer && !viewer.valid()) || !session.resetDesktopMedia?.(token)) return false;
      mediaEpoch=Buffer.from(token,'ascii');
      return true;
    };
    const directMaterial = context => {
      if (state !== 'ready' || firstLogin || !peerId || !ID.test(peerId) || peerId === id) {
        return null;
      }
      if (viewer && !viewer.valid()) return null;
      if ((incoming || serviceTrust) && !sameConsole()) return null;
      if (socket.destroyed || typeof socket.exportKeyingMaterial !== 'function') return null;
      const addresses = directAddresses(socket.localAddress, socket.remoteAddress);
      if (!addresses) return null;
      const identityMaterial = extractP256DirectIdentity(cert, key);
      if (!identityMaterial) return null;
      let proof;
      try {
        proof = socket.exportKeyingMaterial(32, DIRECT_MEDIA_EXPORTER, context);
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
    session.directMediaMaterial=()=>loginRequired ? null : directMaterial(mediaEpoch);
    session.lockedMediaMaterial=()=>{
      if (!session.lockedCapture || lockedMediaOpened || !trustedReconnect ||
          !trustedLoginPeer(peerId,incoming?'host':'viewer','darwin')) return null;
      lockedMediaOpened=true;
      return directMaterial(Buffer.from('locked-display-v1','ascii'));
    };
    sessions.add(session);
    timer = setTimeout(() => {
      connectUnavailable=!incoming && !connected && !peerId;
      stop(connectUnavailable ? dialFailure('ETIMEDOUT',platform) : t('main.pairing.connectOrPairTimeout'));
    }, timeoutMs);
    socket.setNoDelay(true);
    if (incoming) applyControlQos();
    else socket.once('connect',()=>{connected=true;applyControlQos();});
    function disconnected(reason) {
      // A missing hello does not tell us whether the peer is locked. Offer
      // local troubleshooting only after TLS, without signalling back.
      const checkIdentity=!incoming && offersLogin && state==='hello';
      stop(checkIdentity?t('main.pairing.noResponseCheckIdentity'):reason,false);
    }
    socket.on('error',error=>{
      if (state==='closed' || state==='checkingPath') return;
      // Only a TCP refusal before even reaching TLS can indicate that the
      // user's desktop agent has not started yet. Never trust a peer string.
      if (state==='tls' && !incoming && !connected && !peerId && error?.syscall==='connect' &&
          ['ETIMEDOUT','EHOSTUNREACH','ENETUNREACH'].includes(error.code)) connectUnavailable=true;
      if (state==='tls' && !connected && error?.code==='ECONNREFUSED' && error.syscall==='connect')
        connectionRefused=true;
      if (!incoming && state==='tls') {
        if (connected) return disconnected(t('main.pairing.tlsHandshakeFailed'));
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
          const reason=result===2 ? t('main.pairing.macLocalNetworkDenied')
            : result===3 ? t('main.pairing.vpnDisconnected')
            : result===1 ? t('main.pairing.localPathBlocked') : fallback;
          disconnected(reason);
        }).catch(()=>disconnected(fallback));
        return;
      }
      disconnected(t('main.pairing.connectOrTlsBroken'));
    });
    socket.once('close', () => { if (state!=='checkingPath') disconnected(t('main.pairing.peerDisconnected')); });
    if (incoming) start();
    else socket.once('secureConnect', start);
    return session;
  }

  return {
    id,
    trusted: () => viewer && !viewer.valid() ? [] : [...localPins().values()],
    trustedLoginPeer,
    viewerTrusted,
    forget(peerId) {
      if (viewer) throw Error(profileOnly());
      const service = serviceSnapshot();
      // The caller must also issue the service's forget RPC. Suppress the
      // old snapshot for outgoing handshakes while that RPC is outstanding.
      let removed = !!service?.trusted.has(peerId);
      if (removed && service.id === id) revoked.add(peerId);
      for (const session of sessions) {
        if (session.peerId === peerId) session.close(t('main.pairing.trustRevoked'));
      }
      let failure;
      for (const viewerOnly of [true, false]) {
        try {
          if (!(viewerOnly ? viewerPins : localPins()).has(peerId)) continue;
          removed = true;
          updatePin(peerId, null, viewerOnly);
        } catch (error) { failure ??= error; }
      }
      if (failure) throw failure;
      return removed;
    },
    listen(config) {
      if (viewer) return Promise.reject(Error(profileOnly()));
      if (serviceSnapshot()) return Promise.reject(Error(t('main.pairing.systemStateChanged')));
      const { host, port, allowAddress, onSession, isLocked = () => false }=config;
      return new Promise((resolve, reject) => {
        localPins();
        const server = tls.createServer({ ...options, ALPNProtocols:media ? [ALPN,VIDEO_ALPN] : [ALPN], requestCert: true, handshakeTimeout: Math.min(timeoutMs, 10_000) }, socket => {
          if (!allowAddress(socket.remoteAddress)) return socket.destroy();
          let locked;
          try { locked=isLocked(); } catch { return socket.destroy(); }
          if (typeof locked!=='boolean') return socket.destroy();
          if (locked) {
            if (!hostsLogin || socket.isSessionReused()) return socket.destroy();
            let peerId;
            try { peerId=fingerprint(socket.getPeerX509Certificate()); } catch { return socket.destroy(); }
            if (!localPins().has(peerId)) return socket.destroy();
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
        if (!viewer.valid()) throw Error(profileError());
        if (expectedId!==undefined && !localPins().has(expectedId)) throw Error(profileOnly());
      }
      const service = serviceSnapshot();
      if (service && !service.usable) throw Error(t('main.pairing.systemStateChanged'));
      if (!service) localPins();
      return makeSession(tls.connect({ ...options, host, port }),{incoming:false,expectedId,host,port,serviceId:service?.id});
    },
  };
}

module.exports = { makePairing };
