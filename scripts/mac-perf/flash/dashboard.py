"""Create an offline, self-contained view of one strictly paired Flash run.

python3 -B dashboard.py HOST.jsonl VIEWER.jsonl --profile full -o REPORT.html
"""
import argparse
import json
from pathlib import Path

import analyze as a


QUANTILES = ("p50", "p95", "p99")
VIEW = ("visibleAgeMs", "echoMs", "frameIntervalMs", "frameAgeMs", "rttMs",
        "sharpness", "gpuMs", "assemblyMs", "hevcDecodeMs", "patchDecodeMs",
        "renderMs", "decodeToPresentMs", "clockUncertaintyMs")
HOST = ("captureMs", "admissionMs", "hevcMs", "tileCompareMs", "writeMs", "ackMs")


def percent(value):
    return None if value is None else 100*value


def observations(p):
    # Rebuild every field from a numerical whitelist. Never serialize Pair,
    # raw records, run tags, input paths, device information or free text.
    s = p.spec
    values = dict(shown=p.rate("presented"), sent=p.rate("sent", True), received=p.rate("received"),
                  captured=p.rate("captured", True), decoded=p.rate("decoded"),
                  tx=p.mbps(True), rx=p.mbps(), hostCPU=p.host["cpuPct"], viewerCPU=p.viewer["cpuPct"],
                  echo=percent(p.v.get("echoCoverage")), sync=percent(p.v.get("clockCoverage")),
                  span=percent(p.v["visibleDurationMs"]/p.v["ms"]), elapsed=p.v["ms"])
    for key in ("patches", "tileAttempts", "tileFallback", "tileCostFallback", "tileZlib",
                "replaced", "codecDropped", "extraBlocked", "staleReplaced", "hevc"):
        values[key] = p.hc.get(key, 0)
    for key in ("marks", "echoed", "presented", "decoderDropped", "skippedPresent", "pulseMissedSlots"):
        values[key] = p.vc.get(key, 0)
    for key in VIEW:
        values[key] = [p.val(key, q) for q in QUANTILES] + [p.val(key, "n") or 0]
    for key in HOST:
        sample = p.hs.get(key, {})
        values[key] = [sample.get(q) for q in QUANTILES] + [sample.get("n", 0)]
    return dict(scene=s.phase, fps=s.fps, block=s.block, group=s.group, size=p.size(),
                warn=p.warnings(), values=values)


def dashboard(profile, rows):
    data = dict(rows=[observations(row) for row in rows], planned=len(list(a.schedule(profile))),
                groups={k: a.GROUPS[k] for k in a.PROFILES[profile]},
                scenes=a.SCENES, rounds=1 if profile == "pilot" else 2)
    payload = json.dumps(data, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
    return PAGE.replace("__METRICS__", payload.replace("<", "\\u003c").replace(">", "\\u003e"))


PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Uni Remote · 无屏 4K 性能对照</title>
<style>
:root{--ink:#172d45;--blue:#215bcb;--green:#087b71;--muted:#5d7188;--line:#dce5ef;--gold:#945400}
*{box-sizing:border-box}body{margin:0;background:#f2f6fa;color:var(--ink);font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1216px;margin:auto;padding:32px 32px 56px}header,.row,.controls,nav,.legend{display:flex;align-items:center;flex-wrap:wrap;gap:12px}
header,.row{justify-content:space-between}strong{font-weight:650}header strong{color:var(--blue);font-size:16px}
h1,h2,p{margin:0}h1{font-size:clamp(25px,4vw,36px);margin:14px 0 2px;letter-spacing:-.03em}h2{font-size:18px}
p,small,header span,.legend{color:var(--muted)}small{font-size:12px}
section{background:#fff;border:1px solid var(--line);padding:22px 26px;margin-top:17px;border-radius:16px;box-shadow:0 3px 10px #273a6405}
.controls{margin:24px 0 8px;justify-content:space-between}nav{gap:3px;padding:4px;background:#e3ebf3;border-radius:10px}
button,select{font:inherit;color:var(--ink);background:none;border:none;padding:6px 14px;border-radius:7px;cursor:pointer}
select{border:1px solid #bccbdd;background:white}button[aria-pressed=true]{background:#fff;color:var(--blue);font-weight:650;box-shadow:0 1px 4px #2a49651a}
button:hover{color:var(--blue)}:focus-visible{outline:3px solid #84adf7;outline-offset:2px}
.legend{font-size:13px;margin:12px 0}.legend span{display:flex;align-items:center;gap:6px}
.dot{display:inline-block;width:9px;height:9px;background:var(--blue);border-radius:3px}.b2{background:var(--green)}
.entry{display:grid;grid-template-columns:125px 1fr;gap:10px;align-items:center;border-top:1px solid #edf1f5;padding:10px 0}
.bar{display:grid;align-items:center;gap:13px;grid-template-columns:1fr 102px 104px;font-size:13px;min-height:24px;text-align:right}
.track{height:10px;border-radius:4px;background:#eef3f8;overflow:hidden}.fill{height:100%;border-radius:inherit}
.b1{background:var(--blue)}.ink1{color:var(--blue)}.ink2{color:var(--green)}.caution{color:var(--gold)}
.clip{overflow-x:auto;margin-top:8px}table{border-collapse:collapse;width:100%;white-space:nowrap;text-align:right}
th,td{padding:9px 10px;border-bottom:1px solid #e8edf4}th{font-size:12px;color:var(--muted);font-weight:550}
td:first-child,th:first-child{position:sticky;left:0;text-align:left;background:white;padding-left:0;font-weight:550}
.note{margin-top:12px;font-size:13px}.warn{background:#fff9ec;border:1px solid #eddfbb;color:#75440c;border-radius:10px;padding:12px 16px;margin-top:12px}
details{margin-top:16px}summary{cursor:pointer;font-weight:600}li{margin:5px 0}footer{margin-top:20px;color:var(--muted);font-size:13px}
@media(max-width:720px){main{padding:14px}section{padding:16px}.controls{gap:8px}button{padding:6px 10px}.entry{grid-template-columns:1fr;gap:3px}.bar{grid-template-columns:1fr 85px 83px;gap:7px}.legend{gap:8px}nav{max-width:100%}}
@media print{main{padding:0}body{background:white}section{box-shadow:none}.entry,tr{break-inside:avoid}.clip{overflow:visible}table{font-size:11px}th,td{padding:5px}.fill{print-color-adjust:exact}}
</style></head><body><main>
<header><strong>Uni Remote</strong><span id="meta"></span></header>
<h1>无屏 4K 性能对照</h1>
<p id="intro">在同一场景、同一目标帧率下比较。正序和反序各自对照本轮基线，保留两轮差异。</p>
<div class="controls">
<nav aria-label="场景" id="scene"></nav><nav aria-label="目标帧率" id="fps"></nav>
<nav aria-label="分位数" id="quantile"></nav></div>
<section>
<div class="row"><h2 id="heading" aria-live="polite"></h2><label>对比指标　<select id="metric"></select></label></div>
<div class="legend"><span><i class="dot"></i>正序</span><span id="second"><i class="dot b2"></i>反序</span><span id="geometry"></span></div>
<div id="chart"></div><p id="hint" class="note"></p>
<div id="warning"></div>
</section>
<section><div class="row"><h2>同场景明细</h2><nav aria-label="明细分类" id="tab"></nav></div>
<div class="clip" tabindex="0" role="region" aria-label="实现和轮次对比表"><table id="grid"></table></div>
<p class="note" id="tableNote"></p></section>
<section><h2>读数范围</h2><div id="quality"></div>
<details><summary>测量方式和边界</summary>
<ul><li>源视频为 3840 × 2160，绘制尺寸取自 Metal 真实呈现回调。呈现 FPS 按实际显示帧数和主控采样时长计算。</li>
<li>可见帧龄按停留时长加权，使用校时有效且不超过 500 ms 的已闭合区间。帧间隔保留长停顿。</li>
<li>事件回显测量数字脉冲发出到该标记首次呈现，包含受控场景的反馈。未测真实鼠标、任意应用响应或面板扫描。每 100 ms 最多发一次，最后 200 ms 等待回显。</li>
<li>CPU 为各端主进程占用，100% 对应一个逻辑核。GPU 是主控 Metal 命令耗时。带宽包含应用帧头与视频载荷，未计 TLS 和链路开销。</li>
<li>细线对比度是已解码画面中固定细线的明暗对比，不能替代真实文字可读性。分块仅对变化块无损，整帧沿用 HEVC。</li>
<li>基线使用 Node TLS。最新帧和分块分别单独启用，组合组同时启用这两者。原生 TLS 和 QUIC 共用网络框架。QUIC 是一条持久可靠流。</li>
</ul></details></section>
<footer>本地离线报告 · 仅包含经核对的数值汇总 · — 表示无有效读数</footer>
<noscript>请在允许本地脚本的浏览器中打开这份离线报告。</noscript>
</main><script type="application/json" id="measurements">__METRICS__</script>
<script>
'use strict';
const el=id=>document.getElementById(id), data=JSON.parse(el('measurements').textContent);
const state={scene:2,fps:120,quantile:1,metric:'visibleAgeMs',tab:0};
const names=Object.keys(data.groups), blocks=data.rounds===2?[1,2]:[1];
const label=b=>b===1?'正序':'反序';
const fields={
 visibleAgeMs:['可见帧龄','ms'],echoMs:['事件回显','ms'],frameIntervalMs:['帧间隔','ms'],
 shown:['实际呈现','FPS'],frameAgeMs:['帧龄','ms'],hostCPU:['主机 CPU','%'],viewerCPU:['主控 CPU','%'],
 tx:['发送带宽','Mbps'],rx:['接收带宽','Mbps'],gpuMs:['GPU 命令','ms'],sharpness:['细线对比度','%'],
 patches:['分块帧','次'],tileAttempts:['分块尝试','次'],echo:['回显覆盖','%'],sync:['校时覆盖','%'],
 span:['有效时长占比','%'],rttMs:['视频 RTT','ms'],clockUncertaintyMs:['校时半往返','ms'],
 captureMs:['显示至采集','ms'],admissionMs:['采集至提交','ms'],hevcMs:['HEVC 编码','ms'],
 tileCompareMs:['分块比较','ms'],assemblyMs:['组帧','ms'],hevcDecodeMs:['HEVC 解码','ms'],
 patchDecodeMs:['分块解码','ms'],renderMs:['提交至呈现','ms'],decodeToPresentMs:['解码至呈现','ms'],
 writeMs:['编码至写出','ms'],ackMs:['编码至确认','ms'],captured:['采集','FPS'],sent:['发送','FPS'],
 received:['接收','FPS'],decoded:['解码','FPS'],replaced:['采集替换','次'],codecDropped:['编码丢弃','次'],
 decoderDropped:['解码丢弃','次'],skippedPresent:['呈现前覆盖','次'],extraBlocked:['额外限流','次'],
 staleReplaced:['过期替换','次'],tileFallback:['回退','次'],tileCostFallback:['成本回退','次'],
 tileZlib:['压缩','次'],hevc:['HEVC 帧','次'],marks:['已登记','次'],echoed:['已回显','次'],
 pulseMissedSlots:['漏时隙','次'],presented:['呈现帧','次'],elapsed:['采样时长','ms']
};
const tabs=[
 ['交互','shown','visibleAgeMs','echoMs','frameIntervalMs','frameAgeMs','rttMs'],
 ['资源','hostCPU','viewerCPU','tx','rx','gpuMs','sharpness'],
 ['分块','tileAttempts','patches','tileFallback','tileCostFallback','tileZlib','hevc'],
 ['帧率','captured','sent','received','decoded','shown','presented'],
 ['丢帧','replaced','codecDropped','decoderDropped','skippedPresent','extraBlocked','staleReplaced'],
 ['覆盖','marks','echoed','pulseMissedSlots','echo','sync','span']
];
const qname=()=>['P50','P95','P99'][state.quantile];
function buttons(id,choices){
  choices.forEach(([key,title])=>{
    const btn=document.createElement('button');btn.textContent=title;
    btn.onclick=()=>{state[id]=key;render()};btn.dataset.value=String(key);el(id).append(btn);
  });
}
buttons('scene',data.scenes.map((x,i)=>[i+1,x]));buttons('fps',[[60,'60 FPS'],[120,'120 FPS']]);
buttons('quantile',[[0,'P50'],[1,'P95'],[2,'P99']]);buttons('tab',tabs.map((v,i)=>[i,v[0]]));
for(const [key,[name,unit]] of Object.entries(fields))el('metric').add(new Option(name+' · '+unit,key));
el('metric').onchange=e=>{state.metric=e.target.value;render()};
if(data.rounds===1){el('second').remove();el('intro').textContent='单轮短试用于核对链路。样本较少，尾部延迟仅作参考。'}
const partial=data.rows.length<data.planned;
if(partial){
  el('intro').className='warn';
  el('intro').textContent='本次运行中断，未完成的场景显示为「未运行」。只展示同一场次的配对记录，不能据此确认完整方案的收益。';
}
el('meta').textContent='3840 × 2160　·　'+data.rows.length+'/'+data.planned+' 个双端采样窗口　·　'+(partial?'中断记录':data.rounds===2?'正反两轮':'单轮短试');
const unavailable=Object.fromEntries(Object.entries(data.rows[0].values).map(([key,val])=>[key,Array.isArray(val)?[null,null,null,0]:null]));
const read=(r,k)=>Array.isArray(r.values[k])?r.values[k][state.quantile]:r.values[k];
const fmt=(v,k)=>v==null?'—':v.toFixed(fields[k][1]==='次'?0:2);
const size=r=>r.size?r.size.join(' × '):'缺测或变化';
function render(){
  document.querySelectorAll('nav').forEach(g=>Array.from(g.children).forEach(b=>b.setAttribute('aria-pressed',b.dataset.value===String(state[g.id]))));
  const observed=data.rows.filter(r=>r.scene===state.scene&&r.fps===state.fps);
  const row=(g,b)=>observed.find(r=>r.group===g&&r.block===b)||{group:g,block:b,missing:true,values:unavailable},k=state.metric;
  const rows=names.flatMap(g=>blocks.map(b=>row(g,b)));
  const [title,unit]=fields[k],dist=Array.isArray(rows[0].values[k]);
  const prefix=dist?qname()+' ':'';
  const values=rows.map(r=>read(r,k)).filter(Number.isFinite),hi=Math.max(0.001,...values);
  const stable=observed.length>0 && observed.every(r=>r.size && size(r)===size(observed[0]));
  const scarce=r=>dist&&r.values[k][3]<[10,20,100][state.quantile];
  const diff=(r,ref)=>{
    const x=read(r,k),y=read(ref,k);
    if(x==null||y==null||!r.size||size(r)!==size(ref))return '—';
    const d=x-y;return (d>0?'+':'')+fmt(d,k);
  };
  const direction=unit==='ms'&&k!=='elapsed'?' ↓':(k==='shown'||k==='sharpness'?' ↑':'');
  el('heading').textContent=data.scenes[state.scene-1]+' · '+state.fps+' FPS · '+prefix+title+' ('+unit+')'+direction;
  el('geometry').textContent=stable?'绘制 '+size(observed[0]):'绘制尺寸不一致或缺测，详见下方';
  el('chart').innerHTML=names.map(g=>'<div class="entry"><strong>'+data.groups[g]+'</strong><div>'+blocks.map(b=>{
    const r=row(g,b),v=read(r,k),d=r.missing?'未运行':g==='base'?'基线':diff(r,row('base',b));
    const tip=dist?'有效样本 '+r.values[k][3]:'';
    return '<div class="bar" title="'+label(b)+' '+tip+'"><div class="track"><div class="fill b'+b+'" style="width:'+(v==null?0:100*v/hi)+'%"></div></div><strong class="ink'+b+'">'+label(b)+' '+fmt(v,k)+'</strong><small>'+d+'</small></div>';
  }).join('')+'</div></div>').join('');
  const more=names.includes('quic')&&names.includes('tcp')?'　QUIC 相对原生 TLS　'+blocks.map(b=>label(b)+' '+diff(row('quic',b),row('tcp',b))).join('，'):'';
  el('hint').textContent='右列为同轮相对基线的差值，百分比按百分点计算。'+(direction===' ↓'?'越低越好。':direction?'越高越好。':'')+more;
  const warnings=[];
  if(!stable)warnings.push('绘制尺寸缺失或变化，尺寸不匹配时不计算差值。');
  if(rows.length>observed.length)warnings.push('本场景缺少 '+(rows.length-observed.length)+' 组对照。');
  if(observed.some(r=>!r.values.presented))warnings.push('存在无呈现的采样窗口。');
  if(observed.some(r=>r.values.echo==null||r.values.echo<90||r.values.sync==null||r.values.sync<95||r.values.span<80))warnings.push('部分窗口覆盖不足。');
  if(observed.some(scarce))warnings.push(prefix+'样本少于 '+[10,20,100][state.quantile]+'，谨慎解读。');
  if(values.length<observed.length)warnings.push('所选指标部分缺测。');
  el('warning').className=warnings.length?'warn':'';
  el('warning').textContent=warnings.join(' ');
  const keys=tabs[state.tab].slice(1);
  const sorted=rows;
  el('grid').innerHTML='<thead><tr><th>实现</th><th>轮次</th>'+keys.map(x=>'<th>'+fields[x][0]+'<br><small>'+(Array.isArray(rows[0].values[x])?qname()+' ':'')+fields[x][1]+'</small></th>').join('')+'</tr></thead><tbody>'+
    sorted.map(r=>'<tr><td>'+data.groups[r.group]+'</td><td class="ink'+r.block+'">'+label(r.block)+'</td>'+keys.map(x=>'<td>'+fmt(read(r,x),x)+'</td>').join('')+'</tr>').join('')+'</tbody>';
  el('tableNote').textContent='分位数只影响时间分布和细线对比度。帧率、带宽、CPU、计数和覆盖率按窗口展示。';
  el('quality').replaceChildren();
  for(const r of sorted){
    const node=document.createElement('p');node.className='note';
    if(r.missing){node.textContent=data.groups[r.group]+' · '+label(r.block)+'　未运行';el('quality').append(node);continue}
    const n=dist?' · '+title+'样本 '+r.values[k][3]:'';
    node.textContent=data.groups[r.group]+' · '+label(r.block)+'　'+size(r)+'　'+fmt(r.values.elapsed,'elapsed')+' ms'+n+'　回显 '+r.values.echoed+'/'+r.values.marks+'　校时 '+fmt(r.values.sync,'sync')+'%';
    if(r.warn!=='—'){const warning=document.createElement('span');warning.className='caution';warning.textContent='　'+r.warn;node.append(warning)}
    el('quality').append(node);
  }
}
render();
</script></body></html>
"""


def main():
    parser = argparse.ArgumentParser(description="生成无屏双机实验的本地单文件报告")
    parser.add_argument("host", type=Path)
    parser.add_argument("viewer", type=Path)
    parser.add_argument("--profile", choices=a.PROFILES)
    parser.add_argument("--partial", action="store_true", help="显式允许中断后两端顺序一致的前缀")
    parser.add_argument("-o", "--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        a.require(all(p.is_file() and not p.is_symlink() for p in (args.host, args.viewer))
                  and not args.host.samefile(args.viewer), "须提供两个独立的普通文件")
        with args.host.open("rb") as h, args.viewer.open("rb") as v:
            result = dashboard(*a.pair_rows(a.bounded_lines(h), a.bounded_lines(v), args.profile, args.partial))
        with args.output.open("x", encoding="utf-8") as stream:
            stream.write(result)
    except ValueError as error:
        parser.error(str(error))
    except OSError:
        parser.error("文件不可读或输出文件已存在")


if __name__ == "__main__":
    main()
