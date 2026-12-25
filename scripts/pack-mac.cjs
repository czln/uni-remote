'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');

const id = 'local.uniremote.desktop';
function run(command, ...args) {
  return execFileSync('/usr/bin/' + command, args, { encoding: 'utf8' });
}
function changeInfo(bundle, name, identifier, version, main = false, inputs) {
  const plist = join(bundle, 'Contents/Info.plist');
  const info = JSON.parse(run('plutil', '-convert', 'json', '-o', '-', plist));
  const exeDir = join(bundle, 'Contents/MacOS');
  fs.renameSync(join(exeDir, info.CFBundleExecutable || info.CFBundleName), join(exeDir, name));
  Object.assign(info, {
    CFBundleDisplayName: name, CFBundleExecutable: name, CFBundleName: name,
    CFBundleIdentifier: identifier, CFBundleShortVersionString: version, CFBundleVersion: version
  });
  if (main) {
    if (typeof inputs!=='string' || !/^[a-f0-9]{64}$/.test(inputs)) throw Error('缺少主程序构建输入指纹。');
    info.UniRemoteBuildInputSHA256=inputs;
    // The stock plist describes default_app.asar and unrelated demo capabilities.
    for (const key of ['ElectronAsarIntegrity', 'NSAudioCaptureUsageDescription',
      'NSBluetoothAlwaysUsageDescription', 'NSBluetoothPeripheralUsageDescription',
      'NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSAppTransportSecurity']) delete info[key];
    info.NSScreenCaptureUsageDescription='仅在配对并允许控制的会话中共享主屏，可随时停止。';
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

// Explicit opt-in only. Never silently switch signing identities, print the
// user's certificate name or export anything from the local keychain.
function developmentIdentity(listing) {
  const identities=[...new Set(listing.split(/\r?\n/).flatMap(line=>{
    const match=/^\s*\d+\)\s+([0-9a-f]{40})\s+"Apple Development: [^"]+"\s*$/i.exec(line);
    return match ? [match[1].toUpperCase()] : [];
  }))];
  if (identities.length!==1) throw Error('需要恰好一个可用的 Apple Development 身份，请核对钥匙串。没有改用临时签名。');
  return identities[0];
}

function buildUUID(executable) {
  const lines=run('xcrun','dwarfdump','--uuid',executable).trim().split('\n');
  const uuid=lines.length===1 && lines[0].match(/^UUID: ([0-9a-f-]{36}) \(arm64\) /i)?.[1];
  if (!uuid) throw Error('无法核对主程序构建 UUID。');
  return uuid.toUpperCase();
}

function buildLauncher(bundle, name) {
  const main=join(bundle,'Contents/MacOS',name);
  const original=buildUUID(main);
  // Match the native module when the local 27 SDK is newer than ld.
  const compatible='/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk';
  const sdk=fs.existsSync(compatible) ? compatible : run('xcrun','--sdk','macosx','--show-sdk-path').trim();
  run('xcrun','clang++','-isysroot',sdk,'-std=c++17','-O2','-arch','arm64','-mmacosx-version-min=13.0',
    '-Wall','-Wextra','-Werror','-DUR_APP_ID="'+id+'"',
    join(__dirname,'../native/mac/launcher/Main.cc'),'-F',join(bundle,'Contents/Frameworks'),
    '-framework','Electron Framework','-Wl,-rpath,@executable_path/../Frameworks','-o',main);
  if (buildUUID(main)===original) throw Error('主程序仍与通用 Electron 启动器共用构建 UUID。');
}

function prepareMac(bundle, pkg, binding, inputs) {
  const identity=process.argv.includes('--sign-development')
    ? developmentIdentity(run('security','find-identity','-v','-p','codesigning')) : '-';
  function sign(file) {
    run('codesign','--force','--sign',identity,'--timestamp=none',file);
  }
  const frameworks = join(bundle, 'Contents/Frameworks');
  changeInfo(bundle, pkg.productName, id, pkg.version, true, inputs);
  buildLauncher(bundle,pkg.productName);
  sign(binding);
  if (identity!=='-') {
    sign(join(frameworks,'UniVideo.dylib'));
    sign(join(bundle,'Contents/Helpers/UniDisplayMode'));
  }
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

function verifyMac(bundle, pkg, inputs) {
  run('codesign', '--verify', '--deep', '--strict', bundle);
  const plist=join(bundle,'Contents/Info.plist');
  assert.equal(run('plutil','-extract','UniRemoteBuildInputSHA256','raw',plist).trim(),inputs);
  assert.equal(run('plutil','-extract','CFBundleShortVersionString','raw',plist).trim(),pkg.version);
  const app = join(bundle, 'Contents/Resources/app');
  const executable = join(bundle, 'Contents/MacOS', pkg.productName);
  const native = join(app, 'node_modules/@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node');
  run('codesign', '--verify', '--strict', native);
  const video=join(bundle,'Contents/Frameworks/UniVideo.dylib');
  run('codesign','--verify','--strict',video);
  run('lipo',video,'-verify_arch','arm64');
  const probe=join(bundle,'Contents/Helpers/UniDisplayMode');
  run('lipo',probe,'-verify_arch','arm64');
  run('codesign','--verify','--strict',probe);
  if (process.argv.includes('--sign-development')) {
    for (const binary of [bundle,video,native,probe]) {
      run('codesign','--verify','--strict','-R=anchor apple generic',binary);
    }
    const dr=run('codesign','-d','-r-',bundle);
    if (!dr.includes('identifier "' + id + '"') || /\bcdhash\b/.test(dr)) {
      throw Error('应用签名条件与预期不符，已中止发布。');
    }
  }
  // Run only Node inside the archived runtime, not the desktop app or any
  // discovery, capture or input logic. Reject resolution via a parent folder.
  const check = `
    const assert = require('node:assert/strict');
    const {createRequire} = require('node:module');
    const resolve = createRequire(process.cwd() + '/package.json');
    assert.equal(process.arch, 'arm64');
    assert.equal(typeof resolve('selfsigned').generate, 'function');
    if (parseInt(require('node:os').release(),10)>=23) {
      assert.equal(typeof resolve('./src/main/native-video.cjs').loadVideo('../../Frameworks/UniVideo.dylib',null),'function');
    }
    assert.equal(resolve('koffi').version, resolve('./package.json').dependencies.koffi);
    assert.ok(Object.keys(require.cache).some(f => f.startsWith(process.cwd() + '/') && f.endsWith('/darwin_arm64/koffi.node')));
    for (const f of Object.keys(require.cache)) assert.ok(f.startsWith(process.cwd() + '/'), f);
  `;
  execFileSync(executable, ['-e', check], {
    cwd: app, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '', NODE_OPTIONS: '' }
  });
}

module.exports = { id, icons, prepareMac, verifyMac, developmentIdentity };
