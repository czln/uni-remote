'use strict';
const fs = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');

const id = 'local.uniremote.desktop';
function run(command, ...args) {
  return execFileSync('/usr/bin/' + command, args, { encoding: 'utf8' });
}
function changeInfo(bundle, name, identifier, version, main = false) {
  const plist = join(bundle, 'Contents/Info.plist');
  const info = JSON.parse(run('plutil', '-convert', 'json', '-o', '-', plist));
  const exeDir = join(bundle, 'Contents/MacOS');
  fs.renameSync(join(exeDir, info.CFBundleExecutable || info.CFBundleName), join(exeDir, name));
  Object.assign(info, {
    CFBundleDisplayName: name, CFBundleExecutable: name, CFBundleName: name,
    CFBundleIdentifier: identifier, CFBundleShortVersionString: version, CFBundleVersion: version
  });
  if (main) {
    // The stock plist describes default_app.asar and unrelated demo capabilities.
    for (const key of ['ElectronAsarIntegrity', 'NSAudioCaptureUsageDescription',
      'NSBluetoothAlwaysUsageDescription', 'NSBluetoothPeripheralUsageDescription',
      'NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSAppTransportSecurity']) delete info[key];
    info.NSLocalNetworkUsageDescription = '在局域网发现电脑，并与已获授权的电脑传输桌面画面和键鼠操作。';
    info.LSApplicationCategoryType = 'public.app-category.utilities';
    info.CFBundleIconFile = 'UniRemote.icns';
  }
  fs.writeFileSync(plist, JSON.stringify(info));
  run('plutil', '-convert', 'xml1', plist);
}

function icons(temp, svg, destination) {
  const dir = join(temp, 'UniRemote.iconset');
  fs.mkdirSync(dir);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const filename = 'icon_' + size + 'x' + size + (scale === 2 ? '@2x' : '') + '.png';
      run('sips', '-s', 'format', 'png', '-z', pixels, pixels, svg, '--out', join(dir, filename));
    }
  }
  run('iconutil', '-c', 'icns', '-o', join(destination, 'UniRemote.icns'), dir);
  fs.unlinkSync(join(destination, 'electron.icns'));
  return join(dir, 'icon_256x256.png');
}

function sign(file) {
  // A local ad hoc identity only. Do not contact Apple's signing services.
  run('codesign', '--force', '--sign', '-', '--timestamp=none', file);
}
function prepareMac(bundle, pkg, binding) {
  const frameworks = join(bundle, 'Contents/Frameworks');
  changeInfo(bundle, pkg.productName, id, pkg.version, true);
  sign(binding);
  for (const file of fs.readdirSync(frameworks)) {
    const item = join(frameworks, file);
    if (file.endsWith('.framework')) {
      const inside = join(item, 'Versions/A');
      for (const folder of ['Helpers', 'Libraries', 'Resources']) {
        const dir = join(inside, folder);
        if (!fs.existsSync(dir)) continue;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const child = join(dir, entry.name);
          if (entry.name.endsWith('.dylib') || (fs.statSync(child).mode & 0o111)) sign(child);
        }
      }
      sign(item);
    } else if (file.endsWith('.app')) {
      const name = file.replace(/^Electron/, pkg.productName).slice(0, -4);
      const type = file.match(/\((\w+)\)/)?.[1].toLowerCase();
      changeInfo(item, name, id + '.helper' + (type ? '.' + type : ''), pkg.version);
      const helper = join(frameworks, name + '.app');
      fs.renameSync(item, helper);
      sign(helper);
    }
  }
  sign(bundle);
}

function verifyMac(bundle, pkg) {
  run('codesign', '--verify', '--deep', '--strict', bundle);
  const app = join(bundle, 'Contents/Resources/app');
  const executable = join(bundle, 'Contents/MacOS', pkg.productName);
  const native = join(app, 'node_modules/@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node');
  run('codesign', '--verify', '--strict', native);
  // Run only Node inside the archived runtime, not the desktop app or any
  // discovery, capture or input logic. Reject resolution via a parent folder.
  const check = `
    const assert = require('node:assert/strict');
    const {createRequire} = require('node:module');
    const resolve = createRequire(process.cwd() + '/package.json');
    assert.equal(process.arch, 'arm64');
    assert.equal(typeof resolve('selfsigned').generate, 'function');
    assert.equal(resolve('koffi').version, resolve('./package.json').dependencies.koffi);
    assert.ok(Object.keys(require.cache).some(f => f.startsWith(process.cwd() + '/') && f.endsWith('/darwin_arm64/koffi.node')));
    for (const f of Object.keys(require.cache)) assert.ok(f.startsWith(process.cwd() + '/'), f);
  `;
  execFileSync(executable, ['-e', check], {
    cwd: app, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '', NODE_OPTIONS: '' }
  });
}

module.exports = { id, icons, prepareMac, verifyMac };
