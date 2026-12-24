'use strict';
// Laboratory control for the built-in window-rtt probe. No video session,
// socket listener, display API or inputs. The caller checks screen modes.
const {observe}=require('./window-rtt.cjs');
const {allowed}=require('../../src/main/discovery.cjs');
const {isIPv4}=require('node:net');
const fs=require('node:fs');
const path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');

async function run() {
  const host=process.env.UR_ECHO_PEER;
  const tag=process.argv[2];
  if (!isIPv4(host) || !allowed(host) || !/^(?:[1-8])$/.test(tag) ||
      process.argv.length!==3 || process.getuid()===0) throw Error('Invalid isolated link trial');
  const folder=path.resolve(__dirname,'../../work/idle-echo');
  const file=path.join(folder,'trial'+tag+'.csv');
  fs.mkdirSync(folder,{mode:0o700,recursive:true});
  if (fs.lstatSync(folder).isSymbolicLink() || fs.existsSync(file)) throw Error('Refuse to overwrite results');
  const trial=observe(host,new Date(),24);
  try {
    await wait(24000);
    const csv=await trial.finish();
    fs.writeFileSync(file,csv,{flag:'wx',mode:0o600});
    console.log('Saved trial '+tag+', replies '+(csv.trim().split('\n').length-1));
  } finally {trial.stop();}
}
if (require.main===module) run().catch(()=>{console.error('Control test incomplete');process.exitCode=1;});
