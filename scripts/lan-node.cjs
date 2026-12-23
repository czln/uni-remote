'use strict';

// One short, interactive test of production TLS and application-message RTT.
// No discovery, screen capture, OS input, saved trust or real device identity.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makePairing } = require('../src/main/pairing.cjs');
const { allowed, interfaces } = require('../src/main/discovery.cjs');

const [role, address, parameter] = process.argv.slice(2);
const loopback = '127.0.0.1';
const count = 40;
let server, session, finished = false;
const deadline = setTimeout(() => finish('测试超时'), 120_000);
const output = packet => process.stdout.write(JSON.stringify(packet) + '\n');

function finish(error, result) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  process.stdin.pause();
  process.stdin.unref?.();
  if (server?.listening) server.close();
  session?.close();
  process.exitCode = error ? 1 : 0;
  output(error ? { event: 'error', message: error } : { event: 'result', count, ...result });
}

function statistics(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const round = value => Number(value.toFixed(3));
  return {
    metric: 'tls_message_rtt',
    minMs: round(sorted[0]),
    medianMs: round((sorted[count / 2 - 1] + sorted[count / 2]) / 2),
    p95Ms: round(sorted[Math.ceil(count * 0.95) - 1]),
    maxMs: round(sorted[count - 1]),
    meanMs: round(values.reduce((a, b) => a + b, 0) / count),
  };
}

function attach(link) {
  if (finished || session) return link.close();
  session = link;
  if (server?.listening) server.close();
  let verified = false;
  link.once('close', reason => finish(reason || '连接中止'));
  link.once('pair', ({ code, peer }) => {
    output({ event: 'pair', code, peerId: peer.id });
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.once('end', () => {
      if (!verified) finish('未收到核对码');
    });
    function check(chunk) {
      input += chunk;
      if (input.length > 10) return finish('核对码格式错误');
      if (!input.includes('\n')) return;
      process.stdin.off('data', check);
      process.stdin.pause();
      if (input !== code + '\n' && input !== code + '\r\n') return finish('配对码不一致');
      verified = true;
      if (!link.approve(false)) finish('配对已失效');
    }
    process.stdin.on('data', check);
  });

  let sentAt, seq = 0;
  const samples = [];
  function send(type) {
    if (!link.send({ type, seq })) finish('消息未发出');
  }
  function probe() {
    if (finished) return;
    sentAt = performance.now();
    send('probe');
  }
  link.once('ready', () => {
    if (!verified) return finish('未完成配对核对');
    output({ event: 'ready' });
    if (role === 'dial') probe();
  });
  link.on('message', message => {
    if (!verified || message.seq !== seq) return finish('收到意外序号');
    if (role === 'serve') {
      if (seq === count && message.type === 'done') {
        send('complete');
        return finish(null, { metric: 'probes_echoed' });
      }
      if (seq >= count || message.type !== 'probe') return finish('测试消息无效');
      send('echo');
      seq++;
      return;
    }
    if (seq === count && message.type === 'complete') return finish(null, statistics(samples));
    if (seq >= count || message.type !== 'echo' || sentAt === undefined) return finish('回传消息无效');
    samples.push(performance.now() - sentAt);
    sentAt = undefined;
    seq++;
    if (seq === count) send('done');
    else setTimeout(probe, 8);
  });
}

async function main() {
  if (process.argv.length !== 5 || !['serve', 'dial'].includes(role)) {
    throw Error('用法：serve 本机IP 对端IP，或 dial 对端IP 端口');
  }
  if (role === 'serve') {
    const local = interfaces().filter(i => i.address === address);
    if (!(address === loopback && parameter === loopback) && !allowed(parameter, local)) {
      throw Error('服务端须绑定指定局域网地址，并指定同网段对端');
    }
  } else if ((address !== loopback && !allowed(address)) || !/^\d{4,5}$/.test(parameter) ||
             Number(parameter) < 1024 || Number(parameter) > 65535) {
    throw Error('请指定局域网地址和有效的测试端口');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-lan-check-'));
  let pairing;
  try {
    pairing = await makePairing({ dir, name: 'Uni Remote test ' + role, timeoutMs: 90_000 });
  } finally {
    // makePairing holds the transient identity in memory. Never remember this peer.
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (finished) return;
  if (role === 'dial') return attach(pairing.dial({ host: address, port: Number(parameter) }));
  server = await pairing.listen({
    host: address, port: 0, allowAddress: ip => !finished && !session && ip === parameter, onSession: attach,
  });
  if (finished) return server.close();
  server.on('error', error => finish(error.message));
  output({ event: 'listening', port: server.address().port, host: address });
}

process.once('SIGINT', () => finish('已取消'));
process.once('SIGTERM', () => finish('已取消'));
process.stdin.on('error', error => finish(error.message));
main().catch(error => finish(error.message));
