const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const dgram = require('node:dgram');
const discovery = require('../src/main/discovery.cjs');
const {
  allowed,
  beacon,
  prune,
  broadcastAddress,
  sendBroadcastAcross,
  discover,
  PORT,
  TTL,
} = discovery;
const list = [{address:'192.168.5.2',netmask:'255.255.255.0'}];
test('only peers on the local private subnet are dialable',()=>{
  for (const ip of ['127.0.0.1','10.1.1.1','192.168.4.1','192.168.5.0','192.168.5.255','192.168.5.2','192.168.5.02','example.com','::1',null,undefined,'8.8.8.8'])
    assert.equal(allowed(ip,list),false,String(ip));
  assert.ok(allowed('192.168.5.4',list));
});
test('untrusted discovery ignores spoofed addresses, malformed or stale records',()=>{
  const own = 'a'.repeat(64), id='b'.repeat(64);
  const peer = {address:'192.168.5.9'};
  const data = {service:'uni-remote/1',name:'模拟设备',id,platform:'darwin',host:'8.8.8.8',port:PORT};
  const parse = patch => beacon(Buffer.from(JSON.stringify({...data,...patch})),peer,own,list);
  assert.equal(parse({}).host,peer.address);
  for(const patch of [{port:80},{id:own},{id:[]},{name:'a\u202ex'},{platform:'foo'},{service:'bad'}]) assert.equal(parse(patch),undefined);
  assert.equal(beacon(Buffer.from('{'),peer,own,list),undefined);
  const cache=new Map([[id,{time:0}]]);
  assert.equal(prune(cache,TTL),false);
  assert.ok(prune(cache,TTL+1)); assert.equal(cache.size,0);
});
test('broadcastAddress computes subnet directed broadcast and rejects /31, /32, or invalid IPv4', () => {
  assert.equal(broadcastAddress('192.168.0.110', '255.255.255.0'), '192.168.0.255');
  assert.equal(broadcastAddress('172.16.42.7', '255.255.0.0'), '172.16.255.255');
  assert.equal(broadcastAddress('10.20.5.13', '255.255.252.0'), '10.20.7.255');
  assert.equal(broadcastAddress('192.168.1.5', '255.255.255.252'), '192.168.1.7');
  assert.equal(broadcastAddress('192.168.1.4', '255.255.255.254'), null);
  assert.equal(broadcastAddress('192.168.1.4', '255.255.255.255'), null);
  for (const [ip, mask] of [
    ['192.168.0.110', '0.0.0.0'],
    ['192.168.0.110', '255.0.255.0'],
    ['999.168.0.1', '255.255.255.0'],
    ['192.168.0.01', '255.255.255.0'],
    ['::1', '255.255.255.0'],
    ['', '255.255.255.0'],
    [null, '255.255.255.0'],
    ['192.168.0.110', undefined],
    ['192.168.0.110', '255.255.255'],
  ]) {
    assert.equal(broadcastAddress(ip, mask), null, `${ip}/${mask}`);
  }
});

test('sendBroadcastAcross deduplicates, serializes, survives errors, and supports early cancel', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const events = [];
  let doneCalls = 0;
  const fakeSocket = {
    send(packet, port, target, cb) {
      assert.equal(port, PORT);
      assert.equal(packet.toString(), 'beacon');
      if (target === '192.168.99.255') {
        events.push(`throw:${target}`);
        throw new Error('EACCES');
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push(`start:${target}`);
      setImmediate(() => {
        inFlight -= 1;
        events.push(`end:${target}`);
        cb(target === '192.168.97.255' ? new Error('ENETUNREACH') : null);
      });
    },
  };
  await new Promise(resolve => {
    sendBroadcastAcross(
      fakeSocket,
      Buffer.from('beacon'),
      ['192.168.0.255', null, 'bad-ip', '192.168.99.255', '192.168.97.255', '192.168.0.255', '192.168.139.255'],
      PORT,
      () => true,
      () => { doneCalls += 1; resolve(); }
    );
  });
  assert.equal(doneCalls, 1);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(events, [
    'start:192.168.0.255',
    'end:192.168.0.255',
    'throw:192.168.99.255',
    'start:192.168.97.255',
    'end:192.168.97.255',
    'start:192.168.139.255',
    'end:192.168.139.255',
  ]);

  // Empty targets still invoke done cleanly once.
  let emptyDone = 0;
  sendBroadcastAcross(fakeSocket, Buffer.from('beacon'), [], PORT, () => true, () => { emptyDone += 1; });
  assert.equal(emptyDone, 1);

  // Early-cancel via canContinue stops remaining targets and still calls done once.
  const sentBeforeCancel = [];
  let canContinue = true;
  let cancelDone = 0;
  const abortSocket = {
    send(_packet, _port, target, cb) {
      setImmediate(() => {
        sentBeforeCancel.push(target);
        canContinue = false;
        cb(null);
      });
    },
  };
  await new Promise(resolve => {
    sendBroadcastAcross(
      abortSocket,
      Buffer.from('beacon'),
      ['192.168.0.255', '192.168.139.255'],
      PORT,
      () => canContinue,
      () => { cancelDone += 1; resolve(); }
    );
  });
  assert.deepEqual(sentBeforeCancel, ['192.168.0.255']);
  assert.equal(cancelDone, 1);

  // Immediate cancel before first send performs zero sends and still calls done.
  let zeroSent = 0;
  let immediateDone = 0;
  sendBroadcastAcross(
    { send() { zeroSent += 1; } },
    Buffer.from('beacon'),
    ['192.168.0.255'],
    PORT,
    () => false,
    () => { immediateDone += 1; }
  );
  assert.equal(zeroSent, 0);
  assert.equal(immediateDone, 1);
});

test('discover uses pure subnet directed broadcast without legacy multicast calls or targets', async t => {
  assert.equal(discovery.sendMulticastAcross, undefined);
  const source = fs.readFileSync(require.resolve('../src/main/discovery.cjs'), 'utf8');
  assert.doesNotMatch(source, /239\.255\.71\.83|addMembership|setMulticastTTL|setMulticastInterface|sendMulticastAcross/);

  const origNetworkInterfaces = os.networkInterfaces;
  const origCreateSocket = dgram.createSocket;
  const sockets = [];
  t.after(() => {
    os.networkInterfaces = origNetworkInterfaces;
    dgram.createSocket = origCreateSocket;
  });

  os.networkInterfaces = () => ({
    en0: [{ address: '192.168.0.110', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    en1: [{ address: '192.168.0.111', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    utun3: [{ address: '10.9.0.1', netmask: '255.255.255.255', family: 'IPv4', internal: false }],
    utun4: [{ address: '10.9.1.0', netmask: '255.255.255.254', family: 'IPv4', internal: false }],
    bridge100: [{ address: '192.168.139.3', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  });

  let allowSend = true;
  let abortAfterFirstSend = false;

  dgram.createSocket = () => {
    const sock = Object.assign(new EventEmitter(), {
      broadcastCalls: [],
      multicastCalls: [],
      sends: [],
      closed: false,
      bind(port, host, cb) {
        this.bound = { port, host };
        setImmediate(cb);
      },
      setBroadcast(flag) { this.broadcastCalls.push(flag); },
      setMulticastTTL(ttl) { this.multicastCalls.push(['setMulticastTTL', ttl]); },
      addMembership(group, iface) { this.multicastCalls.push(['addMembership', group, iface]); },
      setMulticastInterface(iface) { this.multicastCalls.push(['setMulticastInterface', iface]); },
      send(packet, port, target, cb) {
        setImmediate(() => {
          this.sends.push({ target, port, body: packet.toString() });
          if (abortAfterFirstSend && this.sends.length === 1) {
            allowSend = false;
          }
          cb(null);
        });
      },
      close() { this.closed = true; },
    });
    sockets.push(sock);
    return sock;
  };

  const selfId = 'a'.repeat(64);
  const peerId = 'b'.repeat(64);
  const updates = [];
  const warnings = [];
  const handle = discover({
    identity: { id: selfId, name: 'Local Mac', platform: 'darwin' },
    advertise: () => allowSend,
    update: list => updates.push(list),
    warn: msg => warnings.push(msg),
  });
  t.after(() => handle.close());

  assert.equal(sockets.length, 1);
  const sock = sockets[0];

  // Wait for bind + pure subnet broadcast chain to complete.
  await new Promise(resolve => {
    const check = () => {
      if (sock.sends.length >= 2) return resolve();
      setImmediate(check);
    };
    setImmediate(check);
  });

  assert.deepEqual(sock.bound, { port: PORT, host: '0.0.0.0' });
  assert.deepEqual(sock.broadcastCalls, [true]);
  assert.deepEqual(sock.multicastCalls, []);

  const expectedPacket = JSON.stringify({ id: selfId, name: 'Local Mac', platform: 'darwin', service: 'uni-remote/1', port: PORT });
  // Unique subnet directed broadcasts only (/32 utun3 & /31 utun4 skipped, en0/en1 deduped, zero 239.255.71.83).
  assert.deepEqual(
    sock.sends.map(s => ({ target: s.target, port: s.port })),
    [
      { target: '192.168.0.255', port: PORT },
      { target: '192.168.139.255', port: PORT },
    ]
  );
  for (const s of sock.sends) assert.equal(s.body, expectedPacket);

  // Receiving duplicate peer beacons deduplicates cleanly, and own looped-back broadcast is ignored.
  const peerPacket = Buffer.from(JSON.stringify({
    id: peerId,
    name: 'Mac mini',
    platform: 'darwin',
    service: 'uni-remote/1',
    port: PORT,
  }));
  sock.emit('message', peerPacket, { address: '192.168.0.104', port: PORT });
  sock.emit('message', peerPacket, { address: '192.168.0.104', port: PORT });
  sock.emit('message', Buffer.from(expectedPacket), { address: '192.168.0.110', port: PORT });
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], [{
    id: peerId,
    name: 'Mac mini',
    platform: 'darwin',
    host: '192.168.0.104',
    port: PORT,
  }]);

  // Verify mid-broadcast cancel stops remaining targets AND clears `sending` so a later refresh advertises again.
  sock.sends.length = 0;
  abortAfterFirstSend = true;
  handle.refresh();
  await new Promise(resolve => {
    const check = () => {
      if (!allowSend) return setImmediate(resolve);
      setImmediate(check);
    };
    setImmediate(check);
  });
  assert.deepEqual(sock.sends.map(s => s.target), ['192.168.0.255']);

  sock.sends.length = 0;
  abortAfterFirstSend = false;
  allowSend = true;
  handle.refresh();
  await new Promise(resolve => {
    const check = () => {
      if (sock.sends.length >= 2) return resolve();
      setImmediate(check);
    };
    setImmediate(check);
  });
  assert.deepEqual(sock.sends.map(s => s.target), ['192.168.0.255', '192.168.139.255']);
  assert.equal(warnings.length, 0);

  // Socket error warns, closes old socket, and next refresh recreates a healthy broadcast socket.
  sock.emit('error', new Error('ENETDOWN'));
  assert.equal(sock.closed, true);
  assert.equal(warnings.length, 1);

  handle.refresh();
  assert.equal(sockets.length, 2);
  const recovered = sockets[1];
  await new Promise(resolve => {
    const check = () => {
      if (recovered.sends.length >= 2) return resolve();
      setImmediate(check);
    };
    setImmediate(check);
  });
  assert.deepEqual(recovered.broadcastCalls, [true]);
  assert.deepEqual(recovered.multicastCalls, []);
  assert.deepEqual(recovered.sends.map(s => s.target), ['192.168.0.255', '192.168.139.255']);

  handle.close();
  assert.equal(recovered.closed, true);
});
