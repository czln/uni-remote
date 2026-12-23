'use strict';
// Read one synthetic datagram from the in-memory native fixture.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const unexpected=()=>{ throw Error('No live adapters or sockets in this test'); };
require('node:dgram').createSocket=unexpected;
require('node:os').networkInterfaces=unexpected;
const {beacon,PORT}=require('../../src/main/discovery.cjs');
const wire=fs.readFileSync(0);
const id='0123456789abcdef'.repeat(4);
const self='a'.repeat(64);
const host='192.168.43.37';
const local=[{address:'192.168.43.12',netmask:'255.255.255.0'}];
assert.match(fs.readFileSync(require.resolve('../../src/main/discovery.cjs'),'utf8'),
  /const GROUP\s*=\s*['"]239\.255\.71\.83['"]/);
assert.equal(PORT,49762);
assert.deepEqual(JSON.parse(wire),{id,platform:'darwin',name:'Mac',port:PORT,service:'uni-remote/1'});
assert.deepEqual(beacon(wire,{address:host},self,local),{id,name:'Mac',platform:'darwin',host,port:PORT});
assert.equal(beacon(wire,{address:host},id,local),undefined);
assert.equal(beacon(wire,{address:'192.168.44.37'},self,local),undefined);
assert.equal(beacon(wire,{address:'192.168.43.255'},self,local),undefined);
console.log('PASS: synthetic Mac announcement, fixed metadata and client LAN validation');
