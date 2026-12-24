'use strict';
const {METRIC_KEYS:CSV_COLUMNS, CODECS:APPROVED_CODECS,
  LIMITATIONS:APPROVED_LIMITATIONS, sanitizeMetrics}=require('./metrics.cjs');
const {setImmediate:nextTurn}=require('node:timers/promises');
const {performance}=require('node:perf_hooks');
const MAX_ROWS=1800;

// Only the fixed schema can reach disk. Numbers are finite, non-negative and
// rendered as plain decimals, strings can only be approved ASCII enums. No
// possible cell contains CSV separators, a formula prefix or user-entered text.
function* csvLines(rows,state) {
  if(!Array.isArray(rows)) throw new TypeError('Expected an array of performance samples');
  const length=rows.length;
  const start=Math.max(0,length-MAX_ROWS);
  if (state.rows+length-start>MAX_ROWS) throw new TypeError('Too many performance samples');
  for(let i=start;i<length;i++) {
    const at=state.rows+i;
    const row=Object.hasOwn(rows,i) && sanitizeMetrics(rows[i]);
    if(!row) throw new TypeError('Invalid performance sample at row '+at);
    if(row.hostSampleId!=null) {
      if(row.hostSampleId<=state.lastHostId) throw new TypeError('Out-of-order host sample at row '+at);
      state.lastHostId=row.hostSampleId;
    }
    const count=row.presentIntervalSamples;
    if ((count!=null && (!Number.isInteger(count) || count>2048)) ||
        [row.presentIntervalMs,row.presentIntervalP95Ms,row.presentIntervalMaxMs]
          .some(ms=>ms!=null && (ms===0 || ms>500))) {
      throw new TypeError('Invalid presentation interval at row '+at);
    }
    yield CSV_COLUMNS.map(key=>row[key] ?? '').join(',');
  }
  state.rows+=length-start;
}

function combine(lines) {
  return lines.join('\r\n')+'\r\n';
}

function serializeCsv(rows) {
  return combine([CSV_COLUMNS.join(','),...csvLines(rows,{rows:0,lastHostId:0})]);
}

// The main loop also handles video and decoder feedback. Yield to I/O
// between short batches, keeping the same validation state across turns.
// Return null if the originating viewer went away before completion.
async function serializeCsvChunks(chunks,active=()=>true) {
  if (!active()) return null;
  const lines=[CSV_COLUMNS.join(',')], state={rows:0,lastHostId:0};
  for await(const rows of chunks) {
    if (!active()) return null;
    let count=0, deadline=performance.now()+1;
    for(const line of csvLines(rows,state)) {
      lines.push(line);
      if (++count<32 && performance.now()<deadline) continue;
      await nextTurn();
      if (!active()) return null;
      count=0;
      deadline=performance.now()+1;
    }
  }
  return active() ? combine(lines) : null;
}

function serializeCsvAsync(rows,active) {
  return serializeCsvChunks([rows],active);
}
module.exports={serializeCsv,serializeCsvAsync,serializeCsvChunks,MAX_ROWS,CSV_COLUMNS,APPROVED_CODECS,APPROVED_LIMITATIONS};
