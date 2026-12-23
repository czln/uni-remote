const test=require('node:test');
const assert=require('node:assert/strict');
const {validSignal}=require('../src/main/session.cjs');
const candidate=host=>({type:'ice',candidate:{sdpMLineIndex:0,
    candidate:'candidate:1 1 udp 12345 '+host+' 51680 typ host generation 0 ufrag foobar network-cost 999'}});
test('ICE only permits local host candidates; no public, relayed or embedded addresses',()=>{
  for(const addr of ['192.168.3.11','10.1.1.4','c860b609-44dd-4778-986e-83ee76de15ae.local'])
    assert.ok(validSignal(candidate(addr),'offer'));
  for(const addr of ['host.example.org','google.local','255.255.255.255','224.0.0.1','198.51.100.5','127.0.0.2','1.1.1.1\n','fe80::1'])
    assert.equal(validSignal(candidate(addr),'offer'),false);
  const relay=candidate('192.168.0.8');
  relay.candidate.candidate=relay.candidate.candidate.replace('typ host','typ relay');
  assert.equal(validSignal(relay,'offer'),false);
  const sdp='v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=fingerprint:sha-256 01\r\n';
  assert.equal(validSignal({type:'offer',sdp:sdp+'a='+candidate('10.0.0.1').candidate.candidate},'offer'),false);
});
