'use strict';

// A strict reader for Uni Remote's own comma-free export format. Keep this
// portable so the standalone viewer can use the same code as the test suite.
function parseSession(text, schema) {
  if (typeof text !== 'string' || text.length > 2 * 1024 * 1024) {
    throw Error('请选择不超过 2 MB 的会话 CSV。');
  }
  const {CSV_COLUMNS, APPROVED_CODECS, APPROVED_LIMITATIONS, MAX_ROWS} = schema;
  const legacy = CSV_COLUMNS.filter(k => k !== 'intervalMs' && k !== 'ageSamples')
    .map(k => k === 'powerEfficientEncoder' ? 'hardware' : k);
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/, MAX_ROWS + 3);
  const header = lines.shift();
  const columns = header === CSV_COLUMNS.join(',') ? CSV_COLUMNS
    : header === legacy.join(',') ? legacy : null;
  if (!columns) throw Error('列名不匹配，请选择 Uni Remote 面板导出的会话 CSV。');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length < 1 || lines.length > MAX_ROWS) throw Error('记录条数应在 1 到 1,800 之间。');
  let previous = -1;
  return lines.map((line, index) => {
    const fail = () => { throw Error('第 ' + (index + 2) + ' 行的采样格式无效。'); };
    const cells = line.split(',', columns.length + 1);
    if (cells.length !== columns.length) fail();
    const row = Object.fromEntries(CSV_COLUMNS.map(k => [k, null]));
    for (let i = 0; i < columns.length; i++) {
      const key = columns[i], value = cells[i];
      if (value === '') continue;
      if (key === 'hardware' || key === 'powerEfficientEncoder' || key === 'powerEfficientDecoder') {
        if (value !== 'true' && value !== 'false') fail();
        // The early hardware flag and the final energy efficiency flag differ.
        if (key !== 'hardware') row[key] = value === 'true';
      } else if (key === 'codec' || key === 'limitation') {
        const allowed = key === 'codec' ? APPROVED_CODECS : APPROVED_LIMITATIONS;
        if (!allowed.includes(value)) fail();
        row[key] = value;
      } else {
        const number = Number(value);
        if (value !== String(number) || !Number.isFinite(number) || number < 0 ||
            number > (key === 'loss' ? 100 : Number.MAX_SAFE_INTEGER)) fail();
        row[key] = number;
      }
    }
    if (row.elapsedMs == null || row.elapsedMs < previous) fail();
    previous = row.elapsedMs;
    return row;
  });
}

if (typeof module !== 'undefined') module.exports = {parseSession};
