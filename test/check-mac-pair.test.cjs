'use strict';
// Only generated metadata and command sinks. No live SSH, app or processes.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {checkPair,validTarget}=require('../scripts/check-mac-pair.cjs');
const version='0.8.12',source='a'.repeat(64),hash='b'.repeat(40);
const destination='fixture@192.168.7.23';
const report=(v=version,s=source,h=hash)=>[v,s,h].join('\t')+'\n';
function fake(overrides={}) {
  const calls=[];
  const options={version,identity:()=>source,lan:ip=>ip==='192.168.7.23',
    run(file,args,opts) {
      const i=calls.push({file,args,opts})-1;
      return overrides[i]??report();
    }};
  return {calls,options,run:(args=[destination])=>checkPair(args,options)};
}

test('gate requires both live signed builds, strict SSH and only fixed metadata queries',()=>{
  const f=fake();
  const answer=f.run();
  assert.equal(answer.ready,true);
  assert(!answer.message.includes(destination));
  const [before,remote,after]=f.calls;
  assert.equal(f.calls.length,3);
  assert.deepEqual(before,after);
  assert.equal(before.file,'/bin/sh');
  assert.deepEqual(before.args,['-s','--','local','running']);
  assert.equal(remote.file,'/usr/bin/ssh');
  assert.deepEqual(remote.args.slice(-3),['--',destination,'/bin/sh -s -- remote running']);
  for(const opt of ['StrictHostKeyChecking=yes','BatchMode=yes','ForwardAgent=no','ClearAllForwardings=yes',
    'NumberOfPasswordPrompts=0','RequestTTY=no','UpdateHostKeys=no','PermitLocalCommand=no','ControlPath=none'])
    assert(remote.args.includes(opt),opt);
  assert.equal(remote.opts.shell,undefined);
  assert.equal(remote.opts.input,before.opts.input);
  const probe=remote.opts.input;
  assert(!probe.includes(destination));
  for(const check of ['UniRemoteBuildInputSHA256','CFBundleShortVersionString','CFBundleVersion','CDHash',
      'codesign --verify --deep --strict','anchor apple generic','local.uniremote.desktop',
      "pgrep -u",'/bin/ps -p','lsof -nP -a','-d txt',"/usr/bin/stat -f '%i'"]) assert(probe.includes(check),check);
  assert.doesNotMatch(probe,/\b(?:osascript|kill|launchctl|open|sudo|rm|mv|cp)\b|trusted\.json|identity\.json/);
});

test('an installed local viewer uses the system app for both running probes and never changes the SSH target',()=>{
  const f=fake();
  assert.equal(f.run([destination,'--local-applications']).ready,true);
  const [before,remote,after]=f.calls;
  assert.deepEqual(before.args,['-s','--','applications','running']);
  assert.deepEqual(before,after);
  assert.match(before.opts.input,/applications\) app="\/Applications\/Uni Remote\.app"/);
  assert.deepEqual(remote.args.slice(-3),['--',destination,'/bin/sh -s -- remote running']);
  assert.throws(()=>f.run([destination,'--local-applications','--local-applications']),/SSH/);
  assert.equal(f.calls.length,3);
});

test('deployment-only success never marks a pair ready',()=>{
  for(const args of [['--installed-only','studio-mini'],['studio-mini','--installed-only']]) {
    const f=fake(),result=f.run(args);
    assert.equal(result.ready,false);
    assert.match(result.message,/未核对运行进程.*不可/);
    assert.equal(f.calls[0].args.at(-1),'installed');
    assert.equal(f.calls[1].args.at(-1),'/bin/sh -s -- remote installed');
  }
});

test('remote build probe distinguishes the integrated launch job from the legacy job', {skip:process.platform!=='darwin'},()=>{
  const f=fake();
  f.run();
  const pathBlock=f.calls[1].opts.input.split('plist="$app/Contents/Info.plist"')[0];
  // Run just path selection on a temporary fixture. Never probe an installed app.
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'ur-pair-path-'));
  const job=path.join(home,'fixture.plist');
  const input=pathBlock.replace('job=/Library/LaunchAgents/local.uniremote.firstlogin.agent.plist','job="$HOME/fixture.plist"')
    .replace('systemApp="/Applications/Uni Remote.app"','systemApp="$HOME/system.app"')+
    'printf "%s" "$app"\n';
  assert(input.includes('job="$HOME/fixture.plist"'));
  const check=()=>execFileSync('/bin/sh',['-s','--','remote'],{input,env:{HOME:home},encoding:'utf8',stdio:'pipe'});
  const write=args=>fs.writeFileSync(job,JSON.stringify({ProgramArguments:args}));
  const executable='/Applications/Uni Remote.app/Contents/MacOS/Uni Remote';
  try {
    assert.equal(check(),home+'/Applications/Uni Remote.app');
    write(['/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginAgent.app/Contents/MacOS/UniLoginAgent']);
    assert.equal(check(),home+'/Applications/Uni Remote.app');
    fs.mkdirSync(path.join(home,'system.app'));
    assert.equal(check(),home+'/system.app');
    fs.rmdirSync(path.join(home,'system.app'));
    write([executable,'--uni-login-window']);
    assert.equal(check(),home+'/system.app');
    for (const args of [[executable],[executable,'--other'],['/tmp/unexpected']]) {
      write(args);
      assert.throws(check,e=>e.status===20);
    }
  } finally { fs.rmSync(home,{recursive:true,force:true}); }
});

test('read-only output inspection pins both helpers before executing either and does not pass a session',()=>{
  const tool='c'.repeat(64),approved=tool+'\t'+report();
  const args=[destination,'--output-policy'];
  const ok='{"state":1,"external":1,"canCapture":true,"canChangeLayout":true,"bare":false}\n';
  const sleeping='{"state":2,"external":3,"canCapture":false,"canChangeLayout":false,"bare":false}\n';
  const offsets={0:approved,1:approved,2:approved,3:ok,4:sleeping};
  const f=fake(offsets);
  const answer=f.run(args);
  assert.equal(answer.ready,false);
  assert.match(answer.message,/远端输出休眠，驱动检出 HDMI 外屏，禁止采集和输入，禁止变更布局/);
  assert.equal(f.calls.length,5);
  assert.deepEqual(f.calls[3].args.slice(-2),[hash,tool]);
  assert.equal(f.calls[4].args.at(-1),'/bin/sh -s -- remote output '+hash+' '+tool);
  for (const i of [0,1,2]) {
    const changed=fake({...offsets,[i]:'d'.repeat(64)+'\t'+report()});
    assert.throws(()=>changed.run(args));
    assert(changed.calls.length<=3);
  }
  for (const value of [sleeping.replace('false','true'),sleeping.replace('"bare":false','"bare":true'),ok+ok]) {
    assert.throws(()=>fake({...offsets,4:value}).run(args),/显示状态/);
  }
  assert.throws(()=>fake().run([...args,'--installed-only']),/SSH/);
});

test('reject ambiguous destinations, command injection and off-LAN literals before spawning',()=>{
  const f=fake();
  assert(validTarget('lab_Mini-02'));
  assert(validTarget(destination,f.options.lan));
  for (const args of [[],['--installed-only'],['--installed-only','--installed-only',destination],
    ['lab','extra'],['-oProxyCommand=foo'],['--'],['host;open'],['host\n'],['u@host.local'],
    ['root@192.168.7.24'],['root@8.8.8.8'],['root@127.0.0.1'],['localhost'],['123'],
    ['user@192.168.7.23:22'],['u@192.168.007.23'],['user@192.168.7.23; echo BOOM']])
    assert.throws(()=>f.run(args),/SSH/);
  assert(!validTarget('u@8.8.8.8',()=>true));
  assert.equal(f.calls.length,0);
});

test('stale app, mixed signing results, malformed fields and concurrent replacement fail closed',()=>{
  for (const index of [0,1,2]) {
    for (const row of [report('0.8.11'),report(version,'d'.repeat(64)),report(version,source,'d'.repeat(40)),
      'PRIVATE\n'+report(),report()+report(),report(version,'not-a-hash'),report().trim(),'']) {
      assert.throws(()=>fake({[index]:row}).run(),e=>!e.message.includes('PRIVATE') && !e.message.includes(destination));
    }
  }
  const f=fake();
  f.options.identity=()=>f.calls.length===0 ? source : 'e'.repeat(64);
  assert.throws(()=>f.run(),/检查期间/);
});

test('missing process, stale mapped executable and inspection failures cannot expose child errors',()=>{
  for(const [status,rule] of [[20,/位置/],[21,/标识/],[22,/签名/],[23,/进程/],[24,/其他路径/],[25,/映射/],[255,/只读/]]) {
    for(const file of ['/usr/bin/ssh','/bin/sh']) {
      const f=fake();
      f.options.run=command=>{
        if(command===file) throw Object.assign(Error('PRIVATE'),{status,stderr:'PRIVATE'});
        return report();
      };
      assert.throws(()=>f.run(),e=>rule.test(e.message) && !e.message.includes('PRIVATE'));
    }
  }
});

test('text mapping requires the exact PID, inode and name in one record',{skip:process.platform==='win32'},()=>{
  const f=fake();
  f.run();
  const input=f.calls[0].opts.input;
  // Syntax check only. Execute the awk expression separately on inert strings.
  execFileSync('/bin/sh',['-n'],{input});
  const body=input.match(/-v f="\$exe" '([\s\S]+?)' \|\| exit 25/)[1];
  const file='/synthetic/Uni Remote';
  const check=entries=>execFileSync('/usr/bin/awk',['-v','p=321','-v','i=123456','-v','f='+file,body],
    {input:entries,stdio:'pipe'});
  const ok='p321\nftxt\ni123456\nn'+file+'\n';
  check(ok);
  check('p321\nftxt\nn'+file+'\ni123456\n');
  for(const bad of ['','p321\n',ok.replace('321','55'),ok.replace('ftxt','fmem'),
    ok.replace('123456','123455'),ok.replace('Remote','Remote2'),ok.replace('\nn','\nftxt\nn')])
    assert.throws(()=>check(bad));
});
