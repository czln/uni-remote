'use strict';
const {writeFile}=require('node:fs/promises');
const {serializeCsvAsync,serializeCsvChunks,MAX_ROWS}=require('./report.cjs');
const {validRequest,createPulls,TransferError}=require('./export-chunks.cjs');

function viewing(s,id) {
  return typeof id==='string' && !!id && s && !s.authentication &&
    s.id===id && s.role==='viewer' && s.phase==='streaming';
}

// Only a local viewer can invoke the native Save dialog. Never take a path
// from the renderer or a remote peer, and never replace an existing file.
function createExporter({getSession,pick,notify,request}) {
  let current;
  async function exportStats(id,payload) {
    const session=getSession();
    if (!viewing(session,id)) return;
    // The packaged app uses only the pull protocol. Keep the in-process
    // array interface for existing CPU fixtures without an IPC transport.
    if (request ? !validRequest(payload) :
        !Array.isArray(payload) || !payload.length || payload.length>MAX_ROWS) return;
    const token=request ? payload.token : undefined;
    const reply=message=>request ? notify(id,message,token) : notify(id,message);
    if (current) {
      if (current.id!==id || current.token!==token) reply('上一份采样仍在保存，请稍后重试。');
      return;
    }
    const tx=current={id,token,canceled:false};
    const active=()=>{
      const live=getSession();
      return current===tx && !tx.canceled && (!request || session===live) && viewing(live,id);
    };
    if (request) tx.pulls=createPulls(id,payload,request,active);
    try {
      const {filePath,canceled}=await pick({
        title:'导出本次会话性能数据',
        defaultPath:'Uni-Remote-'+new Date().toISOString().replace(/[:.]/g,'-')+'.csv',
        filters:[{name:'性能采样 CSV',extensions:['csv']}]
      });
      if (!active()) return;
      if (canceled || !filePath) return reply('');
      if (!/\.csv$/i.test(filePath)) return reply('请选择 .csv 文件名。');
      const csv=request ? await serializeCsvChunks(tx.pulls.read(),active)
        : await serializeCsvAsync(payload,active);
      if (csv===null || !active()) return;
      await writeFile(filePath,csv,{encoding:'utf8',mode:0o600,flag:'wx'});
      if (active()) reply('已导出本次会话的性能采样。');
    } catch(error) {
      if (!active()) return;
      if (error instanceof TransferError) return reply('采样传输中断或超时，请重新导出。');
      reply(error?.code==='EEXIST' ?
        '文件已存在，请改用新文件名导出。' : '无法保存采样，请检查位置和写入权限。');
    } finally {current=undefined;}
  }
  exportStats.chunk=(id,payload)=>current?.pulls?.chunk(id,payload);
  exportStats.cancel=function(id,payload) {
    if (!current) return;
    // Only a local session teardown calls cancel with no arguments.
    if (arguments.length && (!current.token || id!==current.id || payload?.token!==current.token)) return;
    current.canceled=true;
    current.pulls?.interrupt();
  };
  return exportStats;
}
module.exports={createExporter};
