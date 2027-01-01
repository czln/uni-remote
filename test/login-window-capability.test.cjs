'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {createRequire}=require('node:module');
const test=require('node:test');
const {createWindowLease}=require('../src/main/login-window-source.cjs');
const {t}=require('../src/shared/i18n-main.mjs');

// Only mock native symbols are ever loaded. Run both bundle layouts even on CI
// platforms where neither Koffi nor the macOS production library is available.
function fixture({packaged=false,available=true,missing,selectStatus=1,extra={}}={}) {
  const filename=require.resolve('../src/main/mac-console.cjs');
  const nativeRequire=createRequire(filename);
  const calls=[],loads=[];
  const symbols={
    ...extra,
    ur_console_flags:()=>7,
    ur_output_state:()=>1,
    ur_layout_permitted:()=>true,
    ur_bare_console:()=>false,
    ur_physically_detached:()=>false,
    ur_console_inventory:()=>{calls.push('inventory');return 31;},
    ur_login_window_supported:()=>available,
    ur_prepare_window:(action,rect)=>{
      calls.push(action);
      if (action===3) return -16;
      rect.writeInt32LE(1280,8);
      rect.writeInt32LE(720,12);
      return selectStatus;
    }
  };
  delete symbols[missing];
  const lib={func(signature){
    const name=signature.match(/((?:ur_|UR)\w+)\(/)?.[1];
    if (!symbols[name]) throw Error('unavailable symbol');
    return symbols[name];
  }};
  const module={exports:{}};
  const resourcesPath=path.resolve('mock.app/Contents/Resources');
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),{
    __dirname:path.dirname(filename),module,Buffer,
    process:{platform:'darwin',arch:'arm64',resourcesPath,argv:[]},
    require(name) {
      if (name==='koffi') return {load(file){loads.push(file);return lib;}};
      if (name==='node:os') return {release:()=>'23.0.0'};
      return nativeRequire(name);
    }
  },{filename});
  return {machine:module.exports.macConsole(packaged),calls,loads,resourcesPath};
}

test('first-login settings require the entire native interface and verify the selected snapshot',async()=>{
  const id='a'.repeat(32);
  const extra={
    URFirstLoginInstallation:()=>id,
    URVerifyFirstLoginPackage:{async(remove,bytes,size,reply){
      assert.equal(size,bytes.length);
      reply(null,bytes.toString()===(remove?'remove':'enable'));
    }},
    URCopyFirstLoginInstallation:{async(out,size,reply){
      assert.equal(size,33);
      out.write(id);
      reply(null,true);
    }}
  };
  for(const missing of Object.keys(extra)) {
    const {machine}=fixture({packaged:true,extra,missing});
    assert.equal(machine.firstLoginInstallation,undefined);
    assert.equal(machine.verifyLoginInstaller,undefined);
    assert.equal(machine.firstLoginInstallationAsync,undefined);
    assert(machine.canHostLogin);
  }
  assert.equal(fixture({extra}).machine.firstLoginInstallation,undefined);
  const {machine}=fixture({packaged:true,extra});
  assert.equal(machine.firstLoginInstallation(),id);
  assert.equal(await machine.firstLoginInstallationAsync(),id);
  for (const action of ['enable','remove']) {
    assert(await machine.verifyLoginInstaller(action,Buffer.from(action)));
    assert(!await machine.verifyLoginInstaller(action,Buffer.from('wrong')));
  }
});

test('an inventory alone never enables login hosting or probes the desktop',async()=>{
  for (const opts of [
    {available:false}, {available:1}, {missing:'ur_login_window_supported'}, {missing:'ur_prepare_window'}
  ]) {
    const {machine,calls}=fixture(opts);
    assert.equal(machine.canHostLogin,false);
    assert.equal(machine.prepareLoginWindow,undefined);
    assert.equal(typeof machine.inventory,'function');
    assert.equal(machine.session().locked,false);
    const lease=createWindowLease({
      authorized:()=>true,prepareLoginWindow:machine.prepareLoginWindow,
      mode:{width:1920,height:1080,fps:60},
      loginOutput:{eligible(){calls.push('eligibility');return false;}}
    });
    await assert.rejects(lease.prepare(),{message:t('main.loginWindowSource.unavailable')});
    assert.equal(lease.bound(),false);
    assert.deepEqual(calls,[]);
  }
  assert.equal(fixture({missing:'ur_console_inventory'}).machine.canHostLogin,false);
});

test('login uses the console library selected at startup in development and in a bundle',async()=>{
  for (const packaged of [false,true]) {
    const {machine,calls,loads,resourcesPath}=fixture({packaged});
    assert.equal(machine.canHostLogin,true);
    assert.deepEqual(calls,[]);
    const lease=createWindowLease({authorized:()=>true,prepareLoginWindow:machine.prepareLoginWindow});
    try {
      const display=await lease.prepare();
      assert.deepEqual(display.bounds,{x:0,y:0,width:1280,height:720});
      assert.equal(lease.bound(),true);
      assert.deepEqual(loads,[packaged
        ? path.join(resourcesPath,'../Frameworks/UniVideo.dylib')
        : path.resolve(__dirname,'../work/native/UniVideo.dylib')]);
      assert.deepEqual(calls,[4]);
    } finally {lease.release();}
    assert.deepEqual(calls,[4,3]);
  }
});

test('unsupported login selection reports the version limit and releases ownership',async()=>{
  const {machine,calls}=fixture({selectStatus:-18});
  const opts={authorized:()=>true,prepareLoginWindow:machine.prepareLoginWindow};
  for(let i=0;i<2;i++) {
    const lease=createWindowLease(opts);
    await assert.rejects(lease.prepare(),{message:t('main.loginWindowSource.unsupportedVersion')});
    assert.equal(lease.bound(),false);
  }
  assert.deepEqual(calls,[4,4]);
});
