'use strict';
const {writeFile}=require('node:fs/promises');
const {serializeCsv,MAX_ROWS}=require('./report.cjs');

// Only a local viewer can invoke the native Save dialog. Never take a path
// from the renderer or a remote peer, and never replace an existing file.
function createExporter({getSession,pick,notify}) {
  let exportingId;
  const active=id=>{
    const s=getSession();
    return typeof id==='string' && !!id && s && !s.authentication &&
      s.id===id && s.role==='viewer' && s.phase==='streaming';
  };
  return async function exportStats(id,rows) {
    if(!active(id) || !Array.isArray(rows) || !rows.length || rows.length>MAX_ROWS) return;
    if (exportingId!=null) {
      // A save may still be finishing after its viewer disconnected. Only
      // that viewer's duplicate request shares the outstanding response.
      if (exportingId!==id) notify(id,'上一份采样仍在保存，请稍后重试。');
      return;
    }
    exportingId=id;
    try {
      const {filePath,canceled}=await pick({
        title:'导出本次会话性能数据',
        defaultPath:'Uni-Remote-'+new Date().toISOString().replace(/[:.]/g,'-')+'.csv',
        filters:[{name:'性能采样 CSV',extensions:['csv']}]
      });
      if (!active(id)) return;
      if (canceled || !filePath) return notify(id,'');
      if (!/\.csv$/i.test(filePath)) return notify(id,'请选择 .csv 文件名。');
      const csv=serializeCsv(rows);
      await writeFile(filePath,csv,{encoding:'utf8',mode:0o600,flag:'wx'});
      if(active(id)) notify(id,'已导出本次会话的性能采样。');
    } catch(error) {
      if(active(id)) notify(id,error.code==='EEXIST' ?
        '文件已存在，请改用新文件名导出。' : '无法保存采样，请检查位置和写入权限。');
    } finally {exportingId=undefined;}
  };
}
module.exports={createExporter};
