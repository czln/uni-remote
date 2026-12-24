'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {timing,observe}=require('../scripts/mac-perf/window-rtt.cjs');

test('anonymous window checks retain relative receive times, handle midnight and ignore malformed or duplicate packets',()=>{
  const host='192.0.2.4';
  const start=new Date(2026,0,1,23,59,59,650);
  const reply=(clock,seq,time,from=host)=>clock+' 64 bytes from '+from+': icmp_seq='+seq+' ttl=64 time='+time+' ms';
  const data=[
    'unrelated message',
    reply('23:59:59.740000',0,'3.650'),
    reply('23:59:59.790000',0,'1.2'),
    reply('23:59:59.900000',1,'=1+1'),
    reply('23:59:59.900000',1,'5001.10'),
    reply('23:59:59.900000',2,'3.2','192.0.2.1'),
    'Request timeout for icmp_seq 1',
    reply('24:00:00.100000',2,'0'),
    reply('00:00:00.100500',3,'70.557'),
    reply('00:00:02.000000',4,'10.02'),
    reply('00:00:00.900000',451,'4.3')
  ].join('\n');
  assert.deepEqual(timing(data,host,start,2000),[[0,'90.000','3.650'],[3,'450.500','70.557']]);
});
test('the optional echo experiment rejects non-LAN endpoints and unbounded durations before creating a process',()=>{
  for(const host of ['127.0.0.1','192.0.2.1','invalid','--help','10.0.0.3 -f','192.168.1.8\n'])
    assert.throws(()=>observe(host,new Date(),12),/Unsupported/);
  for(const seconds of [0,11,12.5,46,'12',Infinity])
    assert.throws(()=>observe('10.0.0.3',new Date(),seconds),/Unsupported/);
});

test('an invalid clock never starts observation or exports a non-finite timestamp',()=>{
  assert.throws(()=>observe('10.0.0.3',new Date(NaN),12),/Unsupported/);
  assert.throws(()=>timing('','10.0.0.3',new Date(NaN),2000),/Unsupported/);
  for (const span of [Infinity,-1,53001,NaN]) {
    assert.throws(()=>timing('','10.0.0.3',new Date(),span),/Unsupported/);
  }
});
