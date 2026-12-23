const test = require('node:test');
const assert = require('node:assert/strict');
const {allowed,beacon,prune,PORT,TTL} = require('../src/main/discovery.cjs');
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
