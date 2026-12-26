const test=require('node:test');
const assert=require('node:assert/strict');
test('scaled desktop uses only visible video and releases dragged buttons at edge', async()=>{
  const {mapPoint}=await import('../src/renderer/pointer.mjs');
  const rect={left:12,top:9,width:800,height:800};
  assert.equal(mapPoint(rect,1920,1080,412,24),null);
  assert.deepEqual(mapPoint(rect,1920,1080,412,409),{x:.5,y:.5});
  assert.deepEqual(mapPoint(rect,1920,1080,412,8,true),{x:.5,y:0});
  assert.equal(mapPoint(rect,500,750,15,100),null);
  assert.equal(mapPoint(rect,0,0,12,9),null);
});
