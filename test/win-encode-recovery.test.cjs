'use strict';

const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');

test('Windows encoder event errors and dropped static frames (portable CPU only)', t => {
  const windows = process.platform === 'win32';
  const compiler = windows ? 'cl.exe' : 'c++';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-encode-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const src = path.resolve(__dirname, '../scripts/mac-perf/WinEncodeRecoveryTests.cpp');
  const inc = path.resolve(__dirname, '../native/win');
  const exe = path.join(dir, windows ? 'test.exe' : 'test');
  const args = windows
    ? ['/nologo', '/std:c++20', '/EHsc', '/I' + inc, src, '/Fe:' + exe]
    : ['-std=c++20', '-Wall', '-Wextra', '-Werror', '-pthread', '-I', inc, src, '-o', exe];
  const sdk = '/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk';
  if (process.platform === 'darwin' && fs.existsSync(sdk)) args.unshift('-isysroot', sdk);
  try {
    execFileSync(compiler, args, {cwd:dir, timeout:60000});
  } catch (err) {
    if (err.code === 'ENOENT') return t.skip('C++ compiler unavailable');
    throw err;
  }
  execFileSync(exe, [], {cwd:dir, timeout:10000});
});
