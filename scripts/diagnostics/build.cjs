'use strict';
const {readFileSync, mkdirSync, writeFileSync} = require('node:fs');
const path = require('node:path');
const {CSV_COLUMNS, MAX_ROWS, APPROVED_CODECS, APPROVED_LIMITATIONS} = require('../../src/main/report.cjs');
const {parseSession} = require('./parse.cjs');
const schema = {CSV_COLUMNS, MAX_ROWS, APPROVED_CODECS, APPROVED_LIMITATIONS};
const root = path.resolve(__dirname, '../..');
const read = file => readFileSync(path.join(__dirname, file), 'utf8');
const doc = file => readFileSync(path.join(root, 'docs', file), 'utf8');

// Input is restricted to the numeric, de-identified native benchmark tables.
function table(file) {
  const [header, ...lines] = doc(file).trim().split(/\r?\n/);
  const keys = header.split(',');
  if (keys[0] !== 'run' || keys.some(k => !/^[A-Za-z]+[0-9]*$/.test(k))) throw Error(file);
  return lines.map(line => {
    const cells = line.split(',');
    if (keys.length !== cells.length || !/^[A-E]$/.test(cells[0])) throw Error(file);
    const result = {run: cells[0]};
    for (let i = 1; i < cells.length; i++) {
      if (cells[i] && !Number.isFinite(Number(cells[i]))) throw Error(file);
      result[keys[i]] = cells[i] ? Number(cells[i]) : null;
    }
    return result;
  });
}

function build() {
  const runs = table('mac-native.csv');
  const frames = table('mac-native-frames.csv');
  const session = parseSession(doc('mac-session.csv'), schema);
  for (const run of runs) {
    run.frames = frames.filter(f => f.run === run.run);
    if (run.steadyFrames !== run.frames.length || run.frames.some((f, i) =>
      f.elapsedMs == null || (i && f.elapsedMs < run.frames[i-1].elapsedMs))) throw Error(run.run);
  }
  const json = JSON.stringify({schema, runs, session}).replaceAll('<', '\\u003c');
  return read('report.html')
    .replace('<!--DATA-->', () => json)
    .replace('/*PARSE*/', () => read('parse.cjs'))
    .replace('/*VIEW*/', () => read('viewer.mjs'));
}

if (require.main === module) {
  const file = path.join(root, 'work', 'Uni-Remote-Performance.html');
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, build());
  console.log(file);
}
module.exports = {build};
