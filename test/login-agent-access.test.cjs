'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createAgentAccess}=require('../src/main/login-agent-access.cjs');

const agent='/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginAgent.app';
const canonical='UR_ACCESS 1 1\n';
const user={getuid:()=>501,geteuid:()=>501,getgid:()=>20,getegid:()=>20};
const stubError=()=>Error('Private launcher diagnostic');
function fixture() {
  const dir=path.resolve('synthetic','ur-agent-access-random');
  const file=path.join(dir,'access');
  const parent={isDirectory:()=>true,uid:501n,mode:0o40700n,ino:7n,dev:3n};
  const node={isFile:()=>true,uid:501n,mode:0o100600n,ino:8n,dev:3n,nlink:1n,size:0n,ctimeNs:1n,mtimeNs:1n};
  const state={installed:true,parent,node,body:canonical,opened:0,closed:0,reads:0,cleaned:[],starts:[]};
  const io={
    realpathSync:{native:()=>path.dirname(dir)},
    mkdtempSync:()=>dir,
    lstatSync:p=>({...((p===dir)?parent:(state.replacement||node))}),
    openSync(...params) {state.opened++;state.openParams=params;return 100;},
    fstatSync:()=>({...node}),
    readSync(fd,data,offset,len,pos) {
      state.reads++;state.readParams=[fd,data.length,offset,len,pos];
      state.afterRead?.(); return Buffer.from(state.body).copy(data);
    },
    closeSync(fd) {state.closed++;state.closedFd=fd;},
    rmSync:(p,opts)=>state.cleaned.push([p,opts]),
    rmdirSync:p=>state.cleaned.push([p])
  };
  const opts={
    io,user,platform:'darwin',installed:()=>state.installed,
    run:(tool,args,options,done)=>{
      state.starts.push({tool,args,options});
      node.size=BigInt(Buffer.byteLength(state.body));
      if (state.onLaunch) state.onLaunch(done);else done(null,'','');
    }
  };
  return {dir,file,opts,state,check:()=>createAgentAccess(opts)()};
}

test('launches only the verified agent through Launch Services, returning just two booleans',async()=>{
  for (const screen of [false,true]) for (const input of [false,true]) {
    const {dir,file,opts,state}=fixture();
    state.body='UR_ACCESS '+Number(screen)+' '+Number(input)+'\n';
    const probe=createAgentAccess(opts);
    assert.deepEqual(await probe({path:'/other.app',args:['--different']}),{screen,input});
    assert.equal(state.starts.length,1);
    const [{tool,args,options}]=state.starts;
    assert.equal(tool,'/usr/bin/open');
    assert.deepEqual(args,['-n','-g','-W','--stdout',file,'--stderr','/dev/null',agent,'--args','--check-access']);
    assert.equal(options.shell,false);
    assert.deepEqual(options.env,{PATH:'/usr/bin:/bin'});
    assert(options.timeout>0 && options.timeout<=6000 && options.maxBuffer<=256);
    const [opened,flags,mode]=state.openParams;
    assert.equal(opened,file);assert.equal(mode,0o600);
    assert(flags & fs.constants.O_EXCL);
    const noLinks=process.platform==='darwin'?0x20000000:fs.constants.O_NOFOLLOW;
    if (noLinks) assert(flags & noLinks);
    assert.deepEqual(state.readParams,[100,15,0,15,0]);
    assert.equal(state.closed,1);assert.equal(state.closedFd,100);
    assert.deepEqual(state.cleaned,[[file,{force:true}],[dir]]);
  }
});

test('no launch without a regular macOS user and explicit current installation verification',async()=>{
  for (const overrides of [{platform:'win32'},{platform:'linux'}, {installed:()=>false},
    {installed:()=>1},{installed:()=>{throw stubError();}},{installed:undefined},
    ...[{getuid:()=>0},{getuid:()=>500},{getuid:()=>NaN},{geteuid:()=>0},
        {getgid:()=>0,getegid:()=>0},{getgid:()=>-1,getegid:()=>-1},{getegid:()=>1}].map(u=>({user:{...user,...u}}))]) {
    const {state,opts}=fixture();
    assert.equal(await createAgentAccess({...opts,...overrides})(),null);
    assert.equal(state.starts.length,0);
    assert.equal(state.opened,0);
  }
  const {state,check}=fixture();
  state.onLaunch=done=>{state.installed=false;done(null,'','');};
  assert.equal(await check(),null);
  assert.equal(state.reads,0);assert.equal(state.closed,1);
});

test('no stale, partial, oversized, repeated, malformed or high-bit output is accepted',async()=>{
  const nonAscii=Buffer.from(canonical);nonAscii[0]|=0x80;
  for(const body of ['',canonical.trim(),canonical+' ',canonical+canonical,canonical+'\0',canonical+'\n',
    'UR_ACCESS 1 2\n','UR_ACCESS 9 1\n','ur_access 1 1\n','UR_ACCESS 1 1\r\n',
    'UR_ACCESS 1 1x',nonAscii,'X'.repeat(8192)]) {
    const {state,check}=fixture();
    state.body=body;
    assert.equal(await check(),null);
    assert.equal(state.reads,Buffer.byteLength(body)===14?1:0);
    assert.equal(state.closed,1);assert.equal(state.cleaned.length,2);
  }
});

test('private directory and fresh regular files are required before launching or reading',async()=>{
  for(const [key,overrides] of [['parent',{uid:0n}],['parent',{mode:0o40755n}],
    ['parent',{isDirectory:()=>false}],['node',{isFile:()=>false}],['node',{nlink:2n}],
    ['node',{mode:0o100644n}],['node',{uid:502n}],['node',{size:1n}]]) {
    const {state,check}=fixture();
    Object.assign(state[key],overrides);
    assert.equal(await check(),null);
    assert.equal(state.starts.length,0);
    assert.equal(state.reads,0);
    assert.equal(state.closed,state.opened);
  }
  for(const changes of [{ino:5n},{dev:4n},{uid:503n},{mode:0o100610n},{nlink:2n},{isFile:()=>false}]) {
    const {state,check}=fixture();
    state.onLaunch=done=>{state.replacement={...state.node,...changes};done(null);};
    assert.equal(await check(),null);assert.equal(state.reads,0);assert.equal(state.closed,1);
  }
  const {state,check}=fixture();
  state.onLaunch=done=>{state.parent.ino++;done(null);};
  assert.equal(await check(),null);
  assert.deepEqual(state.cleaned,[],'never traverse a replaced directory');
});

test('a replaced directory on close invalidates the result without touching its replacement',async()=>{
  const {state,check,opts}=fixture();
  opts.io.closeSync=()=>{state.parent.ino++;};
  assert.equal(await check(),null);
  assert.deepEqual(state.cleaned,[]);
});

test('a changed descriptor or path, short reads and IO errors fail closed',async()=>{
  for(const changes of [{size:0n},{ino:12n},{ctimeNs:3n},{mtimeNs:8n},{nlink:2n},{uid:503n}]) {
    const {state,check}=fixture();
    state.afterRead=()=>Object.assign(state.node,changes);
    assert.equal(await check(),null);assert.equal(state.closed,1);
  }
  for(const method of ['mkdtempSync','openSync','lstatSync','readSync','fstatSync','closeSync','rmSync','rmdirSync']) {
    const {opts,check}=fixture();
    opts.io[method]=()=>{throw stubError();};
    assert.equal(await check(),null);
  }
  const {state,check}=fixture();
  state.afterRead=()=>{state.body=canonical.slice(0,-1);};
  assert.equal(await check(),null);assert.equal(state.closed,1);
});

test('launcher failures and extraneous output return null without exposing errors or leaking descriptors',async()=>{
  for(const fail of [done=>done(stubError()),done=>done(null,'unknown',''),done=>done(null,'','warning'),
                      ()=>{throw stubError();}]) {
    const {state,check}=fixture();
    state.onLaunch=fail;
    assert.equal(await check(),null);
    assert.equal(state.closed,1);assert.equal(state.cleaned.length,2);
  }
});

test('an unanswered launch times out, blocks concurrent launches and cannot complete a later check',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {state,opts}=fixture();
  let firstDone;
  state.onLaunch=done=>{firstDone=done;};
  const probe=createAgentAccess(opts);
  const first=probe();
  assert.equal(await probe(),null);
  assert.equal(state.starts.length,1);
  t.mock.timers.tick(7000);
  assert.equal(await first,null);
  assert.equal(state.closed,1);assert.equal(state.cleaned.length,2);
  firstDone(null);
  state.node.size=0n;state.onLaunch=undefined;state.body='UR_ACCESS 1 0\n';
  assert.deepEqual(await probe(),{screen:true,input:false});
});

test('real temporary directory and descriptor survive a mock write, and replacement is rejected',
    {skip:process.platform!=='darwin'||process.getuid?.()<501},async()=>{
  for(const replace of [false,true]) {
    let file,mode,parent;
    const probe=createAgentAccess({installed:()=>true,run:(_tool,args,_options,done)=>{
      file=args[4];
      mode=fs.lstatSync(file).mode&0o777;
      parent=fs.lstatSync(path.dirname(file)).mode&0o777;
      if(replace) fs.unlinkSync(file);
      fs.writeFileSync(file,canonical,{mode:0o600});
      done(null,'','');
    }});
    assert.deepEqual(await probe(),replace?null:{screen:true,input:true});
    assert.equal(mode,0o600);assert.equal(parent,0o700);
    assert(!fs.existsSync(path.dirname(file)));
  }
});
