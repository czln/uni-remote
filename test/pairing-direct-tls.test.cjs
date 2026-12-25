'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createHash, createPrivateKey, X509Certificate } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const selfsigned = require('selfsigned');
const { makePairing } = require('../src/main/pairing.cjs');

const host = '127.0.0.1';
const macFeatures = { platform: 'darwin', nativeVideo: true, independentDisplay: true, lockScreen: true };

async function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-pair-direct-'));
  const servers = [], sessions = [];
  t.after(async () => {
    for (const s of sessions) s.close();
    await Promise.all(servers.map(srv => new Promise(resolve => srv.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const node = (folder, name, overrides = {}) =>
    makePairing({ dir: path.join(root, folder), name, ...macFeatures, ...options, ...overrides });

  async function listen(receiver, onSession, isLocked) {
    const server = await receiver.listen({
      host, port: 0, allowAddress: ip => ip === host, isLocked,
      onSession(session) { sessions.push(session); onSession(session); },
    });
    servers.push(server);
    return server.address().port;
  }

  async function connect(from, to, event = 'pair', isLocked) {
    let serverSide;
    const inbound = new Promise(resolve => {
      serverSide = session => session.once(event, value => resolve([session, value]));
    });
    const port = await listen(to, serverSide, isLocked);
    const client = from.dial({ host, port });
    sessions.push(client);
    const [[server], ] = await Promise.all([inbound, once(client, event)]);
    return { client, server };
  }

  async function approve({ client, server }, remember = false) {
    const ready = Promise.all([once(client, 'ready'), once(server, 'ready')]);
    assert.equal(client.approve(remember), true);
    assert.equal(server.approve(remember), true);
    await ready;
  }

  return { root, node, connect, approve, sessions };
}

test('directMediaMaterial exports valid P-256 credentials, matching exporter proof, and fresh rawKey', { timeout: 6000 }, async t => {
  const { node, connect, approve } = await setup(t);
  const a = await node('a', '主控机');
  const b = await node('b', '被控机');
  const pair = await connect(a, b);

  // Must return null before session reaches ready state.
  assert.equal(pair.client.directMediaMaterial(), null);
  assert.equal(pair.server.directMediaMaterial(), null);

  await approve(pair, false);
  const clientMat = pair.client.directMediaMaterial();
  const serverMat = pair.server.directMediaMaterial();
  assert.ok(clientMat);
  assert.ok(serverMat);

  assert.equal(clientMat.localAddress, '127.0.0.1');
  assert.equal(clientMat.remoteAddress, '127.0.0.1');
  assert.equal(serverMat.localAddress, '127.0.0.1');
  assert.equal(serverMat.remoteAddress, '127.0.0.1');

  assert.ok(Buffer.isBuffer(clientMat.certDer) && clientMat.certDer.length > 0);
  assert.ok(Buffer.isBuffer(serverMat.certDer) && serverMat.certDer.length > 0);
  assert.ok(Buffer.isBuffer(clientMat.rawKey) && clientMat.rawKey.length === 97);
  assert.ok(Buffer.isBuffer(serverMat.rawKey) && serverMat.rawKey.length === 97);
  assert.equal(clientMat.rawKey[0], 0x04);
  assert.equal(serverMat.rawKey[0], 0x04);

  // Peer pins match SHA-256 of the peer's DER leaf cert.
  assert.equal(clientMat.peerPin.length, 32);
  assert.equal(serverMat.peerPin.length, 32);
  assert.deepEqual(clientMat.peerPin, createHash('sha256').update(serverMat.certDer).digest());
  assert.deepEqual(serverMat.peerPin, createHash('sha256').update(clientMat.certDer).digest());

  // Both peers derive the exact same nonzero 32-byte TLS exporter proof.
  assert.ok(Buffer.isBuffer(clientMat.proof) && clientMat.proof.length === 32);
  assert.ok(clientMat.proof.some(byte => byte !== 0));
  assert.deepEqual(clientMat.proof, serverMat.proof);

  // Public point in rawKey[1..65] matches local certificate's P-256 public key.
  const clientCert = new X509Certificate(clientMat.certDer);
  const pubJwk = clientCert.publicKey.export({ format: 'jwk' });
  assert.equal(pubJwk.crv, 'P-256');
  assert.deepEqual(clientMat.rawKey.subarray(1, 33), Buffer.from(pubJwk.x, 'base64url'));
  assert.deepEqual(clientMat.rawKey.subarray(33, 65), Buffer.from(pubJwk.y, 'base64url'));

  // Calling .fill(0) on returned rawKey must not corrupt subsequent calls.
  const copy = Buffer.from(clientMat.rawKey);
  clientMat.rawKey.fill(0);
  const again = pair.client.directMediaMaterial();
  assert.ok(again);
  assert.deepEqual(again.rawKey, copy);
  again.rawKey.fill(0);
  serverMat.rawKey.fill(0);
});

test('directMediaMaterial uses distinct exporter label from legacy media-tls and strips ::ffff: IPv4 prefix', { timeout: 6000 }, async t => {
  const { node } = await setup(t);
  const a = await node('a', '主控机');
  const peer = await selfsigned.generate([{ name: 'commonName', value: 'Peer' }], {
    keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
    notBeforeDate: new Date(Date.now() - 86_400_000),
    notAfterDate: new Date(Date.now() + 86_400_000),
  });
  const peerCert = new X509Certificate(peer.cert);
  const exporterCalls = [];
  let fakeSocket;

  t.mock.method(tls, 'connect', () => {
    fakeSocket = Object.assign(new EventEmitter(), {
      alpnProtocol: 'uni-remote/1',
      localAddress: '::ffff:192.168.10.5',
      remoteAddress: '::ffff:192.168.10.22',
      writable: true,
      destroyed: false,
      isSessionReused: () => false,
      getPeerX509Certificate: () => peerCert,
      exportKeyingMaterial(len, label, context) {
        exporterCalls.push({ len, label, contextLen: context?.length });
        return createHash('sha256').update(`${label}:${len}`).digest().subarray(0, len);
      },
      setNoDelay() {},
      write() {},
      end() {},
      destroy() { this.destroyed = true; },
    });
    return fakeSocket;
  });

  const session = a.dial({ host: '192.168.10.22', port: 49762 });
  t.after(() => session.close());
  fakeSocket.emit('connect');
  fakeSocket.emit('secureConnect');
  fakeSocket.emit('data', Buffer.from(JSON.stringify({
    type: 'hello', name: '对端', platform: 'darwin', known: false, video: 'uni-remote/video-2',
  }) + '\n'));
  assert.equal(session.approve(false), true);
  fakeSocket.emit('data', Buffer.from('{"type":"approve","remember":false}\n{"type":"confirmed"}\n'));
  assert.equal(session.ready, true);

  const mat = session.directMediaMaterial();
  assert.ok(mat);
  assert.equal(mat.localAddress, '192.168.10.5');
  assert.equal(mat.remoteAddress, '192.168.10.22');
  const directCall = exporterCalls.find(c => c.label === 'EXPORTER-UniRemote-DirectMedia-v1');
  assert.ok(directCall);
  assert.equal(directCall.len, 32);
  assert.equal(directCall.contextLen, 0);

  const legacyProof = fakeSocket.exportKeyingMaterial(32, 'EXPORTER-UniRemote-Media-v1', Buffer.alloc(0));
  assert.notDeepEqual(mat.proof, legacyProof);
  mat.rawKey.fill(0);

  // Reject non-IPv4, public IPv4, wildcard, mixed loopback/private, zero proof, and missing exporter.
  for (const [localAddress, remoteAddress] of [
    ['::1', '::1'],
    ['fe80::1', 'fe80::2'],
    ['8.8.8.8', '192.168.10.22'],
    ['0.0.0.0', '192.168.10.22'],
    ['127.0.0.1', '192.168.10.22'],
  ]) {
    fakeSocket.localAddress = localAddress;
    fakeSocket.remoteAddress = remoteAddress;
    assert.equal(session.directMediaMaterial(), null);
  }
  fakeSocket.localAddress = '192.168.10.5';
  fakeSocket.remoteAddress = '192.168.10.22';

  const origExport = fakeSocket.exportKeyingMaterial;
  fakeSocket.exportKeyingMaterial = () => Buffer.alloc(32, 0);
  assert.equal(session.directMediaMaterial(), null);
  fakeSocket.exportKeyingMaterial = undefined;
  assert.equal(session.directMediaMaterial(), null);
  fakeSocket.exportKeyingMaterial = origExport;
  const restored = session.directMediaMaterial();
  assert.ok(restored);
  restored.rawKey.fill(0);
});

test('directMediaMaterial rejects login sessions and closed sessions', { timeout: 6000 }, async t => {
  const { node, connect, approve } = await setup(t);
  const a = await node('a', '主控机');
  const b = await node('b', '被控机');

  // Establish mutual trust first so locked reconnect is allowed.
  const first = await connect(a, b);
  await approve(first, true);
  const closed = Promise.all([once(first.client, 'close'), once(first.server, 'close')]);
  first.client.close();
  await closed;

  // Closed desktop session must return null.
  assert.equal(first.client.directMediaMaterial(), null);
  assert.equal(first.server.directMediaMaterial(), null);

  // Locked login session must return null on both viewer and host.
  const locked = await connect(a, b, 'ready', () => true);
  assert.equal(locked.client.loginRequired, true);
  assert.equal(locked.server.loginRequired, true);
  assert.equal(locked.client.directMediaMaterial(), null);
  assert.equal(locked.server.directMediaMaterial(), null);
});

test('directMediaMaterial rejects non-P256 local keys (RSA and EC P-384)', { timeout: 8000 }, async t => {
  const { root, node, connect, approve } = await setup(t);
  const normal = await node('p256', '正常设备');

  // RSA-2048 identity.json
  const rsaDir = path.join(root, 'rsa');
  fs.mkdirSync(rsaDir, { recursive: true });
  const rsaGen = await selfsigned.generate([{ name: 'commonName', value: 'Uni Remote RSA' }], {
    keyType: 'rsa', keySize: 2048, algorithm: 'sha256',
    notBeforeDate: new Date(Date.now() - 86_400_000),
    notAfterDate: new Date(Date.now() + 86_400_000),
  });
  assert.equal(createPrivateKey(rsaGen.private).asymmetricKeyType, 'rsa');
  fs.writeFileSync(path.join(rsaDir, 'identity.json'), JSON.stringify({ cert: rsaGen.cert, key: rsaGen.private }));
  const rsaPeer = await node('rsa', '旧版RSA');
  const rsaPair = await connect(rsaPeer, normal);
  await approve(rsaPair, false);
  assert.equal(rsaPair.client.directMediaMaterial(), null);
  const normalMat = rsaPair.server.directMediaMaterial();
  assert.ok(normalMat);
  normalMat.rawKey.fill(0);
  rsaPair.client.close();

  // EC P-384 identity.json
  const p384Dir = path.join(root, 'p384');
  fs.mkdirSync(p384Dir, { recursive: true });
  const p384Gen = await selfsigned.generate([{ name: 'commonName', value: 'Uni Remote P384' }], {
    keyType: 'ec', curve: 'P-384', algorithm: 'sha256',
    notBeforeDate: new Date(Date.now() - 86_400_000),
    notAfterDate: new Date(Date.now() + 86_400_000),
  });
  const p384Key = createPrivateKey(p384Gen.private);
  assert.equal(p384Key.asymmetricKeyType, 'ec');
  assert.equal(p384Key.export({ format: 'jwk' }).crv, 'P-384');
  fs.writeFileSync(path.join(p384Dir, 'identity.json'), JSON.stringify({ cert: p384Gen.cert, key: p384Gen.private }));
  const p384Peer = await node('p384', '高阶曲线');
  const p384Pair = await connect(p384Peer, normal);
  await approve(p384Pair, false);
  assert.equal(p384Pair.client.directMediaMaterial(), null);
  p384Pair.client.close();
});
