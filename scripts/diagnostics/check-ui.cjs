'use strict';
// The page is assembled from fixed, anonymous benchmark schemas. Only its
// own local file and embedded data may load. No desktop or system input APIs.
const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {pathToFileURL}=require('node:url');
const {setTimeout:wait}=require('node:timers/promises');
const {build}=require('./build.cjs');
const {serializeCsv}=require('../../src/main/report.cjs');
const work=path.resolve(__dirname,'../../work');
const profile=app.getPath('userData');
if (path.dirname(profile)!==work || !/^loop-[A-Za-z0-9]+$/.test(path.basename(profile))) app.exit(64);
else {
  app.setActivationPolicy?.('accessory');
  setTimeout(()=>app.exit(124),30000);
  app.whenReady().then(test).then(()=>app.exit(0),err=>{console.error(err.stack);app.exit(1);});
}
for (const output of [process.stderr,process.stdout]) output.on('error',()=>app.exit(1));

async function test(){
  const win=new BrowserWindow({width:1280,height:860,show:false,useContentSize:true,
    webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,
      partition:'report-ui-test',backgroundThrottling:false}});
  const wc=win.webContents;
  const target=path.join(profile,'report.html');
  fs.writeFileSync(target,build(),{mode:0o600,flag:'wx'});
  const url=pathToFileURL(target).href;
  let blocked=0;
  wc.setWindowOpenHandler(()=>({action:'deny'}));
  wc.session.setPermissionRequestHandler((_a,_b,cb)=>cb(false));
  wc.session.webRequest.onBeforeRequest(({url:value},cb)=>{
    const cancel=value!==url && !value.startsWith('data:');
    if(cancel) blocked++;
    cb({cancel});
  });
  const js=expr=>wc.executeJavaScript('(async()=>{const $=id=>document.getElementById(id);'+expr+'})()');
  try {
    await win.loadFile(target);
    const count=await js(`
      let count=0;
      const select=$("dataset");
      for (const option of select.options) {
        select.value=option.value;
        select.onchange();
        if (!$("summary").childElementCount || !$("detail").textContent.trim()) throw Error("Missing values");
        const slider=$("sample");
        for (let idx of [0, Math.floor(Number(slider.max)/2),Number(slider.max)]) {
          slider.value=String(idx); slider.oninput();
          if (/NaN|Infinity|undefined/.test($("detail").textContent)) throw Error("Invalid readout");
        }
        count++;
      }
      for (const option of $("condition").options) {
        $("condition").value=option.value;$("condition").onchange();
        if (!$("compare-body").childElementCount) throw Error("No comparison");
      }
      for (const shape of ['1600-120','1600-60','4k-60','4k-120']) {
        $("combo-profile").value=shape;$("combo-profile").onchange();
        const tallHigh=shape==='1600-120';
        if ($("combo-repeat").disabled===tallHigh) throw Error("Wrong follow-up selector");
        for (const delay of tallHigh?['normal','controlled','repeat','swept']:['normal','controlled','swept']) {
          $("combo-delay").value=delay;$("combo-delay").onchange();
          const rows=$("combo-rows").children;
          const swept=delay==='swept';
          if ($("combo-held").hidden===swept || $("combo-extra").hidden===swept) throw Error("Incorrect held-age state");
          if (rows.length!==(swept?(shape.endsWith('120')?3:2):tallHigh && delay!=='repeat'?4:2)) throw Error("Combined case missing");
          for(const row of rows) {
            const cells=[...row.children].map(c=>c.textContent);
            if (cells.length!==(swept?9:8) || !cells.slice(2,6).every(c=>Number(c)>0) ||
                !cells.slice(6).every(c=>delay==='normal'?c==='—':Number(c)>0))
              throw Error("Bad combined values");
          }
        }
      }
      const presets=[...$("examples").querySelectorAll("button")];
      if (presets.length!==9) throw Error("Missing shortcuts");
      for (const button of presets) {
        button.click();
        if (button.textContent.includes('事件循环')) {
          if (!$("detail").textContent.includes('主控最大值') || !$("detail").textContent.includes('被控最大值') ||
              !$("source").textContent.includes('1 ms 标称采样间隔')) throw Error('Missing loop observations');
        }
        if (button.textContent.includes('3520 × 1980')) {
          const expected=button.textContent.includes('固定')?'near1-motion':
            button.textContent.endsWith('文字')?'near6-text':'near8-motion';
          if (select.value!==expected+'-1980p120' || !$("source").textContent.includes('没有采集主屏'))
            throw Error('Wrong 16:9 synthetic source');
        }
        if(button.getAttribute("aria-pressed")!=="true" || !$("summary").childElementCount)
          throw Error("Wrong quick selection");
      }
      if(select.value!=="capture63-window-1600p120" || !$("detail").textContent.includes('303.78 ms'))
        throw Error("Invalid selected reference");
      const closest=[...$("jump").children].find(e=>e.textContent.startsWith('最高独立回显'));
      if (!closest) throw Error('Missing echo jump target');
      closest.click();
      if (!$("detail").textContent.includes('303.78 ms')) throw Error('Wrong independent RTT');
      return count;`);
    assert(count>30);
    assert.equal(await js('return $("pair-profile").value;'),'4k60');
    for (const width of [1280,860,390,320]) {
      win.setContentSize(width,860);
      await wait(95);
      await js(`
        const select=$("pair-profile"), details=$("pair-details");
        details.open=true;
        for (const [v,text] of [["1600p120","2560 × 1600"],["1980p120","3520 × 1980"],
                                 ["4k120","3840 × 2160"],["4k60","3840 × 2160"]]) {
          select.value=v;
          select.dispatchEvent(new Event("change"));
          if ($("pair-rows").childElementCount!==2 || $("pair-trials").childElementCount!==8 ||
              !$("pair-context").textContent.includes(text) ||
              !$("pair-context").textContent.includes(v==="1600p120"?"2560 × 1600":"2560 × 1440") ||
              !$("pair-context").textContent.includes(v==="1980p120"||v==="4k120"?"合成":"动画") ||
              !$("pair-rows").textContent.includes("Sunshine") ||
              document.documentElement.scrollWidth>innerWidth+1) throw Error("Incorrect two-Mac table or overflow");
        }
        details.open=false;`);
      const result=await js(`return [innerWidth,document.documentElement.scrollWidth,
        $("a").width,$("b").width,$("source").textContent.length];`);
      assert.equal(result[0],width);
      assert(result[1]<=width+1,'Overflow at '+width+'px: '+result);
      assert(result.slice(2).every(v=>v>0));
      if(width===1280 || width===390) {
        const image=await wc.capturePage();
        fs.mkdirSync(path.join(work,'bench'),{recursive:true});
        fs.writeFileSync(path.join(work,'bench','report-'+width+'.png'),image.toPNG());
        await js('$("pair-profile").closest("section").scrollIntoView({block:"center"})');
        await wait(100);
        const paired=await wc.capturePage();
        fs.writeFileSync(path.join(work,'bench','paired-'+width+'.png'),paired.toPNG());
        await js('$("combined").scrollIntoView({block:"center"})');
        await wait(100);
        const combo=await wc.capturePage();
        fs.writeFileSync(path.join(work,'bench','combo-'+width+'.png'),combo.toPNG());
        await js("window.scrollTo(0,0)");
      }
    }
    const csv=serializeCsv([{elapsedMs:1001,intervalMs:1000,width:3840,height:2160,transport:'metal',
      drawableWidth:1500,drawableHeight:844,ageSamples:58,presentIntervalSamples:57,clockBoundMs:1.45,
      visibleAgeP95Ms:61.43,visibleAgeOver50Pct:13.2,visibleAgeOver100Pct:0,visibleAgeDurationMs:940.6,
      fps:59,presentFps:58,hostSampleId:17,hostSampleAgeMs:20.125,hostIntervalMs:1003.75,rtt:7.5,rttP50Ms:5,rttP95Ms:23.45,rttMaxMs:27,rttSamples:4,
      inputMatched10s:17,inputSuperseded10s:2,inputExpired10s:0,inputPending:1,hostLateMs:37}]);
    async function importTest(data) {
      return js(`const transfer=new DataTransfer();
        transfer.items.add(new File([${JSON.stringify(data)}],"test.csv",{type:"text/csv"}));
        $("file").files=transfer.files;await $("file").onchange();
        return [$("dataset").value,$("err").hidden,$("detail").textContent];`);
    }
    const good=await importTest(csv);
    assert.equal(good[0],'custom');assert(good[1]);assert.match(good[2],/23\.45/);
    assert.match(good[2],/主机采样/);
    assert.match(good[2],/可见帧龄.*帧龄 P9561\.43 ms.*超过 100 ms0\.00 %/);
    assert.match(good[2],/晚于本行结算37 ms.*已回填/);
    assert.doesNotMatch(good[2],/该主机统计可能与本行错位/);
    assert.match(good[2],/接收视频3840 × 2160 px呈现纹理1500 × 844 px/);
    assert.match(good[2],/1003\.75|1,003\.75/);
    assert.match(good[2],/计时标记近 10 秒匹配17 次近 10 秒被取代2 次近 10 秒过期0 次当前等待1 个/);
    assert(await js('return document.documentElement.scrollWidth<=innerWidth+1'));
    const bad=await importTest('invalid,extra\n1,2');
    assert(!bad[1]);assert.equal(bad[2],good[2]);
    // An export taken after rollover starts partway through the session.
    // Verify the first and last retained samples, not just the file parser.
    const full=serializeCsv(Array.from({length:1800},(_,i)=>({
      elapsedMs:(41+i)*1000,intervalMs:1000,frames:(41+i)*120,transport:'metal',
      width:2560,height:1600,drawableWidth:2560,drawableHeight:1600,fps:120,presentFps:120,
      ageSamples:1189,frameAgeMs:15.5,frameAgeP95Ms:23.5,clockBoundMs:.75,
      presentIntervalSamples:1188,presentIntervalMs:8.3,presentIntervalP95Ms:8.7,
      visibleAgeP95Ms:i===0?30.91:i===1799?32.83:31.44,
      visibleAgeOver50Pct:0,visibleAgeOver100Pct:0,visibleAgeDurationMs:9990, displaySync:i===0?false:i===1799?true:null,
    })));
    const rolled=await importTest(full);
    assert.equal(rolled[0],'custom');assert(rolled[1]);
    const endpoints=await js(`
      const slider=$("sample");
      const rows=[Number(slider.max),$("status").textContent];
      for (const n of [0,899,1799]) {
        slider.value=String(n);
        slider.oninput();
        rows.push($("time").textContent,$("detail").textContent);
      }
      return rows;
    `);
    assert.equal(endpoints[0],1799);
    assert.match(endpoints[1],/^1800 /);
    assert.notEqual(endpoints[2],endpoints[6]);
    assert.match(endpoints[3],/垂直同步关/);
    assert.match(endpoints[5],/垂直同步—/);
    assert.match(endpoints[7],/垂直同步开/);
    for (const [i,value] of [[3,/30\.91 ms/],[5,/31\.44 ms/],[7,/32\.83 ms/]]) {
      assert.match(endpoints[i],value);
      assert.doesNotMatch(endpoints[i],/NaN|Infinity|undefined/);
    }
    assert.equal(blocked,0);
    console.log('PASS: 1800 retained samples and three scrubber positions');
    console.log('PASS: '+count+' offline records at four widths, timeline, P95 feedback and import isolation');
  } finally {win.destroy();}
}
