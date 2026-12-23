'use strict';
const {METRIC_KEYS:CSV_COLUMNS, CODECS:APPROVED_CODECS,
  LIMITATIONS:APPROVED_LIMITATIONS, sanitizeMetrics}=require('./metrics.cjs');
const MAX_ROWS=1800;

// Only the fixed schema can reach disk. Numbers are finite, non-negative and
// rendered as plain decimals, strings can only be approved ASCII enums. No
// possible cell contains CSV separators, a formula prefix or user-entered text.
function serializeCsv(rows) {
  if(!Array.isArray(rows)) throw new TypeError('Expected an array of performance samples');
  const lines=[CSV_COLUMNS.join(',')];
  for(let i=Math.max(0,rows.length-MAX_ROWS);i<rows.length;i++) {
    const row=Object.hasOwn(rows,i) && sanitizeMetrics(rows[i]);
    if(!row) throw new TypeError('Invalid performance sample at row '+i);
    lines.push(CSV_COLUMNS.map(key=>row[key] ?? '').join(','));
  }
  return lines.join('\r\n')+'\r\n';
}
module.exports={serializeCsv,MAX_ROWS,CSV_COLUMNS,APPROVED_CODECS,APPROVED_LIMITATIONS};
