'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, 'scripts/mac-perf', name), 'utf8');

// Read only the JS paths and simple Bash brace lists. Never run the documented
// shell commands or invoke either fixture's main function.
function modulesIn(manifest) {
  return manifest.split(/\s+/).filter(word => /\.[cm]js$/.test(word)).flatMap(word => {
    const match = /^((?:scripts\/mac-perf|src\/(?:main|shared))\/)(?:\{([\w,-]+)\}|([\w-]+))(\.[cm]js)$/.exec(word);
    assert.ok(match, 'Unrecognized fixture path: ' + word);
    const [, folder, group, name, ext] = match;
    return (group || name).split(',').map(base => folder + base + ext);
  });
}

function checkImports(t, manifest, ...hosts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-fixture-import-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  for (const file of modulesIn(manifest)) {
    const dst = path.join(dir, file);
    fs.mkdirSync(path.dirname(dst), {recursive: true});
    fs.copyFileSync(path.join(root, file), dst);
  }
  // As on the remote Mac, only third-party dependencies come from NODE_PATH.
  execFileSync(process.execPath, ['-e', 'for (const file of process.argv.slice(1)) require(file)',
    ...hosts.map(name => './scripts/mac-perf/' + name + '.cjs')], {
    cwd: dir, env: {...process.env, NODE_PATH: path.join(root, 'node_modules')}, stdio: 'pipe'
  });
}

test('documented Mac synthetic and window fixture copies load in isolated directories', t => {
  const text = read('README.md').replace(/\\\r?\n/g, ' ');
  const manifests = [...text.matchAll(/^COPYFILE_DISABLE=1 tar -cf - (.+?) \|/gm)]
    .map(match => match[1]).filter(list => list.includes('-host.cjs'));
  assert.equal(manifests.length, 3);
  const [synthetic, windowAddon, comparison] = manifests;
  checkImports(t, synthetic, 'fixture-host');
  checkImports(t, synthetic + ' ' + windowAddon, 'window-host');
  checkImports(t, comparison, 'window-host');
});

test('documented LAN comparison copy loads both Mac hosts and their event loop sampler', t => {
  const parts = read('lan-pair/README.md').match(/^parts=\(([^)]+)\)/m);
  assert.ok(parts);
  checkImports(t, parts[1], 'fixture-host', 'window-host', 'event-loop-sampler');
});
