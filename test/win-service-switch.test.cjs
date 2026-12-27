'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createWinServiceClient } = require('../src/main/win-service-client.cjs');

const userData = 'C:\\Users\\Test\\AppData\\Roaming\\Uni Remote';

// Simulate the old helper too: any --export-to overwrites the local files.
// This checks the GUI guard independently of the native SCM guard.
function fixture(t, running) {
  const calls = [];
  const profile = { enabled: false, trusted: [] };
  let installed = true;
  const client = createWinServiceClient({
    platform: 'win32', serviceExe: 'mock-service',
    execFile(_exe, args, _options, done) {
      assert.deepEqual(args, ['status']);
      done(null, JSON.stringify({ installed, running }), '');
    },
    runElevated(_exe, args) {
      calls.push(args);
      if (args.includes('--export-to')) {
        profile.enabled = true;
        profile.trusted = ['previous-peer'];
      }
      if (args[0] === 'uninstall') installed = false;
      running = false;
      return 0;
    },
  });
  t.after(() => client.close());
  const disable = options => client.disableService({
    userData,
    reloadUserData: () => calls.push('reload'),
    startLocalHost: () => calls.push('restart'),
    ...options,
  });
  return { calls, profile, disable };
}

test('stopping, revoking locally, and then uninstalling preserves current user settings', async t => {
  const { calls, profile, disable } = fixture(t, true);
  const stop = await disable({ wasRunning: true });
  assert.equal(stop.ok, true);
  assert.deepEqual(calls, [['stop', '--export-to', userData], 'reload', 'restart']);
  assert.deepEqual(profile, { enabled: true, trusted: ['previous-peer'] });
  profile.enabled = false;
  profile.trusted = [];
  calls.length = 0;
  const uninstall = await disable({ uninstall: true, wasRunning: false });
  assert.equal(uninstall.ok, true);
  assert.equal(uninstall.status.installed, false);
  assert.deepEqual(calls, [['uninstall']]);
  assert.deepEqual(profile, { enabled: false, trusted: [] });
});

test('without a GUI snapshot, only a live service exports settings and restarts the local host', async t => {
  for (const running of [false, true]) {
    for (const uninstall of [false, true]) {
      const { calls, disable } = fixture(t, running);
      const result = await disable({ uninstall });
      assert.equal(result.ok, true);
      const action = uninstall ? 'uninstall' : 'stop';
      assert.deepEqual(calls, running
        ? [[action, '--export-to', userData], 'reload', 'restart']
        : [[action]]);
    }
  }
});

test('a failed trust reload leaves the local listener off after a service handoff', async t => {
  const { calls, disable } = fixture(t, true);
  const result = await disable({ wasRunning: true, reloadUserData() { throw Error('reload failed'); } });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'reload failed');
  assert.equal(result.status.running, false);
  assert.deepEqual(calls, [['stop', '--export-to', userData]]);
});

test('a newly active session cancels the handoff during status lookup', async t => {
  const { calls, disable } = fixture(t, true);
  let active = false;
  const pending = disable({ hasActiveSession: () => active });
  active = true;
  assert.equal((await pending).ok, false);
  assert.deepEqual(calls, []);
});

test('native service switch persists the selected startup policy and guards CLI exports', () => {
  const cpp = fs.readFileSync(path.resolve(__dirname, '../native/win/service/UniRemoteService.cpp'), 'utf8');
  const body = (name, next) => cpp.slice(cpp.indexOf(name), cpp.indexOf(next, cpp.indexOf(name)));
  const stop = body('int cmdStop(', 'int cmdUninstall(');
  const uninstall = body('int cmdUninstall(', 'void printUsage(');
  for (const command of [stop, uninstall]) {
    assert.match(command, /stopServiceAndWait\(svc\.get\(\),[^;]+&stoppedRunning\)/);
    assert.match(command, /if \(stoppedRunning && !exportToArg\.empty\(\)\)\s*\{\s*if \(!exportPublicConfigFiles/);
  }
  assert.match(stop, /ensureStartType\(svc\.get\(\), SERVICE_DEMAND_START, &err\)/);
  assert.match(body('bool ensureStartType(', 'bool stopServiceAndWait('), /readStartType\(svc\) != desired/);
  assert.match(body('bool enableService(', 'bool exportPublicConfigFiles('), /ensureStartType\(svc, SERVICE_AUTO_START/);
  assert.match(body('int cmdStart(', 'int cmdStop('), /enableService\(svc\.get\(\), &err\)/);
  assert.match(body('int cmdInstall(', 'int cmdStart('), /startAfter && !enableService\(activeSvc, &err\)/);
});
