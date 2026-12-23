const {spawnSync}=require('node:child_process');
const path=require('node:path');
const fs=require('node:fs');
fs.mkdirSync('work',{recursive:true});
const dir=fs.mkdtempSync(path.resolve('work','smoke-'));
try {
  const r=spawnSync(require('electron'),[path.join(__dirname,'smoke-electron.cjs'),'--user-data-dir='+dir,...process.argv.slice(2)],{
    timeout:90000,stdio:'inherit',env:{...process.env,ELECTRON_RUN_AS_NODE:''}});
  if(r.error) throw r.error;
  process.exitCode=r.status??1;
} finally {
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
