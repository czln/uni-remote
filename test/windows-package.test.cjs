'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const {join} = require('node:path');
const {stageWindowsRuntime, verifyWindowsEntries} = require('../scripts/package.cjs');
const {productName, main} = require('../package.json');

function fixture(t) {
  const temp = fs.mkdtempSync(join(os.tmpdir(), 'uni-win-package-'));
  t.after(() => fs.rmSync(temp, {recursive: true, force: true}));
  const dir = join(temp, 'native');
  fs.mkdirSync(dir);
  for (const name of ['UniVideo.dll', 'UniRemoteService.exe']) fs.writeFileSync(join(dir, name), name);
  const describe = file => file.endsWith('.dll')
    ? 'PE32+ executable (DLL) (GUI) x86-64, for MS Windows'
    : 'PE32+ executable (console) x86-64, for MS Windows';
  return {dir, stage: (inspect = describe) => stageWindowsRuntime(dir, temp, inspect)};
}

test('Windows preflight snapshots both binaries before signing or downloading', t => {
  const {dir, stage} = fixture(t);
  const staged = stage();
  for (const name of ['UniVideo.dll', 'UniRemoteService.exe']) {
    fs.writeFileSync(join(dir, name), 'changed after staging');
    assert.equal(fs.readFileSync(join(staged, name), 'utf8'), name);
  }
});

test('Windows preflight fails on incomplete, empty, linked or non-file inputs', t => {
  for (const name of ['UniVideo.dll', 'UniRemoteService.exe']) {
    for (const mode of ['missing', 'empty', 'directory', 'linked']) {
      if (mode === 'linked' && process.platform === 'win32') continue;
      const {dir, stage} = fixture(t);
      const src = join(dir, name);
      fs.renameSync(src, src + '.bak');
      if (mode === 'empty') fs.writeFileSync(src, '');
      if (mode === 'directory') fs.mkdirSync(src);
      if (mode === 'linked') fs.symlinkSync(src + '.bak', src);
      assert.throws(() => stage(), e => e.message.includes(name) && e.message.includes('--mac'), mode);
    }
  }
});

test('Windows preflight rejects a wrong architecture or swapped binary types', t => {
  assert.throws(() => fixture(t).stage(() => 'PE32+ executable (DLL) Aarch64'), /x64/);
  assert.throws(() => fixture(t).stage(() => 'PE32+ executable (console) x86-64'), /UniVideo\.dll/);
  assert.throws(() => fixture(t).stage(() => 'PE32+ executable (DLL) x86-64'), /UniRemoteService\.exe/);
});

test('Windows ZIP always requires both native components regardless of what was staged', () => {
  const binding = 'resources/app/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node';
  const entries = new Set([productName + '.exe', 'resources.pak', 'icudtl.dat', 'ffmpeg.dll',
    'LICENSE', 'LICENSES.chromium.html', 'resources/app/' + main, 'resources/app/src/renderer/app.mjs',
    binding, 'resources/UniVideo.dll', 'resources/UniRemoteService.exe'].map(file => productName + '/' + file));
  verifyWindowsEntries(entries, binding);
  for (const name of ['UniVideo.dll', 'UniRemoteService.exe']) {
    const missing = new Set(entries);
    missing.delete(productName + '/resources/' + name);
    assert.throws(() => verifyWindowsEntries(missing, binding), e => e.message.includes(name));
  }
});
