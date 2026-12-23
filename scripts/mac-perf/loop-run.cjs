'use strict';
const {spawnSync}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const target=process.argv.includes('--replay')?'replay.cjs':
  process.argv.includes('--report-ui')?'../diagnostics/check-ui.cjs':
  process.argv.includes('--login-ui')?'login-ui.cjs':process.argv.includes('--lan')?'lan-fixture.cjs':
  process.argv.includes('--window')?'capture-window.cjs':process.argv.includes('--session')?'session.cjs':'loop.cjs';
const timeouts={'replay.cjs':120000,'../diagnostics/check-ui.cjs':38000,'login-ui.cjs':30000,'session.cjs':35000,'lan-fixture.cjs':215000,'capture-window.cjs':35000,'loop.cjs':650000};
const dir=fs.mkdtempSync(path.resolve(__dirname,'../../work/loop-'));
try {
  const result=spawnSync(require('electron'),[path.resolve(__dirname,target),'--user-data-dir='+dir],
    {stdio:'inherit',timeout:timeouts[target],env:{...process.env,ELECTRON_RUN_AS_NODE:''}});
  if (result.error) throw result.error;
  process.exitCode=result.status??1;
} finally {
  fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
