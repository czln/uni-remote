'use strict';
// Offline renderer-only regression. The IPC sink observes the synthetic UI's
// commands and never connects, captures the desktop or forwards any input.
const {app,ipcMain}=require('electron');
const {buildWindow,page}=require('../../src/main/app.cjs');
const {setTimeout:wait}=require('node:timers/promises');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');

for (const stream of [process.stdout,process.stderr]) stream.on('error',()=>app.exit(1));
const work=path.resolve(__dirname,'../../work');
const profile=app.getPath('userData');
if (path.dirname(profile)!==work || !/^loop-[A-Za-z0-9]+$/.test(path.basename(profile))) {
  app.exit(64);
} else {
  app.setActivationPolicy?.('accessory');
  setTimeout(()=>app.exit(124),24000);
  app.whenReady().then(run).then(()=>app.exit(0),error=>{
    console.error(error.stack);
    app.exit(1);
  });
}

async function until(test,label) {
  for (let i=0;i<100;i++) {
    if (await test()) return;
    await wait(25);
  }
  throw Error('UI timeout '+label);
}

async function run() {
  const win=buildWindow({show:false, partition:'login-ui-test'});
  win.setSize(860,640);
  const wc=win.webContents;
  const peer={id:'a'.repeat(64),name:'测试 Mac mini',platform:'darwin'};
  const host='192.0.2.2',port=49762;
  const home={name:'测试 MacBook',platform:'darwin',nativeVideo:true,enabled:false,
    addresses:['192.0.2.1'],devices:[{...peer,host,port}],port,permissions:{input:false,screen:false},
    trusted:[peer],error:'',session:null};
  const login={id:'locked',role:'viewer',phase:'login',authentication:true,host,
    peer:{...peer,name:'未经本机确认的别名'}};
  const settings={width:3840,height:2160,fps:120,virtual:true};
  const displayOptions={requested:{width:3520,height:1980,fps:120},alternatives:[
    {code:4,width:2560,height:1600,fps:120},{code:7,width:3840,height:2160,fps:60}
  ]};
  const signIn={width:1920,height:1080,fps:30};
  const sample={width:3840,height:2160,fps:119,presentFps:118,transport:'metal',
    frameAgeMs:20,frameAgeP95Ms:28,mbps:90,codec:'H265',frames:118,displaySync:false,
    ageSamples:118,presentIntervalSamples:117,clockBoundMs:1.5,
    visibleAgeP95Ms:57.3,visibleAgeOver50Pct:13.46,visibleAgeOver100Pct:0,visibleAgeDurationMs:984};
  const calls=[];
  let initial=0,quality,exported,unexpected=false;
  const pages=[];
  wc.session.webRequest.onBeforeRequest((request,done)=>{
    const blocked=!request.url.startsWith('file:') && !request.url.startsWith('data:');
    if (blocked) unexpected=true;
    done({cancel:blocked});
  });
  function sink(event,action,payload,id) {
    if (event.sender!==wc || event.senderFrame!==wc.mainFrame) return;
    if (action==='initial') {initial++;return;}
    if (action==='input' && payload?.type!=='reset') unexpected=true;
    if (action==='connect') quality=payload.quality;
    if (action==='exportStats') exported=payload;
    if (action==='exportChunk') pages.push({id,...payload});
    if (['firstLoginMode','firstLogin','revokeFirstLogin','loginItem','permission','allow','failure'].includes(action)) unexpected=true;
    calls.push({action,id,...(action==='openLogin'?{choice:payload}:{})});
  }
  ipcMain.on('uni:cmd',sink);
  const count=(action,id)=>calls.filter(c=>c.action===action && (!id || c.id===id)).length;
  const emit=(type,payload)=>wc.send('uni:event',type,payload);
  const js=body=>wc.executeJavaScript('(()=>{const $=id=>document.getElementById(id);'+body+'})()');
  // The fixture is hidden and has a mock IPC sink. Supply only the DOM
  // focus and gesture state needed for a deliberate preview request. This
  // does not focus an OS window, create a session or enable remote input.
  const requestPreview=()=>wc.executeJavaScript(`(()=>{
    Object.defineProperties(document,{hasFocus:{value:()=>true,configurable:true},hidden:{value:false,configurable:true}});
    try {
      const request=document.getElementById('open-login');
      request.click();request.click();
    } finally {delete document.hasFocus;delete document.hidden;}
  })()`,true);
  const verify=async(expression,label)=>assert.equal(await js('return !!('+expression+');'),true,label);
  // The no-op initial command is an IPC barrier on the same channel as
  // button commands. In particular, don't race negative assertions.
  async function flush() {
    const before=initial;
    await js('window.uni.command("initial");');
    await until(()=>initial>before,'renderer IPC');
  }
  async function state(session,overrides={}) {
    emit('state',{...home,session,...overrides});
    await flush();
  }
  async function snapshot(name) {
    await wc.executeJavaScript('document.fonts.ready.then(()=>true)');
    await wait(100);
    const image=await wc.capturePage();
    assert(!image.isEmpty());
    const dir=path.join(work,'bench');
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,name+'.png'),image.resize({width:860}).toPNG());
  }
  async function fits(ids) {
    const failures=await js('return '+JSON.stringify(ids)+'.filter(id=>{'+
      'const el=$(id),r=el.getBoundingClientRect();'+
      'return !r.width || !r.height || r.left<-.5 || r.top<-.5 || r.right>innerWidth+.5 || r.bottom>innerHeight+.5;});');
    assert.deepEqual(failures,[],'Clipped controls '+failures.join(', '));
    await verify('document.documentElement.scrollWidth<=innerWidth && document.documentElement.scrollHeight<=innerHeight','Viewport overflow');
  }
  async function safeFocus() {
    await verify('document.activeElement===$("phase") && !$("cancel").disabled && $("cancel").tabIndex===0'+
      ' && $("cancel").getClientRects().length>0','Non-action focus and keyboard-accessible cancel');
    // Only dispatch synthetic DOM events in this offline page. Held keys must
    // not click an action even if focus is moved to that action using Tab.
    await verify('["Enter","Space","NumpadEnter"].every(code=>!$("cancel").dispatchEvent('+
      'new KeyboardEvent("keydown",{code,repeat:true,bubbles:true,cancelable:true})))','Suppress repeated button activation');
  }
  async function heldKeys(id) {
    const before=count('input',id);
    await js('for(const code of ["Enter","Space"]) for(const type of ["keydown","keyup"])'+
      '$("remote-video").dispatchEvent(new KeyboardEvent(type,{code,repeat:type==="keydown",bubbles:true,cancelable:true}));');
    await flush();
    assert.equal(count('input',id),before,'Held key crossed a session boundary');
  }
  async function remaining(id,deadline) {
    const text=await js('return $("'+id+'").hidden ? "" : $("'+id+'").textContent;');
    const match=/^登录剩余 (\d{2}):(\d{2})$/.exec(text);
    assert(match,'Expected a visible login timer');
    const seconds=Number(match[1])*60+Number(match[2]);
    assert(seconds>0 && seconds<=120 && Math.abs(seconds-Math.ceil((deadline-Date.now())/1000))<=1,
      'Timer must use the original deadline');
    return text;
  }
  try {
    await win.loadFile(page);
    await until(()=>initial>0,'initial state');
    win.setSize(840,640);
    const controllerDisplay={low:{width:1512,height:948},high:{width:3024,height:1898}};
    for (const locale of ['en','zh-CN']) {
      await state(null,{controllerDisplay,locale});
      await fits(['resolution','fps','display-mode-row','advanced-trigger']);
      await verify('$("resolution").value==="native-high" && $("resolution").options.length===6',
        'Native display default and standard presets');
      await verify('Math.abs($("resolution").getBoundingClientRect().top-$("advanced-trigger").getBoundingClientRect().top)<3',
        'Single-row footer at minimum window width');
    }
    win.setSize(860,640);
    await state(null);
    await verify('$("display-original").checked && !$("display-mode-row").hidden','Physical default');
    await verify('!$("res-near4k").hidden && !$("res-near4k").disabled','Native 16:9 high-refresh option');
    await js('$("resolution").value="3520x1980";$("resolution").dispatchEvent(new Event("change"));'+
      '$("fps").value="120";$("devices").querySelector("button").click();');
    await flush();
    assert.deepEqual(quality,{width:3520,height:1980,fps:120,cursorMode:'local'});
    await js('$("resolution").value="3840x2160";$("resolution").dispatchEvent(new Event("change"));'+
      '$("fps").value="120";$("display-virtual").click();$("devices").querySelector("button").click();');
    await flush();
    assert.deepEqual(quality,{...settings,virtualExclusive:true,cursorMode:'local'});
    await js('$("local-cursor").click();$("devices").querySelector("button").click();');
    await flush();
    assert.deepEqual(quality,{...settings,virtualExclusive:true,cursorMode:'remote'});
    await js('$("local-cursor").click();$("advanced-trigger").click();');
    await wait(200);
    await fits(['local-cursor']);
    await js('$("display-mode-hint").scrollIntoView({block:"nearest"});');
    await fits(['display-mode-hint']);
    await js('$("advanced-close").click();$("permissions-trigger").click();');
    await wait(200);
    await fits(['permit-input','permit-screen']);
    await js('$("permissions-close").click();');
    await fits(['allow','permissions-trigger','manage','host','connect','devices','resolution','fps','display-mode-row','advanced-trigger']);
    await snapshot('ui-main');
    await state(null,{viewerProfile:true});
    await verify('!$("viewer-profile").hidden && $("access").hidden && $("permissions").hidden && '+
      '$("addresses").hidden && !$("connect").disabled && !$("devices").querySelector("button").disabled',
      'Previously paired controller stays outbound only');
    await fits(['viewer-profile','manage','host','connect','devices','display-mode-row','resolution','fps']);
    await snapshot('ui-controller-profile');
    await js('$("manage").click();');
    await verify('$("trust").open && !$("trust-readonly").hidden && $("login-item-row").hidden && '+
      '$("first-login-row").hidden && !$("trusted").querySelector("button")','Trusted list is read-only');
    await fits(['trust-readonly','trust-close']);
    await js('$("trust-close").click();');
    await state(null);
    await verify('$("viewer-profile").hidden && !$("access").hidden && !$("addresses").hidden','Default profile restores hosting controls');
    const approved={screen:true,input:true};
    await state(null,{enabled:true,permissions:approved,canPost:false});
    await verify('!$("permit-input").disabled && $("permit-input").textContent.includes("待核对")'+
      ' && !$("permission-tip").hidden && $("permission-tip").textContent.includes("键鼠投递")','Separate posting status');
    await state(null,{enabled:true,permissions:approved,canPost:true});
    await verify('$("permit-input").disabled && $("permission-tip").hidden','Posting status updated');
    const loginItem={enabled:false,available:true,message:''};
    await state(null,{loginItem});
    await js('$("manage").click();$("login-item").click();');
    await flush();
    assert.equal(count('loginItem'),0);
    await verify('$("trust").open && !$("login-item-row").hidden && $("startup-probe").hidden','Startup controls');
    await snapshot('ui-startup');
    const off={installed:false,enabled:false,eligible:false,enabledPeer:null,canEnable:true};
    await state(null,{enabled:true,loginItem:{...loginItem,enabled:true},firstLogin:off,standardProfile:true});
    await verify('!$("first-login-row").hidden && !$("first-login-mode").disabled && '+
      '$("first-login-mode").getAttribute("aria-checked")==="false" && $("first-login-choice").hidden',
      'Starting after login cannot imply first-login access');
    await js('$("first-login-mode").click()');
    await flush();
    assert.equal(count('firstLoginMode'),0,'No installer from scripted clicks');
    await fits(['trust-close','login-item','first-login-mode']);
    await snapshot('ui-startup-off');
    await state(null,{enabled:true,loginItem,standardProfile:true,firstLogin:{
      ...off,enabledPeer:peer.id,message:'旧授权待撤销'}});
    await verify('!$("first-login-revoke").hidden','Prior grant remains revocable');
    await state(null,{enabled:true,loginItem,firstLogin:off,standardProfile:false});
    await verify('$("first-login-row").hidden','Nonstandard controller profile has no setup path');
    await state(null,{enabled:false,loginItem,firstLogin:{...off,canEnable:false},standardProfile:true});
    await verify('$("first-login-mode").disabled','Inactive sharing cannot start setup');
    await state(null,{loginItem,preLogin:{status:'current',available:true,console:true,loginDone:false,
      screen:false,accessibility:true,canPost:false,display:true}});
    await verify('!$("startup-probe").hidden && $("startup-probe").textContent.includes("录屏、输入投递")','Unavailable prelogin capabilities');
    await state(null,{loginItem,preLogin:{status:'stale'}});
    await verify('$("startup-probe").textContent.includes("过期")','Old probe result');
    await verify('$("first-login-row").hidden','First login is hidden without a verified component or prior grant');
    const firstLogin={eligible:true,enabled:true,installed:true,enabledPeer:null,message:''};
    const winPeer={...peer,platform:'win32',id:'b'.repeat(64)};
    const badPeer={...peer,id:'C'.repeat(64)};
    await state(null,{loginItem,firstLogin:{...firstLogin,installed:false}});
    await verify('$("first-login-choice").hidden','Missing component has no grant controls');
    await state(null,{loginItem,firstLogin,platform:'win32'});
    await verify('$("first-login-row").hidden','Mac-only setting');
    await state(null,{loginItem,firstLogin,trusted:[badPeer,winPeer]});
    await verify('!$("first-login-peer").disabled && $("first-login-peer").options.length===2 && $("first-login-grant").disabled','Only the trusted Windows controller can be selected');
    const trusted=[winPeer,peer,badPeer];
    await state(null,{loginItem,firstLogin,trusted});
    await verify('!$("first-login-row").hidden && !$("first-permissions") && !$("first-login-peer").disabled'+
      ' && $("first-login-peer").options.length===3 && !$("first-login-peer").value && $("first-login-grant").disabled'+
      ' && !$("first-login-row").querySelector("input,textarea")','No preselection or local credentials');
    await js('$("first-login-peer").value="a".repeat(64);$("first-login-peer").dispatchEvent(new Event("change"));');
    await state(null,{loginItem,firstLogin,trusted});
    await verify('!$("first-login-grant").disabled && $("first-login-peer").value==="a".repeat(64)','Stable Mac selection');
    await js('$("first-login-grant").click();');
    await flush();
    assert.equal(count('firstLogin'),0,'No privileged IPC from scripted clicks');
    await state(null,{loginItem,firstLogin,trusted:[winPeer]});
    await verify('$("first-login-grant").disabled && !$("first-login-peer").value','Revocation clears a stale choice');
    const restricted={...firstLogin,eligible:false,message:'请先允许 Uni Remote 使用屏幕录制。'};
    await state(null,{loginItem,firstLogin:restricted});
    await verify('$("first-login-peer").disabled && $("first-login-grant").disabled && !$("first-permissions")'+
      ' && $("first-login-state").textContent.includes("屏幕录制")','Eligibility and manual system permissions');
    await state(null,{loginItem:{...loginItem,enabled:true},firstLogin});
    await fits(['trust-close','login-item','first-login-row','first-login-peer','first-login-grant']);
    await snapshot('ui-first-startup');
    await state(null,{loginItem,firstLogin:{...firstLogin,enabledPeer:peer.id,enabledPeers:[peer.id]},trusted});
    await verify('!$("first-login-choice").hidden && $("first-login-peer").options.length===2 && !$("first-login-revoke").disabled','Keep the first grant when adding a second');
    await fits(['first-login-peer','first-login-grant','first-login-name','first-login-revoke']);
    const multi={...firstLogin,enabledPeer:peer.id,enabledPeers:[peer.id,winPeer.id]};
    await state(null,{loginItem,firstLogin:multi,trusted});
    await verify('!$("first-login-authorized-choice").hidden && $("first-login-authorized").options.length===2 && $("first-login-choice").hidden','Revoke one of two grants');
    await js('$("first-login-authorized").value="b".repeat(64);');
    await state(null,{loginItem,firstLogin:multi,trusted});
    await verify('$("first-login-authorized").value==="b".repeat(64)','Revoke selection survives refresh');
    await fits(['first-login-authorized','first-login-revoke']);
    const prior={...restricted,enabledPeer:peer.id,installed:false};
    await state(null,{firstLogin:prior});
    await verify('!$("first-login-row").hidden && $("first-login-choice").hidden && $("first-login-grant").hidden'+
      ' && !$("first-permissions") && !$("first-login-revoke").disabled && !$("first-login-revoke").hidden'+
      ' && $("first-login-name").textContent.includes("测试 Mac mini")','Prior authorization can still be revoked');
    await js('$("first-login-revoke").click();');
    await flush();
    assert.equal(count('firstLogin')+count('revokeFirstLogin'),0,'No scripted revoke');
    await state(null,{firstLogin:prior,trusted:[]});
    await verify('!$("first-login-revoke").disabled && $("first-login-name").textContent.includes("不在信任列表")',
      'Unknown former device can still be removed');
    await state({...login,id:'first',firstLogin:true,displayOptions,loginDeadlineMs:Date.now()+120000},{loginItem,firstLogin:prior});
    await verify('!$("trust").open && $("first-login-revoke").disabled && $("phase").textContent==="Mac 等待首次登录"'+
      ' && $("instruction").textContent.includes("Apple 系统登录窗口") && $("instruction").textContent.includes("停止")'+
      ' && !$("open-login").hidden && !$("login-timer").hidden','Explicit first-login confirmation');
    await fits(['session','cancel','open-login','login-timer']);
    await verify('$("login-display-options").hidden && $("login-display-choice").disabled','No first-login suggestions');
    await snapshot('ui-first-login');
    await state(null);
    await js('$("manage").click();');
    await verify('$("first-login-row").hidden && !$("first-login-name").textContent','Removed stale first-login state');
    await js('$("trust-close").click();');

    await state({...login,id:'unknown',displayOptions},{trusted:[]});
    await verify('$("open-login").hidden && $("open-login").disabled && $("stage").hidden','Untrusted login disabled');
    await verify('$("login-display-options").hidden && $("login-display-choice").disabled','No untrusted suggestions');
    await js('$("open-login").click();');
    await flush();
    assert(count('stop','unknown')>0);
    assert.equal(count('openLogin'),0);
    await state({...login,id:'no-time'});
    await safeFocus();
    await verify('!$("login-timer").hidden && $("login-timer").textContent.includes("暂不可用")','Missing login time');
    await js('$("cancel").focus();$("cancel").click()');
    await flush();
    assert.equal(count('stop','no-time'),1);
    await state({...login,id:'expired',displayOptions,loginDeadlineMs:Date.now()-1000});
    await verify('$("login-timer").textContent.includes("超时") && $("open-login").disabled'+
      ' && $("login-display-choice").disabled','Expired login');

    const choice={...login,id:'lock-choice',loginDeadlineMs:Date.now()+120000};
    await state(choice);
    await verify('$("login-display-options").hidden && $("login-display-choice").disabled','No premature suggestions');
    await js('$("cancel").focus();');
    await state({...choice,displayOptions});
    await verify('document.activeElement===$("cancel") && !$("login-display-options").hidden'+
      ' && !$("login-display-choice").disabled && !$("login-display-choice").value'+
      ' && $("login-display-choice").options.length===3'+
      ' && $("login-display-choice").options[0].textContent.includes("3520 × 1980 · 120 FPS")'+
      ' && $("login-display-choice").options[1].textContent.includes("2560 × 1600 · 120 FPS")'+
      ' && $("login-display-choice").options[2].textContent.includes("3840 × 2160 · 60 FPS")',
      'Async suggestions retain the initial choice and current focus');
    await fits(['session','login-timer','login-display-options','login-display-choice','cancel','open-login']);
    await verify('$("session").scrollHeight<=$("session").clientHeight+1','Smallest confirmation layout fits');
    await snapshot('ui-login-options');
    await js('const menu=$("login-display-choice");menu.focus();menu.value="4";menu.dispatchEvent(new Event("change"));');
    await state({...choice,displayOptions});
    await verify('document.activeElement===$("login-display-choice") && $("login-display-choice").value==="4"'+
      ' && $("resolution").value==="3840x2160"','Selection survives repeated state, home preferences unchanged');
    await js('window.dispatchEvent(new Event("blur"));');
    await flush();
    assert.equal(count('openLogin',choice.id),0,'Selection and blur must not confirm');
    await requestPreview();
    await flush();
    assert.deepEqual(calls.filter(c=>c.action==='openLogin' && c.id===choice.id).map(c=>c.choice),[4]);
    await verify('$("login-display-choice").disabled && $("open-login").disabled','Only one action may be sent');
    await state({...choice,displayOptions,phase:'negotiating'});
    await verify('$("login-display-options").hidden && !$("login-display-choice").options.length','Choice cleared after login');
    await state({...choice,id:'lock-unchanged',displayOptions});
    await verify('!$("login-display-choice").value','Unrelated session starts with the requested mode');
    await requestPreview();
    await flush();
    assert.deepEqual(calls.filter(c=>c.action==='openLogin' && c.id==='lock-unchanged').map(c=>c.choice),[null]);

    login.loginDeadlineMs=Date.now()+120000;
    await state(login);
    await safeFocus();
    await verify('$("phase").textContent==="Mac 已锁定" && !$("open-login").hidden && !$("open-login").disabled && $("approve").hidden && $("verify").hidden'+
      ' && $("peer-name").textContent==="测试 Mac mini" && !$("session").querySelector("input[type=password]")','Trusted confirmation');
    await fits(['session','cancel','open-login','login-timer']);
    const startTime=await remaining('login-timer',login.loginDeadlineMs);
    await snapshot('ui-login');
    await until(()=>js('return $("login-timer").textContent!=='+JSON.stringify(startTime)+';'),'countdown refresh');
    await requestPreview();
    await flush();
    assert.equal(count('openLogin',login.id),1);
    assert.equal(calls.find(c=>c.action==='openLogin' && c.id===login.id).choice,null);
    assert.equal(count('approve'),0);
    await state({...login,phase:'negotiating'});
    await safeFocus();
    emit('begin',{id:login.id,role:'viewer',authentication:true,native:true,settings:signIn});
    await state({...login,phase:'streaming',video:signIn});
    await verify('!$("stage").hidden && !$("viewer-login").hidden && $("session-metrics").hidden'+
      ' && $("perf-toggle").disabled && $("perf-toggle").hidden && $("remote-video").dataset.nativeWidth==="1920"','Login surface only');
    await fits(['viewer-login','stream-timer','fullscreen','end','remote-video']);
    await remaining('stream-timer',login.loginDeadlineMs);
    await verify('$("login-timer").hidden && $("remote-video").inert && !$("confirm-login-surface").hidden'+
      ' && getComputedStyle($("remote-video")).cursor!=="none"','Login preview waits for separate input confirmation');
    await state({...login,phase:'streaming',video:signIn,loginControl:true});
    await verify('!$("remote-video").inert && $("confirm-login-surface").hidden','Input enabled only after host confirmation');
    await heldKeys(login.id);
    await state({...login,phase:'streaming',video:signIn,loginDeadlineMs:null});
    await verify('$("stream-timer").textContent.includes("暂不可用")','Missing time clears old value');
    await state({...login,phase:'streaming',video:signIn});
    await remaining('stream-timer',login.loginDeadlineMs);
    assert(count('layout',login.id)>0);
    emit('nativeStats',{id:login.id,sample});
    await js('$("perf-toggle").click();$("perf-export").click();'+
      'window.dispatchEvent(new KeyboardEvent("keydown",{code:"KeyS",ctrlKey:true,shiftKey:true,cancelable:true}));');
    await flush();
    await verify('$("perf-hud").hidden && $("size-stat").textContent==="—"','Login diagnostics blocked');
    assert.equal(count('exportStats'),0);
    assert.equal(count('displaySync'),0);
    await verify('$("perf-vsync").hidden && $("perf-vsync").dataset.displaySync==="unknown"','Login clears sync readback');
    assert.equal(count('stop',login.id),0);

    await state({...login,phase:'handoff'});
    await safeFocus();
    await verify('$("stream-timer").hidden && $("login-timer").hidden && !$("remote-video").dataset.nativeWidth','Login layout released');
    await verify('$("stage").hidden && !$("overlay").hidden && $("open-login").hidden && $("phase").textContent.includes("确认系统")','Handoff');
    const pending=calls.length;
    await js('window.dispatchEvent(new Event("resize"));window.dispatchEvent(new Event("blur"));');
    await flush();
    assert(!calls.slice(pending).some(c=>c.action==='layout' || c.action==='input'));

    const desktop={id:'resumed',role:'viewer',phase:'negotiating',host,peer};
    await state(null);
    await state({...desktop,phase:'connecting'});
    await safeFocus();
    await state(desktop);
    await safeFocus();
    emit('begin',{id:desktop.id,role:'viewer',native:true,settings});
    await state({...desktop,phase:'streaming',video:settings});
    await heldKeys(desktop.id);
    await verify('document.activeElement===$("remote-video") && $("stream-timer").hidden && $("login-timer").hidden','Resumed desktop focus');
    assert.equal(count('stop',desktop.id),0);
    emit('nativeStats',{id:login.id,sample:{...sample,frames:999}});
    emit('nativeStats',{id:desktop.id,sample});
    await until(()=>js('return $("size-stat").textContent==="3840 × 2160";'),'ordinary metrics');
    await verify('$("viewer-login").hidden && !$("viewer-virtual").hidden && !$("session-metrics").hidden && !$("perf-toggle").disabled','Restored toolbar');
    await fits(['viewer-virtual','session-metrics','perf-toggle','fullscreen','end']);
    await js('$("perf-toggle").click();');
    await verify('!$("perf-hud").hidden','Restored HUD');
    await fits(['perf-hud','perf-vsync','perf-export','perf-close']);
    await verify('$("perf-vsync").dataset.displaySync==="off" && $("perf-vsync").textContent.includes("关")'+
      ' && $("perf-vsync").scrollWidth<=$("perf-vsync").clientWidth+1 && '+
      '$("perf-vsync").getBoundingClientRect().right<=$("perf-export").getBoundingClientRect().left'+
      ' && $("perf-export").getBoundingClientRect().right<=$("perf-close").getBoundingClientRect().left',
      'Local display status with all actions at minimum window size');
    await snapshot('ui-display-sync');
    await js('document.querySelector(".perf-visible-age").scrollIntoView({block:"center"})');
    await flush();
    await verify('!document.querySelector(".perf-visible-age").hidden && '+
      '["57.3 ms","13.46%","0.00%","984"].every(t=>document.querySelector(".perf-visible-age").textContent.includes(t))',
      'Visible screen-time age measurements');
    await verify('[...document.querySelectorAll(".perf-visible-age .perf-delay-cell")].length===4 && '+
      '[...document.querySelectorAll(".perf-visible-age .perf-delay-cell")].every(c=>c.clientWidth>0 && c.scrollWidth<=c.clientWidth+1)',
      'No clipping in visible age cells');
    await snapshot('ui-visible-age');
    await js('$("perf-export").scrollIntoView({block:"nearest"})');
    await flush();
    await js('$("perf-export").click();');
    await flush();
    assert.equal(count('exportStats',desktop.id),1);
    assert.equal(exported.length,1);
    assert.equal(exported[0].frames,sample.frames);
    assert.equal(exported[0].displaySync,false);
    assert.equal(exported[0].visibleAgeP95Ms,sample.visibleAgeP95Ms);
    const feedback='文件已存在，请改用新文件名导出。';
    const result=(id,message)=>emit('exportResult',{id,message});
    result(login.id,'旧会话');
    await flush();
    await verify('$("perf-export").disabled && !$("perf-export-feedback").textContent','No old export feedback');
    result(desktop.id,feedback);
    emit('nativeStats',{id:desktop.id,sample});
    await flush();
    await verify('!$("perf-export").disabled && $("perf-export-feedback").textContent==='+JSON.stringify(feedback)+
      ' && $("perf-export-feedback").closest("#perf-hud") && $("perf-export-feedback").getAttribute("role")==="status"'+
      ' && $("perf-export-feedback").scrollWidth<=$("perf-export-feedback").clientWidth+1','In-panel response');
    await fits(['perf-export-feedback','perf-export','perf-hud']);
    await snapshot('ui-export');
    await js('$("perf-export").click();');
    await flush();
    result(desktop.id,'');
    await flush();
    await verify('!$("perf-export").disabled && !$("perf-export-feedback").textContent','Cancel clears feedback');
    await js('$("perf-export").click();');
    await flush();
    result(desktop.id,'已导出本次会话的性能采样。');
    await flush();
    await verify('$("perf-export-feedback").textContent.includes("已导出")','Success visible');

    // Exercise the packaged sender from a real button click. The desktop
    // accumulated two samples above. New samples must not modify a snapshot.
    await state({...desktop,phase:'streaming',video:settings},{exportChunks:true});
    await js('$("perf-close").click()');
    for (let i=3;i<=65;i++) emit('nativeStats',{id:desktop.id,sample:{...sample,frames:i*118}});
    await flush();
    await js('$("perf-toggle").click();$("perf-export").click()');
    await flush();
    assert.deepEqual(Object.keys(exported).sort(),['count','token']);
    assert.equal(exported.count,65);
    const token=exported.token;
    const batch=(id,offset,count)=>emit('exportPull',{id,token,offset,count});
    emit('nativeStats',{id:desktop.id,sample:{...sample,frames:66*118}});
    batch(login.id,0,32);
    await flush();
    assert.equal(pages.length,0);
    for (const offset of [0,32,64]) {
      batch(desktop.id,offset,Math.min(32,65-offset));
      await flush();
    }
    assert.deepEqual(pages.map(p=>[p.id,p.token,p.offset,p.rows.length]),
      [[desktop.id,token,0,32],[desktop.id,token,32,32],[desktop.id,token,64,1]]);
    assert.equal(pages.at(-1).rows[0].frames,65*118);
    assert(pages.every(p=>p.rows.every(r=>r.visibleAgeP95Ms===sample.visibleAgeP95Ms)));
    emit('exportResult',{id:desktop.id,token,message:'已导出'});
    await flush();
    await verify('!$("perf-export").disabled','Pull export completed');
    await js('$("perf-export").click()');
    await flush();
    assert.equal(exported.count,66);
    assert.notEqual(exported.token,token);
    await js('$("end").click();');
    await flush();
    assert.equal(count('stop',desktop.id),1);
    await state(null);
    await verify('$("stage").hidden && $("perf-hud").hidden && !$("remote-video").dataset.nativeWidth','Release');
    await verify('!$("perf-export-feedback").textContent','Session cleared export status');
    assert.equal(count('exportCancel',desktop.id),1);
    emit('exportPull',{id:desktop.id,token:exported.token,offset:0,count:32});
    await flush();
    assert.equal(pages.length,3);
    await state({...desktop,id:'host-sharing',role:'host',phase:'streaming',video:settings,shortcut:true},{enabled:true});
    await verify('$("cancel").textContent==="停止共享" && $("instruction").textContent.includes("最小化")'+
      ' && $("instruction").textContent.includes("断开本次")','Host can minimize or stop');
    await fits(['host-virtual','instruction','session','cancel']);
    await snapshot('ui-host');
    await state(null);
    assert.equal(unexpected,false,'Unexpected network, input or privileged operation');
    console.log('PASS: offline login confirmation, handoff, independent display and dashboard recovery');
  } finally {
    ipcMain.off('uni:cmd',sink);
    win.destroy();
  }
}
