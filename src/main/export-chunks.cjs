'use strict';
const {performance}=require('node:perf_hooks');
const {MAX_ROWS}=require('./report.cjs');
const CHUNK_ROWS=32, RESPONSE_MS=5000, TRANSFER_MS=15000;
class TransferError extends Error {}

function validRequest(data) {
  return data && !Array.isArray(data) && typeof data.token==='string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(data.token) &&
    Number.isInteger(data.count) && data.count>0 && data.count<=MAX_ROWS && Object.keys(data).length===2;
}

// Exactly one outstanding request. Never retain a second unprocessed page.
// No clock runs while the local user is choosing a file in the Save dialog.
function createPulls(id,{token,count:total},request,active) {
  let waiting,failed=false;
  function interrupt() {
    failed=true;
    waiting?.resolve(null);
    waiting=undefined;
  }
  function chunk(sender,data) {
    if (sender!==id || data?.token!==token) return;
    if (!active() || !waiting || data.offset!==waiting.offset || !Array.isArray(data.rows) ||
        data.rows.length!==waiting.count || Object.keys(data).length!==3) return interrupt();
    const {resolve}=waiting;
    waiting=undefined;
    resolve(data.rows);
  }
  async function* read() {
    const ends=performance.now()+TRANSFER_MS;
    function check() {
      if (failed || performance.now()>=ends) throw new TransferError('Incomplete export');
    }
    for (let offset=0;offset<total;offset+=CHUNK_ROWS) {
      if (!active()) return;
      check();
      const count=Math.min(CHUNK_ROWS,total-offset);
      let timer,rows;
      try {
        rows=await new Promise(resolve=>{
          waiting={offset,count,resolve};
          timer=setTimeout(interrupt,Math.min(RESPONSE_MS,ends-performance.now()));
          request({id,token,offset,count});
        });
      } finally {
        clearTimeout(timer);
        waiting=undefined;
      }
      if (!active()) return;
      check();
      yield rows;
    }
    check();
  }
  return {chunk,interrupt,read};
}
module.exports={validRequest,createPulls,TransferError};
