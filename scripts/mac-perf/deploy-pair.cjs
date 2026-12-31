'use strict';
// Developer-only dual-Mac build, stage, atomic-swap, relaunch, and verification CLI.
// Never imported by the packaged Electron app. Fails closed on any validation,
// signing, build-identity, swap, or peer-verification mismatch.

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const { allowed, privateIP } = require('../../src/main/discovery.cjs');
const { buildIdentity: computeBuildIdentity } = require('../build-identity.cjs');
const { validTarget, sshOptions, remoteApp } = require('../check-mac-pair.cjs');

const DEFAULT_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_PEER = 'zelin@192.168.0.104';
const DEFAULT_VERIFY_TIMEOUT_SEC = 15;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const BUNDLE_ID = 'local.uniremote.desktop';
const PRODUCT_NAME = 'Uni Remote';

const PEER_RE = /^([a-zA-Z_][a-zA-Z0-9_-]{0,63})@((?:(?:0|[1-9][0-9]{0,2})\.){3}(?:0|[1-9][0-9]{0,2}))$/;
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const CDHASH_RE = /^[a-f0-9]{40}$/;
const STAGE_TOKEN_RE = /^[a-f0-9]{12}$/;
const ZIP_NAME_RE = /^Uni-Remote-[0-9]+\.[0-9]+\.[0-9]+-macOS-arm64\.zip$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

class DeployError extends Error {
  constructor(message, code = 'DEPLOY_ERROR') {
    super(message);
    this.name = 'DeployError';
    this.code = code;
  }
}

// Never replace or start a per-user rollback copy on an integrated host.
const zipHostOnly = String.raw`${remoteApp}
[ "$app" = "$HOME/Applications/Uni Remote.app" ] || exit 37`;
const integratedHost = '远端已安装在系统应用目录或使用首次登录整合包，请在原路径升级。未替换或启动用户目录中的副本。';

// Fixed POSIX /bin/sh programs passed over stdin to /bin/sh -s.
// All arguments are strictly validated both in Node and inside each script.
const SCRIPTS = Object.freeze({
  cleanStale: String.raw`set -eu
export LC_ALL=C
${zipHostOnly}
current_token=""
if [ "$#" -ge 1 ]; then
  current_token="$1"
fi
if [ -n "$current_token" ]; then
  case "$current_token" in
    [a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9]) ;;
    *) exit 20;;
  esac
fi
uid="$(/usr/bin/id -u)"
removed=0

for entry in /private/tmp/uni-flow.*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  base="$(/usr/bin/basename -- "$entry")"
  case "$base" in
    uni-flow.*) ;;
    *) continue;;
  esac
  owner="$(/usr/bin/stat -f '%u' "$entry" 2>/dev/null || true)"
  [ "$owner" = "$uid" ] || continue
  /bin/rm -rf -- "$entry"
  removed=$((removed + 1))
done

apps="$HOME/Applications"
target="$apps/Uni Remote.app"
if [ -d "$apps" ] && [ ! -L "$apps" ]; then
  for entry in "$apps"/.uni-update.*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    base="$(/usr/bin/basename -- "$entry")"
    case "$base" in
      .uni-update.*) ;;
      *) continue;;
    esac
    if [ -n "$current_token" ] && [ "$base" = ".uni-update.$current_token" ]; then
      continue
    fi
    # Safety invariant: never remove a directory holding the only backup copy.
    if [ ! -e "$target" ] && [ -e "$entry/previous.app" ]; then
      continue
    fi
    /bin/rm -rf -- "$entry"
    removed=$((removed + 1))
  done
fi

printf 'removed=%s\n' "$removed"
`,

  stageDir: String.raw`set -eu
export LC_ALL=C
${zipHostOnly}
[ "$#" -eq 1 ] || exit 20
token="$1"
case "$token" in
  [a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9]) ;;
  *) exit 20;;
esac

apps="$HOME/Applications"
if [ -L "$apps" ]; then
  exit 21
fi
/bin/mkdir -p -- "$apps" || exit 21
[ -d "$apps" ] && [ ! -L "$apps" ] || exit 21

stage="$apps/.uni-update.$token"
if [ -e "$stage" ] || [ -L "$stage" ]; then
  exit 22
fi
umask 077
/bin/mkdir -- "$stage" || exit 22
[ -d "$stage" ] && [ ! -L "$stage" ] || exit 22
printf '%s\n' "$stage"
`,

  extractVerify: String.raw`set -eu
export LC_ALL=C
[ "$#" -eq 6 ] || exit 20
token="$1"
zip_name="$2"
expected_zip_sha="$3"
expected_version="$4"
expected_identity="$5"
expected_cdhash="$6"

is_hex_len() {
  case "$1" in ''|*[!a-f0-9]*) return 1;; esac
  [ "$(printf '%s' "$1" | /usr/bin/wc -c)" -eq "$2" ]
}

is_hex_len "$token" 12 || exit 20
case "$zip_name" in
  Uni-Remote-[0-9]*.[0-9]*.[0-9]*-macOS-arm64.zip) ;;
  *) exit 20;;
esac
case "$zip_name" in *[!A-Za-z0-9._-]*) exit 20;; esac
is_hex_len "$expected_zip_sha" 64 || exit 20
case "$expected_version" in ''|*[!0-9.]*) exit 20;; esac
is_hex_len "$expected_identity" 64 || exit 20
is_hex_len "$expected_cdhash" 40 || exit 20

apps="$HOME/Applications"
stage="$apps/.uni-update.$token"
zip="$stage/$zip_name"
unpacked="$stage/unpacked"
new_app="$unpacked/Uni Remote.app"

[ -d "$stage" ] && [ ! -L "$stage" ] || exit 21
[ -f "$zip" ] && [ ! -L "$zip" ] || exit 21

actual_zip_sha="$(/usr/bin/shasum -a 256 "$zip" | /usr/bin/cut -d ' ' -f 1)" || exit 22
[ "$actual_zip_sha" = "$expected_zip_sha" ] || exit 22

/bin/mkdir -p -- "$unpacked" || exit 23
/usr/bin/ditto -x -k -- "$zip" "$unpacked" || exit 23

exe="$new_app/Contents/MacOS/Uni Remote"
plist="$new_app/Contents/Info.plist"
[ -d "$new_app" ] && [ ! -L "$new_app" ] && [ -f "$exe" ] && [ ! -L "$exe" ] && [ -f "$plist" ] && [ ! -L "$plist" ] || exit 24

field() { /usr/bin/plutil -extract "$1" raw "$plist" || exit 25; }
[ "$(field CFBundleIdentifier)" = 'local.uniremote.desktop' ] || exit 25
[ "$(field CFBundleExecutable)" = 'Uni Remote' ] || exit 25
[ "$(field CFBundleShortVersionString)" = "$expected_version" ] || exit 25
[ "$(field CFBundleVersion)" = "$expected_version" ] || exit 25
[ "$(field UniRemoteBuildInputSHA256)" = "$expected_identity" ] || exit 25

/usr/bin/codesign --verify --deep --strict "$new_app" || exit 26
/usr/bin/codesign --verify --strict -R='anchor apple generic and identifier "local.uniremote.desktop"' "$new_app" || exit 26
dr="$(/usr/bin/codesign -d -r- "$new_app" 2>/dev/null)" || exit 26
case "$dr" in
  *'identifier "local.uniremote.desktop"'*) ;;
  *) exit 26;;
esac
if printf '%s\n' "$dr" | /usr/bin/grep -qE '\bcdhash\b'; then
  exit 26
fi

sig="$(/usr/bin/codesign -d --verbose=4 "$new_app" 2>&1)" || exit 26
actual_cdhash="$(printf '%s\n' "$sig" | /usr/bin/awk -F= '$1=="CDHash"{print $2}')"
[ "$actual_cdhash" = "$expected_cdhash" ] || exit 27

printf '%s\t%s\t%s\n' "$expected_version" "$expected_identity" "$actual_cdhash"
`,

  swapLaunch: String.raw`set -eu
export LC_ALL=C
${zipHostOnly}
[ "$#" -eq 1 ] || exit 20
token="$1"
case "$token" in
  [a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9]) ;;
  *) exit 20;;
esac

apps="$HOME/Applications"
stage="$apps/.uni-update.$token"
new_app="$stage/unpacked/Uni Remote.app"
backup="$stage/previous.app"
target="$apps/Uni Remote.app"
exe="$target/Contents/MacOS/Uni Remote"
prefix="$target/Contents/"
uid="$(/usr/bin/id -u)"

[ -d "$apps" ] && [ ! -L "$apps" ] || exit 30
[ -d "$stage" ] && [ ! -L "$stage" ] || exit 30
[ -d "$new_app" ] && [ ! -L "$new_app" ] || exit 30
[ ! -L "$target" ] || exit 30
[ ! -e "$backup" ] && [ ! -L "$backup" ] || exit 30

# Re-verify staged bundle immediately before stopping the running app.
/usr/bin/codesign --verify --deep --strict "$new_app" || exit 30

find_main_pids() {
  /bin/ps -u "$uid" -o pid=,comm= | UR_SELF="$$" UR_EXE="$exe" /usr/bin/awk '
    BEGIN { self = ENVIRON["UR_SELF"]; exe = ENVIRON["UR_EXE"] }
    {
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (pid != self && $0 == exe) print pid
    }
  '
}
find_bundle_pids() {
  /bin/ps -u "$uid" -o pid=,comm= | UR_SELF="$$" UR_PREFIX="$prefix" /usr/bin/awk '
    BEGIN { self = ENVIRON["UR_SELF"]; prefix = ENVIRON["UR_PREFIX"] }
    {
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (pid != self && index($0, prefix) == 1) print pid
    }
  '
}
kill_list() {
  sig="$1"
  shift
  for p in "$@"; do
    case "$p" in ''|*[!0-9]*) continue;; esac
    /bin/kill "-$sig" "$p" 2>/dev/null || true
  done
}

# 1. Stop running remote Uni Remote cleanly (exact app path) and wait for exit.
pids="$(find_main_pids)"
if [ -n "$pids" ]; then
  kill_list TERM $pids
else
  extra="$(find_bundle_pids)"
  if [ -n "$extra" ]; then
    kill_list TERM $extra
  fi
fi

i=0
while [ "$i" -lt 30 ]; do
  rem="$(find_bundle_pids)"
  [ -z "$rem" ] && break
  /bin/sleep 0.2
  i=$((i + 1))
done

rem="$(find_bundle_pids)"
if [ -n "$rem" ]; then
  kill_list KILL $rem
  i=0
  while [ "$i" -lt 15 ]; do
    rem="$(find_bundle_pids)"
    [ -z "$rem" ] && break
    /bin/sleep 0.2
    i=$((i + 1))
  done
  rem="$(find_bundle_pids)"
  [ -z "$rem" ] || exit 31
fi

# 2. Atomic same-filesystem swap with rollback.
had_target=0
if [ -e "$target" ]; then
  had_target=1
  if ! /bin/mv -- "$target" "$backup"; then
    exit 32
  fi
fi

relaunch_remote() {
  remote_status_dir="/private/tmp/uni-login-review.$token"
  remote_status_file="$remote_status_dir/status"
  if [ ! -e "$remote_status_dir" ]; then
    (umask 077 && /bin/mkdir -- "$remote_status_dir") || return 1
  fi
  [ -d "$remote_status_dir" ] && [ ! -L "$remote_status_dir" ] || return 1
  [ "$(/usr/bin/stat -f '%u' "$remote_status_dir")" = "$uid" ] || return 1
  [ ! -L "$remote_status_file" ] || return 1
  (umask 077 && : > "$remote_status_file") || return 1
  /usr/bin/open -g -n --stdin /dev/null --stdout "$remote_status_file" --stderr /dev/null -a "$target" --args --background-host
}

if [ -e "$target" ]; then
  # Unexpected concurrent target appeared; keep backup intact and abort.
  exit 34
fi

if ! /bin/mv -- "$new_app" "$target"; then
  if [ "$had_target" -eq 1 ] && [ -e "$backup" ] && [ ! -e "$target" ]; then
    if /bin/mv -- "$backup" "$target"; then
      /bin/rm -rf -- "$stage" || true
      relaunch_remote >/dev/null 2>&1 || true
      exit 33
    fi
    # Rollback failed: preserve $stage/$backup for manual recovery.
    exit 34
  fi
  exit 33
fi

if [ ! -d "$target" ] || [ -L "$target" ] || [ ! -f "$exe" ] || [ -L "$exe" ]; then
  if [ "$had_target" -eq 1 ] && [ -e "$backup" ]; then
    /bin/rm -rf -- "$target" || true
    if [ ! -e "$target" ] && /bin/mv -- "$backup" "$target"; then
      /bin/rm -rf -- "$stage" || true
      relaunch_remote >/dev/null 2>&1 || true
      exit 35
    fi
    exit 34
  fi
  exit 35
fi

# 3. Remove staging directory (including old backup) only after new app is verified in place.
/bin/rm -rf -- "$stage"

# 4. Relaunch in background without stealing focus.
relaunch_remote || exit 36
printf 'swapped-and-launched\n'
`,

  cleanupStage: String.raw`set -eu
export LC_ALL=C
[ "$#" -eq 1 ] || exit 20
token="$1"
case "$token" in
  [a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9][a-f0-9]) ;;
  *) exit 20;;
esac

apps="$HOME/Applications"
stage="$apps/.uni-update.$token"
target="$apps/Uni Remote.app"
backup="$stage/previous.app"

[ -d "$stage" ] && [ ! -L "$stage" ] || exit 0
# Safety invariant: never delete a stage holding previous.app if target is missing.
if [ -e "$backup" ] && [ ! -e "$target" ]; then
  exit 0
fi
/bin/rm -rf -- "$stage"
`,

  stopLocal: String.raw`set -eu
export LC_ALL=C
[ "$#" -eq 1 ] || exit 20
target="$1"
case "$target" in
  /*'/dist/Uni Remote.app') ;;
  *) exit 20;;
esac
exe="$target/Contents/MacOS/Uni Remote"
prefix="$target/Contents/"
uid="$(/usr/bin/id -u)"

find_main_pids() {
  /bin/ps -u "$uid" -o pid=,comm= | UR_SELF="$$" UR_EXE="$exe" /usr/bin/awk '
    BEGIN { self = ENVIRON["UR_SELF"]; exe = ENVIRON["UR_EXE"] }
    {
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (pid != self && $0 == exe) print pid
    }
  '
}
find_bundle_pids() {
  /bin/ps -u "$uid" -o pid=,comm= | UR_SELF="$$" UR_PREFIX="$prefix" /usr/bin/awk '
    BEGIN { self = ENVIRON["UR_SELF"]; prefix = ENVIRON["UR_PREFIX"] }
    {
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (pid != self && index($0, prefix) == 1) print pid
    }
  '
}
kill_list() {
  sig="$1"
  shift
  for p in "$@"; do
    case "$p" in ''|*[!0-9]*) continue;; esac
    /bin/kill "-$sig" "$p" 2>/dev/null || true
  done
}

pids="$(find_main_pids)"
if [ -n "$pids" ]; then
  kill_list TERM $pids
else
  extra="$(find_bundle_pids)"
  if [ -n "$extra" ]; then
    kill_list TERM $extra
  fi
fi

i=0
while [ "$i" -lt 30 ]; do
  rem="$(find_bundle_pids)"
  [ -z "$rem" ] && break
  /bin/sleep 0.2
  i=$((i + 1))
done

rem="$(find_bundle_pids)"
if [ -n "$rem" ]; then
  kill_list KILL $rem
  i=0
  while [ "$i" -lt 15 ]; do
    rem="$(find_bundle_pids)"
    [ -z "$rem" ] && break
    /bin/sleep 0.2
    i=$((i + 1))
  done
  rem="$(find_bundle_pids)"
  [ -z "$rem" ] || exit 31
fi

printf 'stopped\n'
`,
});

const EXTRACT_PROBLEMS = Object.freeze({
  20: '远端校验参数无效。',
  21: '远端暂存目录或安装包缺失。',
  22: '远端 ZIP SHA-256 校验失败（传输损坏或文件不一致），未改动正在运行的应用。',
  23: '远端 ditto 解压失败，未改动正在运行的应用。',
  24: '远端解压后的应用结构缺失或包含符号链接，未改动正在运行的应用。',
  25: '远端解压后的应用版本、Bundle ID 或构建指纹不匹配，未改动正在运行的应用。',
  26: '远端解压后的应用签名或 Apple Development 要求校验失败，未改动正在运行的应用。',
  27: '远端解压后的应用 CDHash 与本机签名不一致，未改动正在运行的应用。',
});

const SWAP_PROBLEMS = Object.freeze({
  20: '远端切换参数无效。',
  30: '远端暂存包在切换前复检失败，未停止正在运行的应用。',
  31: '无法干净停止远端 Uni Remote 进程，已中止切换以保护现有安装。',
  32: '无法备份现有远端 ~/Applications/Uni Remote.app，已中止切换。',
  33: '原子替换远端应用失败，已回滚到旧版并尝试重新拉起。',
  34: '原子替换远端应用失败且回滚未完成，已保留暂存目录中的 previous.app 供人工恢复。',
  35: '远端替换后结构核验失败，已回滚到旧版并尝试重新拉起。',
  36: '远端应用已替换完成，但后台启动失败。',
});

function validatePeer(value, optionsOrLan) {
  const checkLan = typeof optionsOrLan === 'function'
    ? optionsOrLan
    : (optionsOrLan?.lan ?? allowed);

  if (typeof value !== 'string' || value.length === 0 || value.length > 96) {
    throw new DeployError('无效的 --peer 目标：必须为 <user>@<同网段私有IPv4>。', 'INVALID_PEER');
  }
  if (value.startsWith('-') || CONTROL_CHAR_RE.test(value)) {
    throw new DeployError('无效的 --peer 目标：禁止以短横线开头或包含控制字符。', 'INVALID_PEER');
  }
  const match = PEER_RE.exec(value);
  if (!match) {
    throw new DeployError('无效的 --peer 目标：必须严格匹配 <user>@<IPv4> 且不含 shell 特殊字符。', 'INVALID_PEER');
  }
  const [, user, ip] = match;
  if (!net.isIPv4(ip) || !privateIP(ip)) {
    throw new DeployError('无效的 --peer 地址：仅允许私有局域网 IPv4 地址。', 'INVALID_PEER');
  }
  if (typeof checkLan !== 'function' || checkLan(ip) !== true || validTarget(value, checkLan) !== true) {
    throw new DeployError('无效的 --peer 地址：目标不在本机直连私网网段内或未通过目标校验。', 'INVALID_PEER');
  }
  return { peer: value, user, ip };
}

function validateUserDataDir(value, root = DEFAULT_ROOT, homeDir = os.homedir()) {
  if (typeof value !== 'string' || !value.trim() || CONTROL_CHAR_RE.test(value)) {
    throw new DeployError('无效的 --user-data-dir 路径。', 'INVALID_USER_DATA_DIR');
  }
  if (value.startsWith('-')) {
    throw new DeployError('无效的 --user-data-dir：路径不能以短横线开头。', 'INVALID_USER_DATA_DIR');
  }
  const resolved = path.resolve(root, value);
  const parsedRoot = path.parse(resolved).root;
  const resolvedRoot = path.resolve(root);
  const forbidden = new Set([
    parsedRoot,
    path.resolve(homeDir),
    resolvedRoot,
    path.join(resolvedRoot, 'dist'),
    path.join(resolvedRoot, 'src'),
    path.join(resolvedRoot, 'scripts'),
    path.join(resolvedRoot, 'native'),
  ]);
  if (forbidden.has(resolved)) {
    throw new DeployError('拒绝将根目录、主目录或仓库代码目录用作 --user-data-dir。', 'INVALID_USER_DATA_DIR');
  }
  return resolved;
}

function parseArgs(argv, options = {}) {
  if (!Array.isArray(argv)) {
    throw new DeployError('argv 必须为数组。', 'INVALID_ARGS');
  }
  const root = path.resolve(options.root ?? DEFAULT_ROOT);
  const homeDir = options.homeDir ?? os.homedir();
  const defaultPeer = options.defaultPeer ?? DEFAULT_PEER;
  const defaultUserDataDir = options.defaultUserDataDir ??
    path.join(root, 'work', 'real-profile', 'MacBook · 联调');

  const seen = new Set();
  let rawPeer = defaultPeer;
  let rawUserDataDir = defaultUserDataDir;
  let rawStatusFile = null;
  let dryRun = false;
  let skipPackage = false;
  let cleanStale = false;
  let verifyTimeoutSec = DEFAULT_VERIFY_TIMEOUT_SEC;
  let help = false;

  const markSeen = (name) => {
    if (seen.has(name)) {
      throw new DeployError(`重复的参数：--${name}`, 'INVALID_ARGS');
    }
    seen.add(name);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== 'string' || !token) {
      throw new DeployError('参数不能为空。', 'INVALID_ARGS');
    }
    if (token === '--help' || token === '-h') {
      markSeen('help');
      help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new DeployError(`不支持的位置参数或短选项：${token}`, 'INVALID_ARGS');
    }

    const eqIndex = token.indexOf('=');
    const flag = eqIndex === -1 ? token.slice(2) : token.slice(2, eqIndex);
    const inlineValue = eqIndex === -1 ? null : token.slice(eqIndex + 1);

    const readValue = () => {
      if (inlineValue !== null) {
        if (!inlineValue) {
          throw new DeployError(`参数 --${flag} 缺少取值。`, 'INVALID_ARGS');
        }
        return inlineValue;
      }
      if (i + 1 >= argv.length) {
        throw new DeployError(`参数 --${flag} 缺少取值。`, 'INVALID_ARGS');
      }
      const next = argv[i + 1];
      if (typeof next !== 'string' || !next || next.startsWith('-')) {
        throw new DeployError(`参数 --${flag} 缺少有效取值。`, 'INVALID_ARGS');
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case 'peer':
        markSeen('peer');
        rawPeer = readValue();
        break;
      case 'user-data-dir':
        markSeen('user-data-dir');
        rawUserDataDir = readValue();
        break;
      case 'status-file':
        markSeen('status-file');
        rawStatusFile = readValue();
        break;
      case 'verify-timeout': {
        markSeen('verify-timeout');
        const rawTimeout = readValue();
        if (!/^[1-9][0-9]{0,2}$/.test(rawTimeout)) {
          throw new DeployError('--verify-timeout 必须为 1 到 120 之间的整数秒。', 'INVALID_ARGS');
        }
        const parsed = Number(rawTimeout);
        if (parsed < 1 || parsed > 120) {
          throw new DeployError('--verify-timeout 必须为 1 到 120 之间的整数秒。', 'INVALID_ARGS');
        }
        verifyTimeoutSec = parsed;
        break;
      }
      case 'dry-run':
        if (inlineValue !== null) {
          throw new DeployError('--dry-run 不接受赋值。', 'INVALID_ARGS');
        }
        markSeen('dry-run');
        dryRun = true;
        break;
      case 'skip-package':
        if (inlineValue !== null) {
          throw new DeployError('--skip-package 不接受赋值。', 'INVALID_ARGS');
        }
        markSeen('skip-package');
        skipPackage = true;
        break;
      case 'clean-stale':
        if (inlineValue !== null) {
          throw new DeployError('--clean-stale 不接受赋值。', 'INVALID_ARGS');
        }
        markSeen('clean-stale');
        cleanStale = true;
        break;
      default:
        throw new DeployError(`未知参数：--${flag}`, 'INVALID_ARGS');
    }
  }

  if (help) {
    return Object.freeze({
      help: true,
      dryRun,
      skipPackage,
      cleanStale,
      verifyTimeoutSec,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      root,
    });
  }

  const parsedPeer = validatePeer(rawPeer, { lan: options.lan });
  const userDataDir = validateUserDataDir(rawUserDataDir, root, homeDir);
  const statusFile = rawStatusFile === null
    ? null
    : validateUserDataDir(rawStatusFile, root, homeDir);

  return Object.freeze({
    help: false,
    peer: parsedPeer.peer,
    user: parsedPeer.user,
    ip: parsedPeer.ip,
    dryRun,
    skipPackage,
    cleanStale,
    userDataDir,
    statusFile,
    verifyTimeoutSec,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    root,
  });
}

function buildPlan(config, context = {}) {
  if (!config || typeof config !== 'object') {
    throw new DeployError('buildPlan 需要有效的配置对象。', 'INVALID_CONFIG');
  }
  const root = path.resolve(config.root ?? DEFAULT_ROOT);
  const peerInfo = validatePeer(config.peer, { lan: context.lan ?? (() => true) });
  if (config.ip && config.ip !== peerInfo.ip) {
    throw new DeployError('配置中的 peer 与 ip 不一致。', 'INVALID_CONFIG');
  }

  const pkg = context.version && context.productName
    ? null
    : JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = context.version ?? pkg.version;
  const productName = context.productName ?? pkg.productName ?? PRODUCT_NAME;
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw new DeployError('无效的应用版本号。', 'INVALID_CONFIG');
  }
  if (productName !== PRODUCT_NAME) {
    throw new DeployError('不支持的 productName。', 'INVALID_CONFIG');
  }

  const identity = context.buildIdentity ?? computeBuildIdentity(root);
  if (typeof identity !== 'string' || !SHA256_RE.test(identity)) {
    throw new DeployError('无效的 buildIdentity 摘要。', 'INVALID_CONFIG');
  }

  const stageToken = context.stageToken ?? crypto.randomBytes(6).toString('hex');
  if (typeof stageToken !== 'string' || !STAGE_TOKEN_RE.test(stageToken)) {
    throw new DeployError('无效的 stageToken。', 'INVALID_CONFIG');
  }

  const zipName = `Uni-Remote-${version}-macOS-arm64.zip`;
  if (!ZIP_NAME_RE.test(zipName)) {
    throw new DeployError('无效的 macOS ZIP 文件名。', 'INVALID_CONFIG');
  }

  const localAppPath = path.join(root, 'dist', `${productName}.app`);
  const localExecutablePath = path.join(localAppPath, 'Contents', 'MacOS', productName);
  const localZipPath = path.join(root, 'dist', zipName);
  const localChecksumPath = path.join(root, 'dist', 'SHA256-macOS.txt');
  const userDataDir = config.userDataDir;
  const localStatusFile = config.statusFile ?? `/private/tmp/uni-login-review.${stageToken}/status`;
  const remoteStatusFile = `/private/tmp/uni-login-review.${stageToken}/status`;
  const verifyTimeoutSec = config.verifyTimeoutSec ?? DEFAULT_VERIFY_TIMEOUT_SEC;
  const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const localLaunchCommand = [
    '/usr/bin/open',
    '-g',
    '-n',
    '--stdin', '/dev/null',
    '--stdout', localStatusFile,
    '--stderr', '/dev/null',
    '-a', localAppPath,
    '--args',
    `--review-login=${peerInfo.ip}`,
    '--review-headless',
    `--user-data-dir=${userDataDir}`,
  ];

  const remoteStageRel = `Applications/.uni-update.${stageToken}`;
  const remoteStageDir = `~/${remoteStageRel}`;
  const remoteStageZipPath = `${remoteStageDir}/${zipName}`;
  const remoteUnpackedAppPath = `${remoteStageDir}/unpacked/${productName}.app`;
  const remoteBackupAppPath = `${remoteStageDir}/previous.app`;
  const scpCommand = [
    '/usr/bin/scp',
    '-q',
    ...sshOptions,
    '--',
    localZipPath,
    `${peerInfo.peer}:${remoteStageRel}/${zipName}`,
  ];
  const verifyCommand = ['node', path.join('scripts', 'check-mac-pair.cjs'), peerInfo.peer];

  const steps = [];
  if (!config.skipPackage) {
    steps.push({
      id: 'package-local',
      side: 'local',
      title: 'Build and Apple Development sign macOS bundle and ZIP',
      command: ['node', path.join('scripts', 'package.cjs'), '--mac', '--sign-development'],
    });
  } else {
    steps.push({
      id: 'reuse-local-package',
      side: 'local',
      title: 'Reuse existing local dist bundle and ZIP matching current buildIdentity',
      paths: [localAppPath, localZipPath],
    });
  }

  steps.push({
    id: 'verify-local',
    side: 'local',
    title: 'Verify local bundle codesign, Apple Development requirement, version, buildIdentity, CDHash, and ZIP SHA-256',
    checks: [
      'codesign --verify --deep --strict',
      'codesign --verify --strict -R=anchor apple generic and identifier "local.uniremote.desktop"',
      'designated-requirement-no-cdhash',
      'UniRemoteBuildInputSHA256',
      'CFBundleShortVersionString',
      'CDHash',
      'zip-sha256',
    ],
  });

  if (config.cleanStale) {
    steps.push({
      id: 'clean-remote-stale',
      side: 'remote',
      title: 'Clean leftover /private/tmp/uni-flow.* and old ~/Applications/.uni-update.* on remote',
      patterns: ['/private/tmp/uni-flow.*', '~/Applications/.uni-update.*'],
    });
  }

  steps.push(
    {
      id: 'stage-remote-dir',
      side: 'remote',
      title: 'Create remote staging directory under ~/Applications',
      path: remoteStageDir,
    },
    {
      id: 'copy-zip-remote',
      side: 'remote',
      title: 'Copy signed macOS ZIP to remote staging directory via strict BatchMode scp',
      command: scpCommand,
    },
    {
      id: 'extract-verify-remote',
      side: 'remote',
      title: 'Extract ZIP with ditto -xk and verify codesign, Apple Development requirement, version, buildIdentity, and CDHash BEFORE stopping running app',
      target: remoteUnpackedAppPath,
    },
    {
      id: 'swap-relaunch-remote',
      side: 'remote',
      title: 'Stop remote Uni Remote cleanly, atomically swap ~/Applications/Uni Remote.app with rollback backup, clean staging dir, and relaunch in background',
      target: `~/Applications/${productName}.app`,
      backup: remoteBackupAppPath,
      statusFile: remoteStatusFile,
      launchArgs: ['--background-host'],
    },
    {
      id: 'stop-relaunch-local',
      side: 'local',
      title: 'Stop local dist/Uni Remote.app cleanly and relaunch in background without stealing focus',
      command: localLaunchCommand,
    },
    {
      id: 'verify-pair',
      side: 'both',
      title: 'Poll scripts/check-mac-pair.cjs until both Macs run identical version, signature, and buildIdentity',
      command: verifyCommand,
      timeoutSec: verifyTimeoutSec,
      pollIntervalMs,
    }
  );

  return {
    dryRun: Boolean(config.dryRun),
    peer: peerInfo.peer,
    peerUser: peerInfo.user,
    peerIp: peerInfo.ip,
    version,
    productName,
    bundleId: BUNDLE_ID,
    buildIdentity: identity,
    skipPackage: Boolean(config.skipPackage),
    cleanStale: Boolean(config.cleanStale),
    verifyTimeoutSec,
    pollIntervalMs,
    local: {
      repoRoot: root,
      appPath: localAppPath,
      executablePath: localExecutablePath,
      zipName,
      zipPath: localZipPath,
      checksumPath: localChecksumPath,
      userDataDir,
      statusFile: localStatusFile,
      launchCommand: localLaunchCommand,
    },
    remote: {
      appPath: `~/Applications/${productName}.app`,
      executablePath: `~/Applications/${productName}.app/Contents/MacOS/${productName}`,
      stageToken,
      stageRel: remoteStageRel,
      stageDir: remoteStageDir,
      stageZipPath: remoteStageZipPath,
      unpackedAppPath: remoteUnpackedAppPath,
      backupAppPath: remoteBackupAppPath,
      statusFile: remoteStatusFile,
      sshOptions: [...sshOptions],
      launchArgs: ['--background-host'],
    },
    invariants: {
      verifyRemoteBeforeStop: true,
      atomicSameFsSwap: true,
      rollbackOnSwapFailure: true,
      preserveBackupIfRollbackFails: true,
      requireAppleDevelopmentSigning: true,
      verifyBuildIdentityAndCdHash: true,
      nonFocusStealingLaunch: true,
    },
    steps,
  };
}

function hashFileSha256(filePath, fsMod = fs) {
  const digest = crypto.createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  const fd = fsMod.openSync(filePath, 'r');
  try {
    let n;
    while ((n = fsMod.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      digest.update(chunk.subarray(0, n));
    }
    return digest.digest('hex');
  } finally {
    fsMod.closeSync(fd);
  }
}

function parseCdHash(output) {
  const match = /^CDHash=([a-f0-9]{40})$/m.exec(String(output ?? ''));
  return match ? match[1] : null;
}

function parseChecksums(text) {
  const map = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^([a-f0-9]{64})  ([^\r\n/]+)$/.exec(line);
    if (match) map.set(match[2], match[1]);
  }
  return map;
}

function defaultRun(file, args, opts) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    ...opts,
  });
}

function defaultRunFull(file, args, opts) {
  const res = spawnSync(file, args, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    ...opts,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const err = new Error(`Command failed (${res.status}): ${file}`);
    err.status = res.status;
    err.stdout = res.stdout;
    err.stderr = res.stderr;
    throw err;
  }
  return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function verifyLocalArtifacts(plan, deps) {
  const fsMod = deps.fs ?? fs;
  const run = deps.run ?? defaultRun;
  const runFull = deps.runFull ?? (deps.run
    ? (file, args, opts) => ({ stdout: String(deps.run(file, args, opts) ?? ''), stderr: '' })
    : defaultRunFull);

  const { appPath, executablePath, zipPath, zipName, checksumPath } = plan.local;
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');

  const assertEntry = (target, kind, label) => {
    let stat;
    try {
      stat = fsMod.lstatSync(target);
    } catch {
      throw new DeployError(`本机缺少${label}，请先构建（去掉 --skip-package）。`, 'LOCAL_ARTIFACT_MISSING');
    }
    if (stat.isSymbolicLink() || (kind === 'dir' ? !stat.isDirectory() : !stat.isFile())) {
      throw new DeployError(`本机${label}类型无效或为符号链接。`, 'LOCAL_ARTIFACT_INVALID');
    }
  };

  assertEntry(appPath, 'dir', 'dist/Uni Remote.app');
  assertEntry(executablePath, 'file', 'dist/Uni Remote.app 主程序');
  assertEntry(plistPath, 'file', 'Info.plist');
  assertEntry(zipPath, 'file', zipName);

  const readPlist = (key) => {
    try {
      return String(run('/usr/bin/plutil', ['-extract', key, 'raw', plistPath], { timeout: 15000 })).trim();
    } catch {
      throw new DeployError(`无法读取本机 Info.plist 字段：${key}。`, 'LOCAL_PLIST_INVALID');
    }
  };

  if (readPlist('CFBundleIdentifier') !== BUNDLE_ID || readPlist('CFBundleExecutable') !== plan.productName) {
    throw new DeployError('本机应用 Bundle ID 或主程序名与预期不符。', 'LOCAL_PLIST_INVALID');
  }
  if (readPlist('CFBundleShortVersionString') !== plan.version || readPlist('CFBundleVersion') !== plan.version) {
    throw new DeployError(`本机应用版本与当前 package.json (${plan.version}) 不符。`, 'LOCAL_VERSION_MISMATCH');
  }
  if (readPlist('UniRemoteBuildInputSHA256') !== plan.buildIdentity) {
    throw new DeployError('本机应用构建指纹与当前源码不符，请去掉 --skip-package 重新打包。', 'LOCAL_IDENTITY_MISMATCH');
  }

  try {
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { timeout: 30000 });
    run(
      '/usr/bin/codesign',
      ['--verify', '--strict', `-R=anchor apple generic and identifier "${BUNDLE_ID}"`, appPath],
      { timeout: 30000 }
    );
  } catch {
    throw new DeployError('本机应用签名或 Apple Development 校验失败（必须使用 --sign-development）。', 'LOCAL_CODESIGN_FAILED');
  }

  let dr;
  try {
    dr = String(run('/usr/bin/codesign', ['-d', '-r-', appPath], { timeout: 15000 }));
  } catch {
    throw new DeployError('无法读取本机应用指定签名要求。', 'LOCAL_CODESIGN_FAILED');
  }
  if (!dr.includes(`identifier "${BUNDLE_ID}"`) || /\bcdhash\b/.test(dr)) {
    throw new DeployError('本机应用签名要求包含 cdhash 或不匹配 Bundle ID，可能破坏远端 TCC 授权。', 'LOCAL_CODESIGN_FAILED');
  }

  let cdHash;
  try {
    const info = runFull('/usr/bin/codesign', ['-d', '--verbose=4', appPath], { timeout: 15000 });
    cdHash = parseCdHash(`${info.stdout}\n${info.stderr}`);
  } catch {
    throw new DeployError('无法读取本机应用 CDHash。', 'LOCAL_CODESIGN_FAILED');
  }
  if (!cdHash || !CDHASH_RE.test(cdHash)) {
    throw new DeployError('本机应用 CDHash 无效。', 'LOCAL_CODESIGN_FAILED');
  }

  const zipSha256 = (deps.hashFile ?? hashFileSha256)(zipPath, fsMod);
  if (!SHA256_RE.test(zipSha256)) {
    throw new DeployError('无法计算本机 ZIP SHA-256。', 'LOCAL_ZIP_INVALID');
  }

  try {
    const stat = fsMod.lstatSync(checksumPath);
    if (!stat.isSymbolicLink() && stat.isFile()) {
      const checksums = parseChecksums(fsMod.readFileSync(checksumPath, 'utf8'));
      const listed = checksums.get(zipName);
      if (listed && listed !== zipSha256) {
        throw new DeployError('本机 ZIP 校验值与 SHA256-macOS.txt 不符，请重新打包。', 'LOCAL_ZIP_MISMATCH');
      }
    }
  } catch (error) {
    if (error instanceof DeployError) throw error;
  }

  return { cdHash, zipSha256 };
}

function runRemoteScript(peer, script, remoteArgs, deps, timeout = 60000) {
  const run = deps.run ?? defaultRun;
  for (const arg of remoteArgs) {
    if (typeof arg !== 'string' || !/^[A-Za-z0-9._-]+$/.test(arg)) {
      throw new DeployError('远端脚本参数包含非法字符。', 'INVALID_REMOTE_ARG');
    }
  }
  const remoteCmd = remoteArgs.length > 0
    ? `/bin/sh -s -- ${remoteArgs.join(' ')}`
    : '/bin/sh -s';
  return run(
    '/usr/bin/ssh',
    [...sshOptions, '--', peer, remoteCmd],
    { input: script, timeout, maxBuffer: 64 * 1024 }
  );
}

async function deployPair(argvOrConfig, deps = {}) {
  const config = Array.isArray(argvOrConfig)
    ? parseArgs(argvOrConfig, {
        root: deps.root,
        lan: deps.lan,
        homeDir: deps.homeDir,
        defaultPeer: deps.defaultPeer,
        defaultUserDataDir: deps.defaultUserDataDir,
      })
    : argvOrConfig;

  if (config.help) {
    return { ok: true, help: true, usage: usageText() };
  }

  const root = config.root;
  const fsMod = deps.fs ?? fs;
  const run = deps.run ?? defaultRun;
  const identityFn = deps.buildIdentity ?? (() => computeBuildIdentity(root));
  const expectedIdentity = identityFn();
  const plan = buildPlan(config, {
    version: deps.version,
    productName: deps.productName,
    buildIdentity: expectedIdentity,
    stageToken: deps.stageToken,
    lan: deps.lan ?? (() => true),
  });

  if (plan.dryRun) {
    return { ok: true, dryRun: true, plan };
  }

  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  if (platform !== 'darwin' || arch !== 'arm64') {
    throw new DeployError('部署脚本仅支持 Apple Silicon macOS (darwin/arm64)。', 'UNSUPPORTED_PLATFORM');
  }

  const log = deps.log ?? ((msg) => process.stderr.write(`[deploy-pair] ${msg}\n`));
  const nodeBin = deps.nodeBin ?? process.execPath;
  const sleep = deps.sleep ?? delay;
  const now = deps.now ?? (() => Date.now());

  // Step (a): Optional build + strict local verification
  if (!plan.skipPackage) {
    log('Packaging and signing macOS build with Apple Development identity...');
    try {
      run(nodeBin, [path.join(root, 'scripts', 'package.cjs'), '--mac', '--sign-development'], {
        cwd: root,
        timeout: 600000,
        maxBuffer: 1024 * 1024,
      });
    } catch {
      throw new DeployError('本机打包签名失败（node scripts/package.cjs --mac --sign-development）。', 'PACKAGE_FAILED');
    }
  } else {
    log('Skipping package build (--skip-package); verifying existing dist artifacts...');
  }

  const localInfo = verifyLocalArtifacts(plan, deps);
  if (identityFn() !== expectedIdentity) {
    throw new DeployError('打包或校验期间源码发生变化，已中止部署。', 'SOURCE_CHANGED');
  }

  // Optional --clean-stale before staging to free disk space safely
  let staleCleaned = null;
  if (plan.cleanStale) {
    log('Cleaning stale remote temporary artifacts...');
    try {
      const out = String(runRemoteScript(plan.peer, SCRIPTS.cleanStale, [plan.remote.stageToken], deps, 30000));
      const match = /^removed=(\d+)$/m.exec(out);
      staleCleaned = match ? Number(match[1]) : 0;
    } catch (error) {
      if (error?.status === 37) throw new DeployError(integratedHost, 'INTEGRATED_HOST');
      throw new DeployError('清理远端残留临时目录失败。', 'CLEAN_STALE_FAILED');
    }
  }

  // Step (b): Stage zip on remote, extract with ditto -xk, verify BEFORE touching running app
  let remoteStageCreated = false;
  let swapStarted = false;

  const cleanupRemoteStageBestEffort = () => {
    if (!remoteStageCreated || swapStarted) return;
    try {
      runRemoteScript(plan.peer, SCRIPTS.cleanupStage, [plan.remote.stageToken], deps, 15000);
    } catch {
      // Best-effort cleanup only; never mask the original deployment error.
    }
  };

  try {
    log(`Creating remote staging directory ${plan.remote.stageDir}...`);
    try {
      runRemoteScript(plan.peer, SCRIPTS.stageDir, [plan.remote.stageToken], deps, 20000);
      remoteStageCreated = true;
    } catch (error) {
      if (error?.status === 37) throw new DeployError(integratedHost, 'INTEGRATED_HOST');
      throw new DeployError('无法在远端创建 ~/Applications/.uni-update 暂存目录。', 'REMOTE_STAGE_FAILED');
    }

    log(`Copying ${plan.local.zipName} to ${plan.peer}...`);
    try {
      run(
        '/usr/bin/scp',
        ['-q', ...sshOptions, '--', plan.local.zipPath, `${plan.peer}:${plan.remote.stageRel}/${plan.local.zipName}`],
        { cwd: root, timeout: 180000, maxBuffer: 64 * 1024 }
      );
    } catch {
      throw new DeployError('复制 ZIP 到远端暂存目录失败，未改动远端运行中的应用。', 'REMOTE_COPY_FAILED');
    }

    log('Extracting with ditto -xk and verifying remote codesign + buildIdentity before touching running app...');
    try {
      const verifyOut = String(runRemoteScript(
        plan.peer,
        SCRIPTS.extractVerify,
        [
          plan.remote.stageToken,
          plan.local.zipName,
          localInfo.zipSha256,
          plan.version,
          plan.buildIdentity,
          localInfo.cdHash,
        ],
        deps,
        90000
      ));
      const expectedLine = `${plan.version}\t${plan.buildIdentity}\t${localInfo.cdHash}\n`;
      if (verifyOut !== expectedLine) {
        throw new DeployError('远端预检返回值格式不匹配，未改动远端运行中的应用。', 'REMOTE_VERIFY_FAILED');
      }
    } catch (error) {
      if (error instanceof DeployError) throw error;
      const reason = Object.hasOwn(EXTRACT_PROBLEMS, error?.status)
        ? EXTRACT_PROBLEMS[error.status]
        : '远端解压或签名预检失败，未改动远端运行中的应用。';
      throw new DeployError(reason, 'REMOTE_VERIFY_FAILED');
    }

    // Step (c): Stop remote cleanly, atomic swap with rollback, cleanup stage, relaunch
    log('Stopping remote Uni Remote, atomically swapping bundle, and relaunching...');
    swapStarted = true;
    try {
      const swapOut = String(runRemoteScript(plan.peer, SCRIPTS.swapLaunch, [plan.remote.stageToken], deps, 60000));
      if (swapOut.trim() !== 'swapped-and-launched') {
        throw new DeployError('远端切换结果异常。', 'REMOTE_SWAP_FAILED');
      }
    } catch (error) {
      if (error instanceof DeployError) throw error;
      if (error?.status === 37) {
        swapStarted = false;
        throw new DeployError(integratedHost, 'INTEGRATED_HOST');
      }
      const code = error?.status === 33 || error?.status === 35
        ? 'REMOTE_SWAP_ROLLED_BACK'
        : error?.status === 34
          ? 'REMOTE_ROLLBACK_INCOMPLETE'
          : 'REMOTE_SWAP_FAILED';
      const reason = Object.hasOwn(SWAP_PROBLEMS, error?.status)
        ? SWAP_PROBLEMS[error.status]
        : '远端原子替换或重启失败。';
      throw new DeployError(reason, code);
    }
  } catch (error) {
    cleanupRemoteStageBestEffort();
    throw error;
  }

  // Step (d): Stop local dist/Uni Remote.app cleanly and relaunch in background
  log('Stopping local dist/Uni Remote.app cleanly...');
  try {
    const stopOut = String(run('/bin/sh', ['-s', '--', plan.local.appPath], {
      cwd: root,
      input: SCRIPTS.stopLocal,
      timeout: 30000,
      maxBuffer: 16 * 1024,
    }));
    if (stopOut.trim() !== 'stopped') {
      throw new DeployError('本机旧进程停止状态异常。', 'LOCAL_STOP_FAILED');
    }
  } catch (error) {
    if (error instanceof DeployError) throw error;
    throw new DeployError('无法干净停止本机 dist/Uni Remote.app 进程。', 'LOCAL_STOP_FAILED');
  }

  log(`Relaunching local dist/Uni Remote.app in background (status: ${plan.local.statusFile})...`);
  try {
    fsMod.mkdirSync(plan.local.userDataDir, { recursive: true, mode: 0o700 });
    const statusDir = path.dirname(plan.local.statusFile);
    fsMod.mkdirSync(statusDir, { recursive: true, mode: 0o700 });
    const statusDirStat = fsMod.lstatSync(statusDir);
    if (statusDirStat.isSymbolicLink() || !statusDirStat.isDirectory()) {
      throw new DeployError('本机 status 目录为符号链接或非常规目录。', 'LOCAL_LAUNCH_FAILED');
    }
    if (typeof process.getuid === 'function' && typeof statusDirStat.uid === 'number' &&
        statusDirStat.uid !== process.getuid()) {
      throw new DeployError('本机 status 目录归属异常。', 'LOCAL_LAUNCH_FAILED');
    }
    try {
      const statusStat = fsMod.lstatSync(plan.local.statusFile);
      if (statusStat.isSymbolicLink() || !statusStat.isFile()) {
        throw new DeployError('本机 status 文件为符号链接或非常规文件。', 'LOCAL_LAUNCH_FAILED');
      }
    } catch (statError) {
      if (statError instanceof DeployError) throw statError;
      if (statError?.code !== 'ENOENT') throw statError;
    }
    fsMod.writeFileSync(plan.local.statusFile, '', { mode: 0o600 });
    run(plan.local.launchCommand[0], plan.local.launchCommand.slice(1), {
      cwd: root,
      timeout: 20000,
      maxBuffer: 16 * 1024,
    });
  } catch (error) {
    if (error instanceof DeployError) throw error;
    throw new DeployError('无法在后台启动本机 dist/Uni Remote.app。', 'LOCAL_LAUNCH_FAILED');
  }

  // Step (e): Poll scripts/check-mac-pair.cjs <peer> until verified (up to verifyTimeoutSec)
  log(`Polling scripts/check-mac-pair.cjs ${plan.peer} (timeout ${plan.verifyTimeoutSec}s)...`);
  const checkScript = path.join(root, 'scripts', 'check-mac-pair.cjs');
  const startedAt = now();
  const deadline = startedAt + plan.verifyTimeoutSec * 1000;
  let attempts = 0;
  let lastReason = '尚未通过双机版本与签名核验。';

  while (true) {
    attempts += 1;
    try {
      const message = String(run(nodeBin, [checkScript, plan.peer], {
        cwd: root,
        timeout: 25000,
        maxBuffer: 32 * 1024,
      })).trim();
      if (identityFn() !== expectedIdentity) {
        throw new DeployError('核验完成前源码发生变化，请重新部署。', 'SOURCE_CHANGED');
      }
      return {
        ok: true,
        dryRun: false,
        peer: plan.peer,
        version: plan.version,
        buildIdentity: plan.buildIdentity,
        cdHash: localInfo.cdHash,
        zipSha256: localInfo.zipSha256,
        localStatusFile: plan.local.statusFile,
        remoteStatusFile: plan.remote.statusFile,
        staleCleaned,
        verifyAttempts: attempts,
        verifyElapsedMs: Math.max(0, now() - startedAt),
        verifyMessage: message,
      };
    } catch (error) {
      if (error instanceof DeployError) throw error;
      const stderrText = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
      if (stderrText) lastReason = stderrText.split(/\r?\n/)[0];
      const remaining = deadline - now();
      if (remaining <= 0) {
        throw new DeployError(
          `双机核验超时（${plan.verifyTimeoutSec}s，共尝试 ${attempts} 次）：${lastReason}`,
          'PAIR_VERIFY_TIMEOUT'
        );
      }
      await sleep(Math.min(plan.pollIntervalMs, remaining));
    }
  }
}

function usageText() {
  return [
    'Usage: node scripts/mac-perf/deploy-pair.cjs [options]',
    '',
    'Options:',
    `  --peer <user@lan-ip>      Remote Mac target (default: ${DEFAULT_PEER})`,
    '  --dry-run                 Print deployment plan JSON without running SSH or process changes',
    '  --skip-package            Reuse existing dist/Uni Remote.app and ZIP matching buildIdentity',
    '  --user-data-dir <path>    Local profile dir (default: <repo>/work/real-profile/MacBook · 联调)',
    '  --status-file <path>      Local stdout status file (default: /private/tmp/uni-login-review.<token>/status)',
    '  --clean-stale             Clean remote /private/tmp/uni-flow.* and old ~/Applications/.uni-update.*',
    `  --verify-timeout <sec>    Pair verification polling timeout in seconds (1-120, default: ${DEFAULT_VERIFY_TIMEOUT_SEC})`,
    '  -h, --help                Show this help text',
  ].join('\n');
}

if (require.main === module) {
  deployPair(process.argv.slice(2))
    .then((result) => {
      if (result.help) {
        process.stdout.write(`${result.usage}\n`);
      } else if (result.dryRun) {
        process.stdout.write(`${JSON.stringify(result.plan, null, 2)}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      }
    })
    .catch((error) => {
      const message = error instanceof DeployError
        ? `[${error.code}] ${error.message}`
        : '[DEPLOY_ERROR] 部署执行失败，已中止。';
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    });
}

module.exports = {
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
  usageText,
};
