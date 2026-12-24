'use strict';
// Exercise the native bridge's role and authentication gates using inert
// stand-ins only. A login viewer has a distinct isolated ABI entry.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../src/main/native-video.cjs'),'utf8');

function launch(role,authentication,legacy=false) {
  const trace=[];
  class Pipe {
    on() {}
    once() {}
    pipe(sink) {return sink;}
    unpipe() {}
    destroy() {}
  }
  const lib={
    func(signature) {
      const name=signature.match(/ur_\w+/)[0];
      if (legacy && ['ur_enable_still_recovery','ur_open_login_viewer'].includes(name)) throw Error('older native library');
      return ()=>{
        trace.push(name);
        return 1;
      };
    }
  };
  const mod={exports:{}};
  const stub=name=>{
    if (name==='node:net') return {Socket:Pipe};
    if (name==='node:os' || name==='node:path') return {};
    if (name==='koffi') return {load:()=>lib};
    throw Error('unexpected dependency');
  };
  vm.runInNewContext(source,{module:mod,require:stub,Buffer,
    setInterval:()=>1,clearInterval(){},clearTimeout(){}});
  const media=mod.exports.loadVideo('fake',{getNativeWindowHandle:()=>Buffer.alloc(8,1)});
  const session=media({role,authentication,displayId:1,socket:new Pipe(),
    format:{width:1920,height:1080,fps:30,codec:'H265',kbps:40000}});
  session.stop();
  return trace;
}

test('only the explicit non-login viewer enables static recovery before start',()=>{
  const desktop=launch('viewer',false);
  assert.deepEqual(desktop,['ur_version','ur_open','ur_enable_still_recovery','ur_start','ur_close']);
  assert.deepEqual(launch('viewer',true),['ur_version','ur_open_login_viewer','ur_start','ur_close']);
  for (const mode of [undefined,null,0]) {
    assert.deepEqual(launch('viewer',mode),['ur_version','ur_open','ur_start','ur_close']);
  }
  assert.deepEqual(launch('host',true),['ur_version','ur_open_login','ur_start','ur_close']);
  assert.deepEqual(launch('host',false),['ur_version','ur_open','ur_start','ur_close']);
});

test('older native libraries remain compatible for ordinary desktops only',()=>{
  for (const role of ['viewer','host']) assert.throws(()=>launch(role,true,true),/隔离的登录视频/);
  assert.deepEqual(launch('viewer',false,true),['ur_version','ur_open','ur_start','ur_close']);
});
