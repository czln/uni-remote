'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const mac = require('./pack-mac.cjs');
const {buildIdentity}=require('./build-identity.cjs');
const root = path.resolve(__dirname, '..');
const { join } = path;
const pkg = require('../package.json');
const lock = require('../package-lock.json').packages;
const work = join(root, 'work');
const dist = join(root, 'dist');
const version = pkg.devDependencies.electron;
const checksums = require('../node_modules/electron/checksums.json');
const WINDOWS_NATIVE = Object.freeze(['UniVideo.dll', 'UniRemoteService.exe']);

function run(tool, args, cwd = root) {
  return execFileSync('/usr/bin/' + tool, args, { cwd, encoding: 'utf8' });
}
function readJSON(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function hash(file, alg = 'sha256', encoding = 'hex') {
  const digest = createHash(alg);
  const chunk = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) digest.update(chunk.subarray(0, n));
    return digest.digest(encoding);
  } finally { fs.closeSync(fd); }
}

// Only download a missing dependency. Never unpack a corrupt archive.
function cache(temp, name, url, expected, alg = 'sha256', encoding = 'hex') {
  assert.ok(expected, '找不到校验值 ' + name);
  const cached = join(work, name);
  const partial = join(temp, name + '.part');
  const file = fs.existsSync(cached) ? cached : partial;
  if (file === partial) {
    console.log('下载 ' + name);
    run('curl', ['-q', '-fsSL', '--proto', '=https', '--proto-redir', '=https',
      '--retry', '2', '--connect-timeout', '30', '--max-time', '600', '-o', partial, url]);
  }
  if (hash(file, alg, encoding) !== expected) {
    throw Error('校验失败，请将对应缓存移出 work 再试 ' + name);
  }
  if (file === partial) fs.renameSync(partial, cached);
  console.log('已校验 ' + name);
  return cached;
}

function runtime(temp, platform, dir) {
  const name = 'electron-v' + version + '-' + platform + '.zip';
  const url = 'https://github.com/electron/electron/releases/download/v' + version + '/' + name;
  const file = cache(temp, name, url, checksums[name]);
  run('ditto', ['-x', '-k', file, dir]);
  assert.equal(fs.readFileSync(join(dir, 'version'), 'utf8').trim(), version);
}

function copyTree(from, to) {
  fs.cpSync(from, to, {
    recursive: true,
    filter(file) {
      const name = path.basename(file);
      if (name === 'node_modules' || name.startsWith('.') || name.endsWith('.log')) return false;
      if (['test', 'tests', '__tests__', 'fixtures'].includes(name)) return false;
      if (fs.lstatSync(file).isSymbolicLink()) throw Error('拒绝打包链接 ' + file);
      return true;
    }
  });
}

function appSnapshot(temp) {
  const app = join(temp, 'app');
  copyTree(join(root, 'src'), join(app, 'src'));
  assert.ok(!fs.existsSync(join(app,'src/main/login-activity.cjs')), '旧版亮屏实验不得打包');
  fs.accessSync(join(app,'src/main/output-policy.cjs'));
  const { name, productName, version, description, main, dependencies } = pkg;
  fs.writeFileSync(join(app, 'package.json'), JSON.stringify({name, productName, version, description, main, dependencies}, null, 2));
  for (const [dir, info] of Object.entries(lock)) {
    if (!dir || info.dev || info.optional) continue;
    const local = join(root, dir);
    assert.equal(readJSON(join(local, 'package.json')).version, info.version, '请运行 npm ci 更新 ' + dir);
    copyTree(local, join(app, dir));
  }
  for (const file of [main, 'src/main/preload.cjs', 'src/renderer/index.html', 'src/renderer/app.mjs']) {
    fs.accessSync(join(app, file));
  }
  return app;
}

function install(temp, resources, platform, app) {
  const dest = join(resources, 'app');
  fs.unlinkSync(join(resources, 'default_app.asar'));
  fs.cpSync(app, dest, { recursive: true });
  const name = 'koffi-' + platform;
  const dir = 'node_modules/@koromix/' + name;
  const info = lock[dir];
  const target = join(dest, dir);
  assert.equal(info.version, pkg.dependencies.koffi);
  if (platform === 'darwin-arm64' && fs.existsSync(join(root, dir))) {
    copyTree(join(root, dir), target);
  } else {
    const file = name + '-' + info.version + '.tgz';
    assert.equal(info.resolved, 'https://registry.npmjs.org/@koromix/' + name + '/-/' + file);
    const [alg, integrity] = info.integrity.split('-');
    assert.equal(alg, 'sha512');
    const archive = cache(temp, 'koromix-' + file, info.resolved, integrity, alg, 'base64');
    fs.mkdirSync(target, { recursive: true });
    run('tar', ['-xzf', archive, '-C', target, '--strip-components', '1']);
  }
  const manifest = readJSON(join(target, 'package.json'));
  assert.equal(manifest.name, '@koromix/' + name);
  assert.equal(manifest.version, info.version);
  const binding = join(target, platform.replace('-', '_'), 'koffi.node');
  fs.accessSync(binding);
  return binding;
}

function buildMac(temp, app, output, inputs) {
  const darwin = join(temp, 'darwin');
  runtime(temp, 'darwin-arm64', darwin);
  const bundle = join(output, pkg.productName + '.app');
  fs.renameSync(join(darwin, 'Electron.app'), bundle);
  const resources = join(bundle, 'Contents/Resources');
  for (const filename of ['LICENSE', 'LICENSES.chromium.html']) {
    fs.renameSync(join(darwin, filename), join(resources, filename));
  }
  const binding = install(temp, resources, 'darwin-arm64', app);
  const png = mac.icons(temp, join(app, 'src/renderer/icon.svg'), resources);
  execFileSync('/bin/bash',['native/mac/build.sh',join(bundle,'Contents/Frameworks/UniVideo.dylib'),'production'],{cwd:root});
  execFileSync('/bin/bash',['native/mac/build-display-mode.sh',join(bundle,'Contents/Helpers/UniDisplayMode')],{cwd:root});
  mac.prepareMac(bundle, pkg, binding, inputs);
  const zip = join(output, 'Uni-Remote-' + pkg.version + '-macOS-arm64.zip');
  run('ditto', ['-c', '-k', '--keepParent', '--norsrc', '--noextattr', bundle, zip]);
  const verify = join(temp, 'mac-test');
  run('ditto', ['-x', '-k', zip, verify]);
  mac.verifyMac(join(verify, path.basename(bundle)), pkg, inputs);
  console.log('已验证 macOS ZIP 的签名、架构、原生视频组件和运行时模块');
  return { zip, png };
}

// Snapshot the complete Windows runtime before fetching dependencies or signing
// the Mac app. Both native binaries must be present in the same build.
function stageWindowsRuntime(nativeDir, temp, describe = file => run('file', ['-b', file])) {
  const staged = join(temp, 'win-native');
  fs.mkdirSync(staged);
  for (const name of WINDOWS_NATIVE) {
    const src = join(nativeDir, name);
    const info = fs.lstatSync(src, {throwIfNoEntry:false});
    assert.ok(info?.isFile() && info.size > 0,
      'Windows 原生文件缺失或无效 ' + src + '，请先构建并复制完整的 x64 组件。仅打包 Mac 请指定 --mac。');
    const dst = join(staged, name);
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    const description = describe(dst);
    assert.match(description, /PE32\+.*x86-64/, name + ' 必须为 Windows x64 文件');
    assert.equal(/\bDLL\b/i.test(description), name.endsWith('.dll'), name + ' 文件类型不符');
  }
  return staged;
}

function verifyWindowsEntries(entries, binding) {
  const prefix = pkg.productName + '/';
  assert.deepEqual([...entries].filter(file => file.endsWith('.node')), [prefix + binding]);
  for (const file of [pkg.productName + '.exe', 'resources.pak', 'icudtl.dat', 'ffmpeg.dll', 'LICENSE',
    'LICENSES.chromium.html', 'resources/app/' + pkg.main, 'resources/app/src/renderer/app.mjs', binding,
    ...WINDOWS_NATIVE.map(name => 'resources/' + name)]) {
    assert.ok(entries.has(prefix + file), 'Windows ZIP 文件缺失 ' + file);
  }
}

function buildWindows(temp, app, output, png, staged) {
  const dir = join(temp, pkg.productName);
  runtime(temp, 'win32-x64', dir);
  const executable = pkg.productName + '.exe';
  fs.renameSync(join(dir, 'electron.exe'), join(dir, executable));
  const resources = join(dir, 'resources');
  fs.copyFileSync(png, join(resources, 'uni-remote.png'));
  const binding = install(temp, resources, 'win32-x64', app);
  for (const name of WINDOWS_NATIVE) fs.renameSync(join(staged, name), join(resources, name));
  for (const file of [binding, join(dir, executable)]) {
    assert.match(run('file', ['-b', file]), /PE32\+.*x86-64/);
  }
  const zip = join(output, 'Uni-Remote-' + pkg.version + '-Windows-x64.zip');
  run('zip', ['-q', '-X', '-3', '-r', zip, pkg.productName], temp);
  run('unzip', ['-tqq', zip]);
  const entries = new Set(run('unzip', ['-Z1', zip]).split('\n'));
  verifyWindowsEntries(entries, path.relative(dir, binding));
  console.log('已验证 Windows ZIP、运行时和原生模块的 x64 文件结构，仍须在 Windows 上实测');
  return zip;
}

function publish(temp, output) {
  fs.mkdirSync(dist, { recursive: true });
  const backup = join(temp, 'previous');
  fs.mkdirSync(backup);
  const files = fs.readdirSync(output);
  const app = join(dist, pkg.productName + '.app');
  if (fs.existsSync(app)) {
    assert.equal(run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(app, 'Contents/Info.plist')]).trim(), mac.id);
  }
  const updated = [];
  try {
    for (const file of files) {
      if (fs.existsSync(join(dist, file))) fs.renameSync(join(dist, file), join(backup, file));
      fs.renameSync(join(output, file), join(dist, file));
      updated.push(file);
    }
  } catch (error) {
    for (const file of updated) fs.renameSync(join(dist, file), join(output, file));
    for (const file of fs.readdirSync(backup)) fs.renameSync(join(backup, file), join(dist, file));
    throw error;
  }
}

function main() {
  assert.equal(process.platform, 'darwin', '构建环境需使用 macOS');
  assert.equal(process.arch, 'arm64', '请使用 Apple 芯片原生 Node.js');
  assert.equal(lock['node_modules/electron'].version, version);
  assert.equal(require('../node_modules/electron/package.json').version, version);
  assert.deepEqual(pkg.dependencies, lock[''].dependencies);
  fs.mkdirSync(work, { recursive: true });
  const temp = fs.mkdtempSync(join(work, 'package-'));
  try {
    const macOnly = process.argv.includes('--mac');
    const staged = macOnly ? null : stageWindowsRuntime(join(work, 'native'), temp);
    const output = join(temp, 'output');
    fs.mkdirSync(output);
    const inputs=buildIdentity(root);
    const app = appSnapshot(temp);
    const { zip, png } = buildMac(temp, app, output, inputs);
    const archives=[zip];
    if(!macOnly) archives.push(buildWindows(temp, app, output, png, staged));
    const hashes = archives.map(file => hash(file) + '  ' + path.basename(file) + '\n').join('');
    fs.writeFileSync(join(output, macOnly?'SHA256-macOS.txt':'SHA256SUMS.txt'), hashes);
    assert.equal(buildIdentity(root),inputs,'构建期间源码发生变化，请重新打包。');
    publish(temp, output);
    console.log('生成完成 ' + dist + '\n' + hashes);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
if (require.main === module) main();
module.exports = {stageWindowsRuntime, verifyWindowsEntries};
