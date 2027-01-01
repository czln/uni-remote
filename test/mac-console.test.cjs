'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {modeMatches}=require('../src/main/mac-console.cjs');

test('macOS virtual displays require the requested backing scale even when pixels match',()=>{
  for (const [width,height] of [[1512,948],[2558,1440],[2560,1600],[3024,1898],[3840,2160]]) {
    const settings={width,height,fps:60};
    for (const scaleFactor of [1,2]) {
      const pointWidth=width/scaleFactor,pointHeight=height/scaleFactor;
      const d={id:3,scaleFactor,bounds:{width:pointWidth,height:pointHeight}};
      const mode={id:3,width,height,pointWidth,pointHeight,hz:60};
      assert.equal(modeMatches(mode,3,d,settings),scaleFactor===(width>=2560?2:1));
    }
  }
});
