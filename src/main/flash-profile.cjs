'use strict';

// There is no user-supplied timing or action program on the wire. Both
// sides rebuild the same finite schedule and compare its digest. Full and
// codec use a second, reversed block so each option runs at both ends.
const variants=Object.freeze({
  base:[0,'node'],fresh:[1,'node'],tiles:[2,'node'],tcp:[0,'tls'],quic:[0,'quic'],
  combined:[3,'node']
});
const groups=Object.freeze({
  pilot:['base','fresh','tiles','tcp','quic'],
  full:['base','fresh','tiles','tcp','quic','combined'],
  codec:['base','fresh','tiles','combined'],
  network:['base','tcp','quic']
});
function profile(name) {
  if (typeof name!=='string' || !Object.hasOwn(groups,name)) throw Error('对照方案无效。');
  const plan=[];
  const quick=name==='pilot';
  const choices=groups[name];
  for (let i=0;i<choices.length;i++) {
    const [mode,path]=variants[choices[i]];
    for (const fps of (i%2===0?[60,120]:[120,60])) {
      plan.push({mode,path,fps,warmupMs:quick?650:1250,durationMs:quick?1500:4250});
    }
  }
  if (!quick) plan.push(...plan.slice().reverse().map(entry=>({...entry})));
  return plan;
}

function eligible(link,selected,plan) {
  return typeof plan==='string' && Object.hasOwn(groups,plan) && selected?.virtual===true &&
    selected.width===3840 && selected.height===2160 && selected.fps===120 &&
    selected.cursorMode==='local' && link?.ready===true && link.trustedReconnect===true &&
    link.nativeVideo===true && link.independentDisplay===true &&
    link.loginRequired===false && !link.firstLogin && link.peer?.platform==='darwin';
}

// Write only numeric aggregates and fixed locally generated enum values.
// The trial launcher supplies a private file as stdout. No app profile data,
// addresses, certificates, trial secrets or content go to either log.
function record(value) {
  try {require('node:fs').writeSync(1,JSON.stringify(value)+'\n');} catch {}
}

function openTrials({native,role,profileName,options,onPhase,onComplete,authorized,log=record}) {
  const server=role==='host';
  if ((!server && role!=='viewer') || options.authentication!==false || !authorized() ||
      !native?.trialLib || options.format?.width!==3840 || options.format?.height!==2160 ||
      options.format.fps!==120 || options.format.codec!=='H265') throw Error('无屏对照条件已变化。');
  const plan=profile(profileName);
  const {runTrials}=require('./flash-run.cjs');
  let active=true,tag;
  const run=runTrials({
    control:options.socket,server,lib:native.trialLib,plan,sourceHz:options.sourceHz,displayId:options.displayId>>>0,
    authentication:false,
    openVideo({socket,mode,fps,ready,error}) {
      if (!authorized()) throw Error('实验会话已取消。');
      const format={width:3840,height:2160,codec:'H265',fps,kbps:fps===120?100000:60000};
      return native({...options,format,socket,trialMode:mode,onReady:ready,onError:error,
        ...(server?{localCursor:true}:{})});
    },
    onReady:options.onReady,
    onRetry(details,runTag) {
      if (!authorized()) throw Error('实验已结束。');
      const {trial,phase,reason,attempt}=details;
      if (!Number.isInteger(trial) || trial<1 || trial>plan.length || !Number.isInteger(phase) ||
          phase<1 || phase>4 || !['hidden','changed','noPresent'].includes(reason) ||
          ![1,2].includes(attempt)) throw Error('重测信息无效。');
      log({trialRetry:{trial,phase,reason,attempt},runTag,profile:profileName});
    },
    onPhase(stage,runTag) {
      if (!authorized()) throw Error('实验环境已变化。');
      tag=runTag;
      log({trialStage:stage,runTag,profile:profileName});
      onPhase(stage);
    },
    onResult:(sample)=>{if (authorized()) log({trialResult:sample});},
    onError(error,runTag) {
      active=false;
      const code=/^无屏性能对照已停止（(\d{1,4})）。$/.exec(error?.message)?.[1];
      log({trialFailure:Number(code||0),runTag,profile:profileName});
      const reason={
        4:'被控端不再满足无屏或测试窗口可见条件。',
        13:'未能创建无屏测试面板。',
        14:'被控端的测试面板未能显示。',
        16:'等待真实呈现超时，请保持主控窗口可见。',
        17:'主控窗口长时间不可见，已停止对照。',
        18:'同一场景连续重测仍未能有效显示。',
        19:'无法核实主控窗口的可见状态。'
      }[code];
      options.onError(Error(reason || '无屏性能对照已停止（'+(code||0)+'）。'));
    },
    onEnd(_,runTag) {
      active=false;
      log({trialDone:1,runTag,profile:profileName});
      if (server) setTimeout(onComplete,1200).unref();
      else onComplete();
    }
  });
  return {...run,stop() {
    if (active) log({trialAborted:1,runTag:tag,profile:profileName});
    active=false;
    run.stop();
  }};
}
module.exports={profile,eligible,openTrials};
