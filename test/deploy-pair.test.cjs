'use strict';
// Offline unit and invariant tests for scripts/mac-perf/deploy-pair.cjs.
// Never invokes live SSH, never restarts real Uni Remote processes, and never
// touches ~/Applications/Uni Remote.app.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  DeployError,
  DEFAULT_PEER,
  BUNDLE_ID,
  SCRIPTS,
  validatePeer,
  validateUserDataDir,
  parseArgs,
  buildPlan,
  parseCdHash,
  parseChecksums,
  deployPair,
} = require('../scripts/mac-perf/deploy-pair.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const FAKE_VERSION = '0.4.31';
const FAKE_IDENTITY = 'a'.repeat(64);
const FAKE_CDHASH = 'b'.repeat(40);
const FAKE_ZIP_SHA = 'c'.repeat(64);
const FAKE_TOKEN = '0123456789ab';
const LAN_PEER = 'zelin@192.168.0.104';
const ALLOW_104 = (ip) => ip === '192.168.0.104';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeFs(root, { zipContent = Buffer.from('fake-zip-bytes'), checksumText = null, omitZip = false } = {}) {
  const distDir = path.join(root, 'dist');
  const appDir = path.join(distDir, 'Uni Remote.app');
  const macosDir = path.join(appDir, 'Contents', 'MacOS');
  const zipName = `Uni-Remote-${FAKE_VERSION}-macOS-arm64.zip`;
  const zipPath = path.join(distDir, zipName);
  const checksumPath = path.join(distDir, 'SHA256-macOS.txt');

  fs.mkdirSync(macosDir, { recursive: true });
  fs.writeFileSync(path.join(macosDir, 'Uni Remote'), 'binary');
  fs.writeFileSync(path.join(appDir, 'Contents', 'Info.plist'), '<plist/>');
  if (!omitZip) {
    fs.writeFileSync(zipPath, zipContent);
  }
  const actualZipSha = crypto.createHash('sha256').update(zipContent).digest('hex');
  if (checksumText !== null) {
    fs.writeFileSync(checksumPath, checksumText);
  } else if (!omitZip) {
    fs.writeFileSync(checksumPath, `${actualZipSha}  ${zipName}\n`);
  }
  return { appDir, zipName, zipPath, checksumPath, actualZipSha };
}

function createMockHarness(tmpRoot, overrides = {}) {
  const artifacts = makeFakeFs(tmpRoot, overrides.fsOpts);
  const calls = [];
  let clockMs = 1_000_000;
  let verifyCount = 0;

  const plistValues = {
    CFBundleIdentifier: BUNDLE_ID,
    CFBundleExecutable: 'Uni Remote',
    CFBundleShortVersionString: FAKE_VERSION,
    CFBundleVersion: FAKE_VERSION,
    UniRemoteBuildInputSHA256: FAKE_IDENTITY,
    ...(overrides.plistValues ?? {}),
  };

  const run = (file, args, opts = {}) => {
    calls.push({ file, args: [...args], opts });
    if (overrides.onRun) {
      const custom = overrides.onRun(file, args, opts, calls);
      if (custom !== undefined) return custom;
    }

    if (file === process.execPath && args[0]?.endsWith(path.join('scripts', 'package.cjs'))) {
      return '生成完成\n';
    }
    if (file === '/usr/bin/plutil') {
      const key = args[1];
      return `${plistValues[key]}\n`;
    }
    if (file === '/usr/bin/codesign') {
      if (args.includes('-r-')) {
        return overrides.designatedRequirement ??
          `designated => identifier "${BUNDLE_ID}" and anchor apple generic and certificate leaf[subject.OU] = "TEAMID1234"\n`;
      }
      if (args.includes('--verbose=4')) {
        return `Executable=${artifacts.appDir}\nCDHash=${overrides.cdHash ?? FAKE_CDHASH}\n`;
      }
      return '';
    }
    if (file === '/usr/bin/scp') {
      return '';
    }
    if (file === '/usr/bin/ssh') {
      const input = opts.input ?? '';
      if (input === SCRIPTS.cleanStale) return 'removed=2\n';
      if (input === SCRIPTS.stageDir) return `/Users/zelin/Applications/.uni-update.${FAKE_TOKEN}\n`;
      if (input === SCRIPTS.extractVerify) {
        return `${FAKE_VERSION}\t${FAKE_IDENTITY}\t${overrides.cdHash ?? FAKE_CDHASH}\n`;
      }
      if (input === SCRIPTS.swapLaunch) return 'swapped-and-launched\n';
      if (input === SCRIPTS.cleanupStage) return '';
      throw new Error(`Unexpected ssh input: ${input.slice(0, 40)}`);
    }
    if (file === '/bin/sh' && opts.input === SCRIPTS.stopLocal) {
      return 'stopped\n';
    }
    if (file === '/usr/bin/open') {
      return '';
    }
    if (file === process.execPath && args[0]?.endsWith(path.join('scripts', 'check-mac-pair.cjs'))) {
      verifyCount += 1;
      const failBefore = overrides.verifyFailCount ?? 0;
      if (verifyCount <= failBefore) {
        const err = new Error('not ready yet');
        err.status = 1;
        err.stderr = '本机需要恰好一个正在运行的 Uni Remote 主进程。\n';
        throw err;
      }
      return `两端均在运行当前源码对应的 ${FAKE_VERSION} 同一签名构建，版本核验通过。\n`;
    }
    throw new Error(`Unexpected command: ${file} ${JSON.stringify(args)}`);
  };

  const deps = {
    root: tmpRoot,
    homeDir: path.join(tmpRoot, 'home'),
    lan: ALLOW_104,
    version: FAKE_VERSION,
    productName: 'Uni Remote',
    buildIdentity: overrides.buildIdentity ?? (() => FAKE_IDENTITY),
    stageToken: FAKE_TOKEN,
    platform: 'darwin',
    arch: 'arm64',
    run,
    sleep: async (ms) => { clockMs += ms; },
    now: () => clockMs,
    log: () => {},
    ...(overrides.deps ?? {}),
  };

  return { artifacts, calls, deps, getClock: () => clockMs };
}

test('validatePeer accepts valid LAN user@ipv4 targets and rejects off-LAN, alias, and injection inputs', () => {
  assert.deepEqual(validatePeer(LAN_PEER, ALLOW_104), {
    peer: LAN_PEER,
    user: 'zelin',
    ip: '192.168.0.104',
  });
  assert.deepEqual(validatePeer('dev_1-a@10.20.30.40', { lan: (ip) => ip === '10.20.30.40' }), {
    peer: 'dev_1-a@10.20.30.40',
    user: 'dev_1-a',
    ip: '10.20.30.40',
  });
  assert.deepEqual(validatePeer('_ops@172.16.8.2', (ip) => ip === '172.16.8.2'), {
    peer: '_ops@172.16.8.2',
    user: '_ops',
    ip: '172.16.8.2',
  });

  // Public IPs must be rejected even if the LAN predicate were overly permissive.
  for (const badPublic of ['zelin@8.8.8.8', 'zelin@1.1.1.1', 'zelin@127.0.0.1', 'zelin@0.0.0.0', 'zelin@224.0.0.1']) {
    assert.throws(
      () => validatePeer(badPublic, () => true),
      (err) => err instanceof DeployError && err.code === 'INVALID_PEER',
      badPublic
    );
  }

  // Off-LAN private IP rejected when lan() returns false.
  assert.throws(
    () => validatePeer('zelin@192.168.99.5', ALLOW_104),
    (err) => err instanceof DeployError && err.code === 'INVALID_PEER'
  );

  // Bare SSH aliases, hostnames, ports, leading zeros, and command/option injections must be rejected.
  const rejected = [
    '',
    '   ',
    null,
    undefined,
    123,
    'mini',
    'localhost',
    'zelin@localhost',
    'zelin@mac-mini.local',
    'zelin@192.168.0.104:22',
    'zelin@192.168.000.104',
    'zelin@192.168.0.256',
    'zelin@[::1]',
    '-oProxyCommand=sh@192.168.0.104',
    'zelin@192.168.0.104; id',
    'zelin@192.168.0.104;echo PWN',
    'zelin@192.168.0.104$(whoami)',
    'zelin@192.168.0.104`id`',
    'zelin@192.168.0.104 | sh',
    'zelin@192.168.0.104 && open /System/Applications/Calculator.app',
    'zelin@192.168.0.104\nid',
    'zelin@192.168.0.104\rid',
    'zelin@192.168.0.104\x00',
    'bad user@192.168.0.104',
    "'zelin'@192.168.0.104",
    '123user@192.168.0.104',
    `${'a'.repeat(65)}@192.168.0.104`,
  ];
  for (const input of rejected) {
    assert.throws(
      () => validatePeer(input, () => true),
      (err) => err instanceof DeployError && err.code === 'INVALID_PEER',
      `expected rejection for ${JSON.stringify(input)}`
    );
  }
});

test('parseArgs parses defaults, flags, Unicode user-data-dir, and rejects malformed or duplicate args', () => {
  const opts = { root: '/repo/uni', homeDir: '/Users/tester', lan: ALLOW_104 };
  const defaults = parseArgs([], opts);
  assert.equal(defaults.help, false);
  assert.equal(defaults.peer, DEFAULT_PEER);
  assert.equal(defaults.user, 'zelin');
  assert.equal(defaults.ip, '192.168.0.104');
  assert.equal(defaults.dryRun, false);
  assert.equal(defaults.skipPackage, false);
  assert.equal(defaults.cleanStale, false);
  assert.equal(defaults.verifyTimeoutSec, 15);
  assert.equal(defaults.userDataDir, '/repo/uni/work/real-profile/MacBook · 联调');
  assert.equal(defaults.statusFile, null);

  const custom = parseArgs([
    '--peer=ops@10.0.0.5',
    '--dry-run',
    '--skip-package',
    '--clean-stale',
    '--user-data-dir', '/repo/uni/work/custom · profile',
    '--status-file=/repo/uni/work/custom-status',
    '--verify-timeout=30',
  ], { ...opts, lan: (ip) => ip === '10.0.0.5' });
  assert.equal(custom.peer, 'ops@10.0.0.5');
  assert.equal(custom.user, 'ops');
  assert.equal(custom.ip, '10.0.0.5');
  assert.equal(custom.dryRun, true);
  assert.equal(custom.skipPackage, true);
  assert.equal(custom.cleanStale, true);
  assert.equal(custom.userDataDir, '/repo/uni/work/custom · profile');
  assert.equal(custom.statusFile, '/repo/uni/work/custom-status');
  assert.equal(custom.verifyTimeoutSec, 30);

  const helpRes = parseArgs(['--help'], opts);
  assert.equal(helpRes.help, true);

  const badArgvs = [
    ['--unknown'],
    ['zelin@192.168.0.104'],
    ['-p', LAN_PEER],
    ['--peer'],
    ['--peer', '--dry-run'],
    ['--peer='],
    ['--peer', LAN_PEER, '--peer', LAN_PEER],
    ['--dry-run', '--dry-run'],
    ['--dry-run=true'],
    ['--skip-package=1'],
    ['--clean-stale=yes'],
    ['--user-data-dir'],
    ['--user-data-dir', '/'],
    ['--user-data-dir', '/Users/tester'],
    ['--user-data-dir', '/repo/uni'],
    ['--user-data-dir', '/repo/uni/dist'],
    ['--user-data-dir', '/repo/uni/src'],
    ['--user-data-dir', '-evil'],
    ['--user-data-dir', '/tmp/bad\npath'],
    ['--verify-timeout', '0'],
    ['--verify-timeout', '121'],
    ['--verify-timeout', 'abc'],
    ['--verify-timeout', '10.5'],
  ];
  for (const argv of badArgvs) {
    assert.throws(
      () => parseArgs(argv, opts),
      (err) => err instanceof DeployError,
      `expected rejection for ${JSON.stringify(argv)}`
    );
  }
  assert.throws(() => validateUserDataDir('', '/repo/uni', '/Users/tester'), DeployError);
});

test('buildPlan produces deterministic plan with exact step ordering, strict SSH options, and safety invariants', () => {
  const cfg = parseArgs(['--dry-run'], {
    root: '/repo/uni',
    homeDir: '/Users/tester',
    lan: ALLOW_104,
  });
  const plan = buildPlan(cfg, {
    version: FAKE_VERSION,
    productName: 'Uni Remote',
    buildIdentity: FAKE_IDENTITY,
    stageToken: FAKE_TOKEN,
    lan: ALLOW_104,
  });

  assert.equal(plan.dryRun, true);
  assert.equal(plan.peer, LAN_PEER);
  assert.equal(plan.peerIp, '192.168.0.104');
  assert.equal(plan.version, FAKE_VERSION);
  assert.equal(plan.buildIdentity, FAKE_IDENTITY);
  assert.equal(plan.local.appPath, '/repo/uni/dist/Uni Remote.app');
  assert.equal(plan.local.zipPath, `/repo/uni/dist/Uni-Remote-${FAKE_VERSION}-macOS-arm64.zip`);
  assert.equal(plan.local.statusFile, `/private/tmp/uni-login-review.${FAKE_TOKEN}/status`);
  assert.equal(plan.remote.stageDir, `~/Applications/.uni-update.${FAKE_TOKEN}`);
  assert.equal(plan.remote.backupAppPath, `~/Applications/.uni-update.${FAKE_TOKEN}/previous.app`);
  assert.equal(plan.remote.statusFile, `/private/tmp/uni-login-review.${FAKE_TOKEN}/status`);

  assert.deepEqual(plan.steps.map((s) => s.id), [
    'package-local',
    'verify-local',
    'stage-remote-dir',
    'copy-zip-remote',
    'extract-verify-remote',
    'swap-relaunch-remote',
    'stop-relaunch-local',
    'verify-pair',
  ]);

  assert.deepEqual(plan.local.launchCommand, [
    '/usr/bin/open',
    '-g',
    '-n',
    '--stdin', '/dev/null',
    '--stdout', `/private/tmp/uni-login-review.${FAKE_TOKEN}/status`,
    '--stderr', '/dev/null',
    '-a', '/repo/uni/dist/Uni Remote.app',
    '--args',
    '--review-login=192.168.0.104',
    '--review-headless',
    '--user-data-dir=/repo/uni/work/real-profile/MacBook · 联调',
  ]);

  for (const requiredOpt of [
    'BatchMode=yes',
    'StrictHostKeyChecking=yes',
    'ForwardAgent=no',
    'ClearAllForwardings=yes',
    'NumberOfPasswordPrompts=0',
    'ControlMaster=no',
    'ControlPath=none',
    'ProxyCommand=none',
    'ProxyJump=none',
    'RequestTTY=no',
  ]) {
    assert(plan.remote.sshOptions.includes(requiredOpt), `missing ssh option ${requiredOpt}`);
  }

  assert.deepEqual(plan.invariants, {
    verifyRemoteBeforeStop: true,
    atomicSameFsSwap: true,
    rollbackOnSwapFailure: true,
    preserveBackupIfRollbackFails: true,
    requireAppleDevelopmentSigning: true,
    verifyBuildIdentityAndCdHash: true,
    nonFocusStealingLaunch: true,
  });

  // Skip-package + clean-stale variant
  const cfgSkipClean = parseArgs(['--dry-run', '--skip-package', '--clean-stale'], {
    root: '/repo/uni',
    homeDir: '/Users/tester',
    lan: ALLOW_104,
  });
  const plan2 = buildPlan(cfgSkipClean, {
    version: FAKE_VERSION,
    productName: 'Uni Remote',
    buildIdentity: FAKE_IDENTITY,
    stageToken: FAKE_TOKEN,
    lan: ALLOW_104,
  });
  assert.deepEqual(plan2.steps.map((s) => s.id), [
    'reuse-local-package',
    'verify-local',
    'clean-remote-stale',
    'stage-remote-dir',
    'copy-zip-remote',
    'extract-verify-remote',
    'swap-relaunch-remote',
    'stop-relaunch-local',
    'verify-pair',
  ]);
});

test('dry-run returns the deployment plan with zero command executions or filesystem mutations', async () => {
  let called = false;
  const result = await deployPair(['--dry-run', '--clean-stale', '--skip-package'], {
    root: '/repo/uni',
    homeDir: '/Users/tester',
    lan: ALLOW_104,
    version: FAKE_VERSION,
    productName: 'Uni Remote',
    buildIdentity: () => FAKE_IDENTITY,
    stageToken: FAKE_TOKEN,
    run: () => {
      called = true;
      throw new Error('must never spawn in --dry-run');
    },
  });
  assert.equal(called, false);
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.plan.peer, LAN_PEER);
  assert.equal(result.plan.cleanStale, true);
  assert.equal(result.plan.skipPackage, true);
});

test('all POSIX shell scripts pass /bin/sh -n syntax checks and enforce rollback/safety invariants', { skip: process.platform === 'win32' }, () => {
  for (const [name, body] of Object.entries(SCRIPTS)) {
    execFileSync('/bin/sh', ['-n'], { input: body, stdio: 'pipe' });
    assert.match(body, /^set -eu\nexport LC_ALL=C\n/, `${name} must enforce set -eu and LC_ALL=C`);
  }

  // extractVerify must verify before touching any running process or installed target.
  assert.doesNotMatch(SCRIPTS.extractVerify, /\b(?:kill|pkill|mv|open|rm)\b/);
  for (const token of [
    '/usr/bin/shasum -a 256',
    '/usr/bin/ditto -x -k',
    'UniRemoteBuildInputSHA256',
    '/usr/bin/codesign --verify --deep --strict',
    'anchor apple generic and identifier "local.uniremote.desktop"',
    'CDHash',
  ]) {
    assert(SCRIPTS.extractVerify.includes(token), `extractVerify missing ${token}`);
  }

  // swapLaunch must backup -> swap -> rollback on failure -> preserve backup on rollback failure.
  assert(SCRIPTS.swapLaunch.includes('/bin/mv -- "$target" "$backup"'));
  assert(SCRIPTS.swapLaunch.includes('/bin/mv -- "$new_app" "$target"'));
  assert(SCRIPTS.swapLaunch.includes('/bin/mv -- "$backup" "$target"'));
  assert(SCRIPTS.swapLaunch.includes('exit 33'));
  assert(SCRIPTS.swapLaunch.includes('exit 34'));
  assert(SCRIPTS.swapLaunch.includes('/usr/bin/open -g -n'));
  assert.match(SCRIPTS.swapLaunch,/--args --background-host\s*$/m);
  assert(SCRIPTS.swapLaunch.includes('/private/tmp/uni-login-review.$token'));
  assert(SCRIPTS.swapLaunch.includes('UR_SELF="$$" UR_EXE="$exe" /usr/bin/awk'));

  // cleanupStage and cleanStale must never delete a backup when target is absent.
  assert(SCRIPTS.cleanupStage.includes('if [ -e "$backup" ] && [ ! -e "$target" ]; then'));
  assert(SCRIPTS.cleanStale.includes('if [ ! -e "$target" ] && [ -e "$entry/previous.app" ]; then'));
});

test('stageDir, cleanupStage, cleanStale, swapLaunch, and stopLocal enforce safety and backup invariants in isolated temp dirs', { skip: process.platform !== 'darwin' }, () => {
  const fakeHome = makeTempDir('uni-deploy-home-');
  const fakeTmp = makeTempDir('uni-deploy-tmp-');
  try {
    const env = { ...process.env, HOME: fakeHome };
    // All launch-job lookups, including the ZIP guard, use this isolated home.
    const isolated = {};
    for (const name of ['cleanStale','stageDir','swapLaunch']) {
      isolated[name] = SCRIPTS[name].replace('job=/Library/LaunchAgents/local.uniremote.firstlogin.agent.plist',
        'job="$HOME/test.plist"').replace('systemApp="/Applications/Uni Remote.app"','systemApp="$HOME/system.app"');
      assert(isolated[name].includes('job="$HOME/test.plist"'));
    }
    const job = path.join(fakeHome, 'test.plist');
    fs.writeFileSync(job, JSON.stringify({ProgramArguments:[
      '/Applications/Uni Remote.app/Contents/MacOS/Uni Remote', '--uni-login-window']}));
    for (const input of Object.values(isolated)) {
      assert.throws(()=>execFileSync('/bin/sh', ['-s', '--', FAKE_TOKEN],
        {input:input.replaceAll('/private/tmp',fakeTmp),env,stdio:'pipe'}), err=>err.status===37);
    }
    assert(!fs.existsSync(path.join(fakeHome, 'Applications')));
    fs.unlinkSync(job);
    // 1. stageDir creates ~/Applications/.uni-update.<token>
    const stageOut = execFileSync('/bin/sh', ['-s', '--', FAKE_TOKEN], {
      input: isolated.stageDir,
      env,
      encoding: 'utf8',
    }).trim();
    const expectedStage = path.join(fakeHome, 'Applications', `.uni-update.${FAKE_TOKEN}`);
    assert.equal(stageOut, expectedStage);
    assert.equal(fs.lstatSync(expectedStage).isDirectory(), true);

    // Duplicate stageDir must fail closed (exit 22).
    assert.throws(
      () => execFileSync('/bin/sh', ['-s', '--', FAKE_TOKEN], { input: isolated.stageDir, env, stdio: 'pipe' }),
      (err) => err.status === 22
    );

    // 2. If backup previous.app exists and Uni Remote.app does NOT exist, cleanupStage MUST keep stage intact!
    const backupDir = path.join(expectedStage, 'previous.app');
    fs.mkdirSync(backupDir);
    execFileSync('/bin/sh', ['-s', '--', FAKE_TOKEN], { input: SCRIPTS.cleanupStage, env, stdio: 'pipe' });
    assert.equal(fs.existsSync(backupDir), true, 'cleanupStage must preserve sole backup');

    // 3. cleanStale (sandboxed to fakeTmp in test) removes uni-flow.* & old .uni-update.*,
    //    skips current active token, skips non-matching names, AND preserves sole backup when target is absent!
    const staleFlow = path.join(fakeTmp, 'uni-flow.EQB3DEEh');
    const keepOtherTmp = path.join(fakeTmp, 'uni-login-review.keep1234');
    fs.mkdirSync(staleFlow);
    fs.mkdirSync(keepOtherTmp);
    const staleOld = path.join(fakeHome, 'Applications', '.uni-update.old000000000');
    fs.mkdirSync(staleOld);
    const activeStage = path.join(fakeHome, 'Applications', '.uni-update.fedcba987654');
    fs.mkdirSync(activeStage);
    const sandboxedClean = isolated.cleanStale.replaceAll('/private/tmp', fakeTmp);
    const cleanOut = execFileSync('/bin/sh', ['-s', '--', 'fedcba987654'], {
      input: sandboxedClean,
      env,
      encoding: 'utf8',
    });
    assert.equal(cleanOut.trim(), 'removed=2');
    assert.equal(fs.existsSync(staleFlow), false, 'stale uni-flow.* should be removed');
    assert.equal(fs.existsSync(keepOtherTmp), true, 'uni-login-review.* must not be touched');
    assert.equal(fs.existsSync(staleOld), false, 'stale .uni-update dir should be removed');
    assert.equal(fs.existsSync(activeStage), true, 'current active stage must not be removed');
    assert.equal(fs.existsSync(backupDir), true, 'cleanStale must preserve sole backup');

    // 4. swapLaunch fails closed BEFORE stopping any process on invalid token (exit 20),
    //    missing/unsigned staged bundle (exit 30), or symlink target (exit 30).
    assert.throws(
      () => execFileSync('/bin/sh', ['-s', '--', 'bad;token'], { input: isolated.swapLaunch, env, stdio: 'pipe' }),
      (err) => err.status === 20
    );
    const unsignedApp = path.join(activeStage, 'unpacked', 'Uni Remote.app', 'Contents', 'MacOS');
    fs.mkdirSync(unsignedApp, { recursive: true });
    fs.writeFileSync(path.join(unsignedApp, 'Uni Remote'), 'unsigned');
    assert.throws(
      () => execFileSync('/bin/sh', ['-s', '--', 'fedcba987654'], { input: isolated.swapLaunch, env, stdio: 'pipe' }),
      (err) => err.status === 30
    );

    // 5. stopLocal rejects non-dist app paths (exit 20) without touching any process.
    assert.throws(
      () => execFileSync('/bin/sh', ['-s', '--', '/Applications/Uni Remote.app'], { input: SCRIPTS.stopLocal, env, stdio: 'pipe' }),
      (err) => err.status === 20
    );

    // 6. Once Uni Remote.app exists, cleanupStage removes the stage cleanly.
    fs.mkdirSync(path.join(fakeHome, 'Applications', 'Uni Remote.app'));
    execFileSync('/bin/sh', ['-s', '--', FAKE_TOKEN], { input: SCRIPTS.cleanupStage, env, stdio: 'pipe' });
    assert.equal(fs.existsSync(expectedStage), false, 'stage should be removed once target exists');
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(fakeTmp, { recursive: true, force: true });
  }
});

test('deployPair executes full build/deploy/relaunch/poll flow with strict SSH and fresh status files', async () => {
  const tmpRoot = makeTempDir('uni-deploy-full-');
  const statusFile = path.join(tmpRoot, 'status-dir', 'status');
  try {
    const h = createMockHarness(tmpRoot, { verifyFailCount: 2 });
    const res = await deployPair([
      '--peer', LAN_PEER,
      '--clean-stale',
      '--user-data-dir', path.join(tmpRoot, 'profile', 'MacBook · 联调'),
      '--status-file', statusFile,
      '--verify-timeout', '15',
    ], h.deps);

    assert.equal(res.ok, true);
    assert.equal(res.dryRun, false);
    assert.equal(res.peer, LAN_PEER);
    assert.equal(res.version, FAKE_VERSION);
    assert.equal(res.buildIdentity, FAKE_IDENTITY);
    assert.equal(res.cdHash, FAKE_CDHASH);
    assert.equal(res.zipSha256, h.artifacts.actualZipSha);
    assert.equal(res.staleCleaned, 2);
    assert.equal(res.verifyAttempts, 3);
    assert.equal(res.verifyElapsedMs, 2000);
    assert.equal(res.localStatusFile, statusFile);
    assert.equal(res.remoteStatusFile, `/private/tmp/uni-login-review.${FAKE_TOKEN}/status`);
    assert.equal(fs.existsSync(statusFile), true);
    assert.equal(fs.readFileSync(statusFile, 'utf8'), '');

    // Verify package.cjs was invoked with --mac --sign-development.
    const pkgCall = h.calls.find((c) => c.file === process.execPath && c.args[0].endsWith('package.cjs'));
    assert.ok(pkgCall);
    assert.deepEqual(pkgCall.args.slice(1), ['--mac', '--sign-development']);

    // Verify extractVerify ran strictly BEFORE swapLaunch, and swapLaunch strictly BEFORE local stop/relaunch.
    const idxExtract = h.calls.findIndex((c) => c.file === '/usr/bin/ssh' && c.opts.input === SCRIPTS.extractVerify);
    const idxSwap = h.calls.findIndex((c) => c.file === '/usr/bin/ssh' && c.opts.input === SCRIPTS.swapLaunch);
    const idxStopLocal = h.calls.findIndex((c) => c.file === '/bin/sh' && c.opts.input === SCRIPTS.stopLocal);
    const idxOpenLocal = h.calls.findIndex((c) => c.file === '/usr/bin/open');
    const idxVerifyPair = h.calls.findIndex((c) => c.file === process.execPath && c.args[0].endsWith('check-mac-pair.cjs'));
    assert(idxExtract > 0 && idxExtract < idxSwap, 'must verify remote bundle before swap');
    assert(idxSwap < idxStopLocal && idxStopLocal < idxOpenLocal && idxOpenLocal < idxVerifyPair);

    // Every ssh and scp call must use strict BatchMode & StrictHostKeyChecking.
    for (const c of h.calls.filter((x) => x.file === '/usr/bin/ssh' || x.file === '/usr/bin/scp')) {
      assert(c.args.includes('BatchMode=yes'));
      assert(c.args.includes('StrictHostKeyChecking=yes'));
      assert(c.args.includes('--'));
    }

    // Local launch must use open -g -n with review flags and status redirect.
    const openCall = h.calls[idxOpenLocal];
    assert(openCall.args.includes('-g'));
    assert(openCall.args.includes('-n'));
    assert(openCall.args.includes('--review-login=192.168.0.104'));
    assert(openCall.args.includes('--review-headless'));
    assert(openCall.args.includes(`--user-data-dir=${path.join(tmpRoot, 'profile', 'MacBook · 联调')}`));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('--skip-package skips package.cjs but fails closed on buildIdentity, signing, or checksum mismatch before SSH', async () => {
  const tmpRoot = makeTempDir('uni-deploy-skip-');
  const statusFile = path.join(tmpRoot, 'st', 'status');
  try {
    // 1. Valid reuse skips package.cjs cleanly.
    const ok = createMockHarness(tmpRoot);
    const res = await deployPair(['--skip-package', '--status-file', statusFile], ok.deps);
    assert.equal(res.ok, true);
    assert.equal(ok.calls.some((c) => c.args[0]?.endsWith('package.cjs')), false);

    // 2. Stale buildIdentity fails closed with ZERO SSH/SCP calls.
    const badId = createMockHarness(tmpRoot, {
      plistValues: { UniRemoteBuildInputSHA256: 'f'.repeat(64) },
    });
    await assert.rejects(
      () => deployPair(['--skip-package', '--status-file', statusFile], badId.deps),
      (err) => err instanceof DeployError && err.code === 'LOCAL_IDENTITY_MISMATCH'
    );
    assert.equal(badId.calls.some((c) => c.file === '/usr/bin/ssh' || c.file === '/usr/bin/scp'), false);

    // 3. Ad-hoc designated requirement (contains cdhash) fails closed before SSH.
    const adhoc = createMockHarness(tmpRoot, {
      designatedRequirement: `designated => cdhash H"${FAKE_CDHASH}" and identifier "${BUNDLE_ID}"\n`,
    });
    await assert.rejects(
      () => deployPair(['--skip-package', '--status-file', statusFile], adhoc.deps),
      (err) => err instanceof DeployError && err.code === 'LOCAL_CODESIGN_FAILED'
    );
    assert.equal(adhoc.calls.some((c) => c.file === '/usr/bin/ssh' || c.file === '/usr/bin/scp'), false);

    // 4. SHA256-macOS.txt mismatch fails closed before SSH.
    const badZip = createMockHarness(tmpRoot, {
      fsOpts: { checksumText: `${'9'.repeat(64)}  Uni-Remote-${FAKE_VERSION}-macOS-arm64.zip\n` },
    });
    await assert.rejects(
      () => deployPair(['--skip-package', '--status-file', statusFile], badZip.deps),
      (err) => err instanceof DeployError && err.code === 'LOCAL_ZIP_MISMATCH'
    );
    assert.equal(badZip.calls.some((c) => c.file === '/usr/bin/ssh' || c.file === '/usr/bin/scp'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ZIP deployment stops on an integrated host even if installation changes after staging', async () => {
  for (const step of ['cleanStale', 'stageDir', 'swapLaunch']) {
    const root = makeTempDir('uni-installed-host-');
    try {
      const h = createMockHarness(root, {
        onRun(file, _args, opts) {
          if (file === '/usr/bin/ssh' && opts.input === SCRIPTS[step])
            throw Object.assign(new Error('fixture'), {status:37});
        },
      });
      const args = ['--skip-package', '--status-file', path.join(root, 'st', 'status')];
      if (step === 'cleanStale') args.push('--clean-stale');
      await assert.rejects(() => deployPair(args, h.deps),
        err => err.code === 'INTEGRATED_HOST' && /整合包/.test(err.message));
      assert(!h.calls.some(c => c.opts.input === SCRIPTS.stopLocal || c.file === '/usr/bin/open'));
      assert.equal(h.calls.some(c => c.opts.input === SCRIPTS.cleanupStage), step === 'swapLaunch');
      if (step !== 'swapLaunch') assert(!h.calls.some(c => c.file === '/usr/bin/scp'));
    } finally { fs.rmSync(root, {recursive:true,force:true}); }
  }
});

test('remote pre-swap verification failure cleans stage and never stops remote or local apps', async () => {
  const tmpRoot = makeTempDir('uni-deploy-preswap-fail-');
  const statusFile = path.join(tmpRoot, 'st', 'status');
  try {
    const h = createMockHarness(tmpRoot, {
      onRun: (file, _args, opts) => {
        if (file === '/usr/bin/ssh' && opts.input === SCRIPTS.extractVerify) {
          const err = new Error('codesign failed');
          err.status = 26;
          throw err;
        }
      },
    });

    await assert.rejects(
      () => deployPair(['--skip-package', '--status-file', statusFile], h.deps),
      (err) => err instanceof DeployError && err.code === 'REMOTE_VERIFY_FAILED' && /未改动正在运行的应用/.test(err.message)
    );

    assert.equal(h.calls.some((c) => c.file === '/usr/bin/ssh' && c.opts.input === SCRIPTS.cleanupStage), true);
    assert.equal(h.calls.some((c) => c.file === '/usr/bin/ssh' && c.opts.input === SCRIPTS.swapLaunch), false);
    assert.equal(h.calls.some((c) => c.file === '/bin/sh' && c.opts.input === SCRIPTS.stopLocal), false);
    assert.equal(h.calls.some((c) => c.file === '/usr/bin/open'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('remote swap rollback (exit 33) and incomplete rollback (exit 34) never touch local app or delete backup', async () => {
  const tmpRoot = makeTempDir('uni-deploy-rollback-');
  const statusFile = path.join(tmpRoot, 'st', 'status');
  try {
    for (const [status, expectedCode] of [[33, 'REMOTE_SWAP_ROLLED_BACK'], [34, 'REMOTE_ROLLBACK_INCOMPLETE']]) {
      const h = createMockHarness(tmpRoot, {
        onRun: (file, _args, opts) => {
          if (file === '/usr/bin/ssh' && opts.input === SCRIPTS.swapLaunch) {
            const err = new Error('swap failed');
            err.status = status;
            throw err;
          }
        },
      });

      await assert.rejects(
        () => deployPair(['--skip-package', '--status-file', statusFile], h.deps),
        (err) => err instanceof DeployError && err.code === expectedCode
      );

      // Node must NOT invoke cleanupStage after swap started, nor restart local app.
      assert.equal(h.calls.some((c) => c.file === '/usr/bin/ssh' && c.opts.input === SCRIPTS.cleanupStage), false);
      assert.equal(h.calls.some((c) => c.file === '/bin/sh' && c.opts.input === SCRIPTS.stopLocal), false);
      assert.equal(h.calls.some((c) => c.file === '/usr/bin/open'), false);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('pair verification polling times out cleanly with last check-mac-pair error message', async () => {
  const tmpRoot = makeTempDir('uni-deploy-timeout-');
  const statusFile = path.join(tmpRoot, 'st', 'status');
  try {
    const h = createMockHarness(tmpRoot, { verifyFailCount: 999 });
    await assert.rejects(
      () => deployPair(['--skip-package', '--verify-timeout', '3', '--status-file', statusFile], h.deps),
      (err) => err instanceof DeployError && err.code === 'PAIR_VERIFY_TIMEOUT' && /3s/.test(err.message)
    );
    const verifyCalls = h.calls.filter((c) => c.file === process.execPath && c.args[0].endsWith('check-mac-pair.cjs'));
    assert.equal(verifyCalls.length, 4);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('scp failure cleans up remote stage; concurrent source change and symlink statusFile fail closed', async () => {
  const tmpRoot = makeTempDir('uni-deploy-edge-');
  const statusFile = path.join(tmpRoot, 'st', 'status');
  try {
    // 1. scp failure triggers cleanupStage and never stops remote or local app.
    const scpFail = createMockHarness(tmpRoot, {
      onRun: (file) => {
        if (file === '/usr/bin/scp') {
          const err = new Error('scp failed');
          err.status = 1;
          throw err;
        }
      },
    });
    await assert.rejects(
      () => deployPair(['--skip-package', '--status-file', statusFile], scpFail.deps),
      (err) => err instanceof DeployError && err.code === 'REMOTE_COPY_FAILED'
    );
    assert.equal(scpFail.calls.some((c) => c.file === '/usr/bin/ssh' && c.opts.input === SCRIPTS.cleanupStage), true);
    assert.equal(scpFail.calls.some((c) => c.file === '/usr/bin/ssh' && c.opts.input === SCRIPTS.swapLaunch), false);
    assert.equal(scpFail.calls.some((c) => c.file === '/usr/bin/open'), false);

    // 2. Concurrent source change after local verification aborts before any SSH.
    let idCalls = 0;
    const srcDrift = createMockHarness(tmpRoot, {
      buildIdentity: () => (++idCalls === 1 ? FAKE_IDENTITY : 'e'.repeat(64)),
    });
    await assert.rejects(
      () => deployPair(['--skip-package', '--status-file', statusFile], srcDrift.deps),
      (err) => err instanceof DeployError && err.code === 'SOURCE_CHANGED'
    );
    assert.equal(srcDrift.calls.some((c) => c.file === '/usr/bin/ssh' || c.file === '/usr/bin/scp'), false);

    // 3. Symlink local statusFile is rejected before calling open.
    const symDir = path.join(tmpRoot, 'sym-st');
    const symTarget = path.join(tmpRoot, 'real-target');
    const symStatus = path.join(symDir, 'status');
    fs.mkdirSync(symDir, { recursive: true });
    fs.writeFileSync(symTarget, 'do-not-truncate');
    fs.symlinkSync(symTarget, symStatus);
    const symRun = createMockHarness(tmpRoot);
    await assert.rejects(
      () => deployPair(['--skip-package', '--status-file', symStatus], symRun.deps),
      (err) => err instanceof DeployError && err.code === 'LOCAL_LAUNCH_FAILED'
    );
    assert.equal(fs.readFileSync(symTarget, 'utf8'), 'do-not-truncate');
    assert.equal(symRun.calls.some((c) => c.file === '/usr/bin/open'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('helper parsers extract CDHash and SHA256-macOS checksum entries strictly', () => {
  assert.equal(parseCdHash(`Authority=Apple Development\nCDHash=${FAKE_CDHASH}\n`), FAKE_CDHASH);
  assert.equal(parseCdHash('CDHash=not-valid'), null);

  const map = parseChecksums(`${FAKE_ZIP_SHA}  Uni-Remote-0.4.31-macOS-arm64.zip\nbad line\n`);
  assert.equal(map.get('Uni-Remote-0.4.31-macOS-arm64.zip'), FAKE_ZIP_SHA);
  assert.equal(map.size, 1);
});

test('CLI --dry-run prints valid JSON deployment plan cleanly', () => {
  const stdout = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'mac-perf', 'deploy-pair.cjs'), '--dry-run', '--skip-package', '--clean-stale'],
    { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const plan = JSON.parse(stdout);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.peer, DEFAULT_PEER);
  assert.equal(plan.skipPackage, true);
  assert.equal(plan.cleanStale, true);
  assert.equal(plan.bundleId, BUNDLE_ID);
  assert.match(plan.buildIdentity, /^[a-f0-9]{64}$/);
  assert(Array.isArray(plan.steps) && plan.steps.length === 9);
});
