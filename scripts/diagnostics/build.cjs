'use strict';
const {readFileSync, readdirSync, mkdirSync, writeFileSync} = require('node:fs');
const path = require('node:path');
const {CSV_COLUMNS, MAX_ROWS, APPROVED_CODECS, APPROVED_LIMITATIONS} = require('../../src/main/report.cjs');
const {parseSession} = require('./parse.cjs');
const schema = {CSV_COLUMNS, MAX_ROWS, APPROVED_CODECS, APPROVED_LIMITATIONS};
const root = path.resolve(__dirname, '../..');
const read = file => readFileSync(path.join(__dirname, file), 'utf8');
const doc = file => readFileSync(path.join(root, 'docs', file), 'utf8');

// Input is restricted to the numeric, de-identified native benchmark tables.
function table(file) {
  const [header, ...lines] = doc(file).trim().split(/\r?\n/);
  const keys = header.split(',');
  if (keys[0] !== 'run' || keys.some(k => !/^[A-Za-z]+[0-9]*$/.test(k))) throw Error(file);
  return lines.map(line => {
    const cells = line.split(',');
    if (keys.length !== cells.length || !/^[A-E]$/.test(cells[0])) throw Error(file);
    const result = {run: cells[0]};
    for (let i = 1; i < cells.length; i++) {
      if (cells[i] && !Number.isFinite(Number(cells[i]))) throw Error(file);
      result[keys[i]] = cells[i] ? Number(cells[i]) : null;
    }
    return result;
  });
}

function comparisons() {
  const [header, ...lines] = doc('mac-components.csv').trim().split(/\r?\n/);
  const [extraHeader, ...extra] = doc('mac-retina-components.csv').trim().split(/\r?\n/);
  if (header!==extraHeader || extra.length!==8) throw Error('Incomplete display-size comparison');
  const [renderHeader,...render] = doc('mac-retina-presentation.csv').trim().split(/\r?\n/);
  if (header!==renderHeader || render.length!==4) throw Error('Incomplete Metal presentation comparison');
  lines.push(...extra,...render);
  const keys = header.split(',');
  const labels = {
    stage: /^(encode|present)$/, workload:/^(text|motion|retina-motion|retina-text|retina-presentation|1280x720|2304x1296|1280x720-sync)$/,
    reference:/^(moonlight|sunshine)$/, codec:/^(h264|hevc|NV12)$/, verdict:/^[a-z0-9+]+$/
  };
  if (keys.some(k=>!/^[a-z][a-z0-9]*$/i.test(k))) throw Error('Invalid component columns');
  return lines.map(line=>{
    const cells=line.split(',');
    if (cells.length!==keys.length) throw Error('Invalid component row');
    return Object.fromEntries(keys.map((k,i)=>{
      const v=cells[i];
      if (Object.hasOwn(labels,k) && labels[k].test(v)) return [k,v];
      if (v==='') return [k,null];
      if (!Number.isFinite(Number(v))) throw Error('Invalid '+k);
      return [k,Number(v)];
    }));
  });
}

function sampleArchive(files, readCsv) {
  const samples = {};
  const legacy = /^(?:final[1-9]\d*-(?:motion|text)|real(?:-[a-z0-9]+)?|sustain-[a-z0-9-]+)-((?:4k|1440p)(?:60|120)|desktop)\.csv$/;
  const capture = /^capture[1-9]\d*-window-((?:4k|1440p|1600p)(?:60|120))\.csv$/;
  const near = /^near[1-9]\d*-(?:motion|text)-(1440p120|1980p120|4k120)\.csv$/;
  const retina = /^retina[1-9]\d*-(?:motion|text)-((?:1600p|1964p)(?:60|120))\.csv$/;
  const replay = /^replay[1-9]\d?-(?:normal|controlled)-(tall|wide)-(?:uni|sunshine|adaptive)-(1600p60|1600p120|1440p60|4k60)\.csv$/;
  const sizes = {'4k':[3840,2160], '1440p':[2560,1440], '1600p':[2560,1600], '1964p':[3024,1964],'1980p':[3520,1980]};
  for (const file of [...files].sort((a,b)=>a.localeCompare(b,'en',{numeric:true}))) {
    const trial = file.match(replay);
    if (trial && (trial[1] === 'tall') !== trial[2].startsWith('1600p')) continue;
    const checked = trial?.[2] || file.match(near)?.[1] || file.match(retina)?.[1] || file.match(capture)?.[1];
    const profile = checked || file.match(legacy)?.[1];
    if (!profile || (profile === 'desktop' && !file.startsWith('real'))) continue;
    const data = parseSession(readCsv(file), schema);
    if (data.some(r => r.transport !== 'metal')) throw Error(file);
    if (checked) {
      // Verify every sample, including warmup, before combining matched runs.
      const [width, height] = sizes[profile.replace(/(60|120)$/, '')];
      if (data.some(r => r.width !== width || r.height !== height)) throw Error(file);
    }
    samples[file.slice(0,-4)] = data;
  }
  return samples;
}

// Only bind the separate developer test to its exact steady sample intervals.
// Keep these fields out of the regular application's data and import schema.
function attachEchoes(raw,samples,followup=false) {
  const [header,...lines]=raw.trim().split(/\r?\n/);
  if (header!=='group,profile,startMs,endMs,presentFps,transitP95Ms,echoSamples,echoOver20Ms,echoMaxMs')
    throw Error('Unknown timing table');
  const trial=followup==='animation' ? /^capture(?:8[2-9]|9[01])-window-1600p(?:60|120)$/ : followup ?
    /^capture(?:(?:6[6-9]|7[89]|8[01])-window-(?:1440p60|4k60)|7[0-7]-window-1600p(?:60|120))$/ :
    /^capture(?:(?:62|65)-window-(?:1440p60|4k60)|(?:63|64)-window-1600p(?:60|120))$/;
  const expected=new Map(Object.keys(samples).filter(k=>trial.test(k)).map(k=>[k,2]));
  const results=[];
  for(const line of lines) {
    const [group,profile,...v]=line.split(',');
    const key=group+'-'+profile;
    const i=expected.get(key);
    if (!i || i>=samples[key].length || v.length!==7 ||
        v.some(c=>c!=='' && (!/^\d{1,9}(?:\.\d{1,18})?$/.test(c) || !Number.isFinite(+c))))
      throw Error('Unexpected timing row');
    const [start,end,fps,transit,count,slow,max]=v.map(c=>c===''?null:Number(c));
    const prev=samples[key][i-1], current=samples[key][i];
    if (start!==prev.elapsedMs-80 || end!==current.elapsedMs-80 || start>=end ||
        fps==null || !Number.isFinite(current.presentFps) || Math.abs(fps-current.presentFps)>.00051 ||
        transit!==current.transitP95Ms || !Number.isInteger(count) || count>450 ||
        (count===0 ? (slow!=null || max!=null) :
          (!Number.isInteger(slow) || slow>count || max==null || max>5000 || (slow>0)!==(max>20))))
      throw Error('Inconsistent echo or frame timing');
    results.push([current,{echoSamples:count,echoOver20Ms:slow,echoMaxMs:max}]);
    expected.set(key,i+1);
  }
  if (!results.length || [...expected].some(([key,i])=>i!==samples[key].length))
    throw Error('Missing echo intervals');
  for (const [sample,observed] of results) Object.assign(sample,observed);
}

function combinationTable(text, followup=false) {
  const header='encoder,renderer,scenario,profile,fps,width,height,drawableWidth,drawableHeight,'+
    'presentFps,ageP50,ageP95,intervalP95,freshP50,freshP95,freshAfterLong,'+
    'captureToReceiveP95,decodeP95,presentWaitP95';
  const [actual,...lines]=text.trim().split(/\r?\n/);
  const keys=header.split(',');
  if (header!==actual || lines.length!==(followup?2:20)) throw Error('Incomplete combined comparison');
  const seen=new Set();
  return lines.map(line=>{
    const fields=line.split(',');
    const [encoder,renderer,scenario,profile,fps]=fields;
    const key=fields.slice(0,5).join('-');
    const tall=profile==='1600';
    if (fields.length!==keys.length || seen.has(key) || !['uni','sunshine'].includes(encoder) ||
        !['uni','moonlight'].includes(renderer) || !['normal','controlled'].includes(scenario) ||
        (!tall && profile!=='4k') || !['60','120'].includes(fps) ||
        (followup && (!tall || fps!=='120' || scenario!=='controlled')) ||
        ((followup || !(tall && fps==='120')) && (encoder==='uni')!==(renderer==='uni')) ||
        fields.slice(5,9).join(',')!==(tall?'2560,1600,2560,1600':'3840,2160,2560,1440'))
      throw Error('Wrong comparison condition');
    seen.add(key);
    const result={encoder,renderer,scenario,profile};
    for(let i=4;i<keys.length;i++) {
      const k=keys[i],v=fields[i];
      if (scenario==='normal' && k.startsWith('fresh')) {
        if (v!=='') throw Error('Unexpected recovery measurement');
        result[k]=null;
      } else if (!/^\d{1,5}(?:\.\d{1,12})?$/.test(v) || +v>30000) {
        throw Error('Invalid combined comparison value');
      } else result[k]=Number(v);
    }
    if (!(result.presentFps>0 && result.presentFps<=result.fps+1) ||
        result.ageP95<result.ageP50 || result.freshP95<result.freshP50)
      throw Error('Invalid combined timing');
    return result;
  });
}

function sweptTable(text) {
  // This protocol belongs to the offline 251 ms experiment, never to the app.
  const header='encoder,renderer,scenario,profile,fps,repeats,presentFps,ageP50,ageP95,intervalP95,'+
    'freshP95,freshAfterLong,heldMeanMs,heldP50Ms,heldP95Ms,heldP99Ms,heldOver50Pct,heldOver100Pct,'+
    'firstCaptureBeforeMs,firstVisibleAfterMs,holds,merges,timeouts,staleAtOpen';
  const [actual,...lines]=text.trim().split(/\r?\n/),keys=header.split(',');
  if(actual!==header || lines.length!==14) throw Error('Incomplete 251 ms experiment');
  const remaining=new Set();
  for(const size of ['1600','4k']) {
    for(const hz of ['60','120'])
      for(const mode of (hz==='60'?['uni','sunshine']:['uni','sunshine','burst']))
        remaining.add([mode,'swept',size,hz].join('/'));
    for(const mode of ['uni','burst']) remaining.add([mode,'normal',size,120].join('/'));
  }
  return lines.map(line=>{
    const values=line.split(',');
    const [encoder,renderer,scenario,profile,fps]=values;
    const swept=scenario==='swept',experiment=encoder==='burst';
    if(values.length!==keys.length || !remaining.delete([encoder,scenario,profile,fps].join('/')) ||
        renderer!==(encoder==='sunshine'?'moonlight':'uni')) throw Error('Mismatched sweep case');
    const row={encoder:experiment?'uni':encoder,renderer:experiment?'burst':renderer,scenario,profile,
      drawableWidth:2560,drawableHeight:profile==='4k'?1440:1600};
    for(let i=4;i<keys.length;i++) {
      const k=keys[i],v=values[i];
      const blank=(!swept && [10,11,18,19,23].includes(i)) || (!experiment && [20,21,22].includes(i));
      if(blank ? v!=='' : !/^\d{1,5}(?:\.\d{1,10})?$/.test(v) || +v>30000)
        throw Error('Invalid swept value');
      row[k]=blank?null:+v;
    }
    if(row.repeats!==(swept?(row.fps===120?6:4):2) || !row.presentFps || row.presentFps>row.fps+1 ||
        row.ageP95<row.ageP50 || row.heldP50Ms>row.heldP95Ms || row.heldP95Ms>row.heldP99Ms ||
        row.heldOver100Pct>row.heldOver50Pct || row.heldOver50Pct>100 ||
        (swept && row.staleAtOpen>54) || (experiment && (row.holds<row.merges || row.holds<row.timeouts)))
      throw Error('Inconsistent swept summary');
    return row;
  });
}

function build() {
  const runs = table('mac-native.csv');
  const frames = table('mac-native-frames.csv');
  const session = parseSession(doc('mac-session.csv'), schema);
  for (const run of runs) {
    run.frames = frames.filter(f => f.run === run.run);
    if (run.steadyFrames !== run.frames.length || run.frames.some((f, i) =>
      f.elapsedMs == null || (i && f.elapsedMs < run.frames[i-1].elapsedMs))) throw Error(run.run);
  }
  const samples = sampleArchive(readdirSync(path.join(root,'docs/mac-sessions')), file=>doc('mac-sessions/'+file));
  attachEchoes(doc('mac-echo-windows.csv'),samples);
  attachEchoes(doc('mac-echo-followup-windows.csv'),samples,true);
  attachEchoes(doc('mac-echo-animation-windows.csv'),samples,'animation');
  const combined=combinationTable(doc('mac-combined.csv'));
  const repeatHigh=combinationTable(doc('mac-combined-repeat.csv'),true);
  const swept=sweptTable(doc('mac-swept.csv'));
  const json = JSON.stringify({schema, runs, session, samples, comparisons:comparisons(), combined, repeatHigh, swept}).replaceAll('<', '\\u003c');
  return read('report.html')
    .replace('<!--DATA-->', () => json)
    .replace('/*PARSE*/', () => read('parse.cjs'))
    .replace('/*VIEW*/', () => read('viewer.mjs'));
}

if (require.main === module) {
  const file = path.join(root, 'work', 'Uni-Remote-Performance.html');
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, build());
  console.log(file);
}
module.exports = {build, sampleArchive, attachEchoes, combinationTable, sweptTable};
