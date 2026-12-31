'use strict';
// Developer-only gate. The app never invokes SSH or needs remote shell access.
const {execFileSync}=require('node:child_process');
const path=require('node:path');
const {allowed,privateIP}=require('../src/main/discovery.cjs');
const root=path.resolve(__dirname,'..');
class GateError extends Error {}

const options=[
  'BatchMode=yes','StrictHostKeyChecking=yes','UpdateHostKeys=no','ConnectTimeout=6',
  'NumberOfPasswordPrompts=0','ForwardAgent=no','ForwardX11=no','ClearAllForwardings=yes',
  'ControlMaster=no','ControlPath=none','PermitLocalCommand=no','RemoteCommand=none',
  'ProxyCommand=none','ProxyJump=none','RequestTTY=no'
].flatMap(option=>['-o',option]);

// Legacy and integrated installations use the same launch job label.
// Both verification and ZIP deployment must agree on which copy is active.
const remoteApp=String.raw`app="$HOME/Applications/Uni Remote.app"
systemApp="/Applications/Uni Remote.app"
# The standard app can already occupy the system path before provisioning.
if [ -e "$systemApp" ] || [ -L "$systemApp" ]; then app="$systemApp"; fi
job=/Library/LaunchAgents/local.uniremote.firstlogin.agent.plist
if [ -e "$job" ] || [ -L "$job" ]; then
  [ -f "$job" ] && [ ! -L "$job" ] || exit 20
  program=$(/usr/bin/plutil -extract ProgramArguments.0 raw "$job") || exit 20
  case "$program" in
    "/Applications/Uni Remote.app/Contents/MacOS/Uni Remote")
      [ "$(/usr/bin/plutil -extract ProgramArguments.1 raw "$job")" = --uni-login-window ] || exit 20
      app="$systemApp";;
    /Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginAgent.app/Contents/MacOS/UniLoginAgent) ;;
    *) exit 20;;
  esac
fi`;

// Run the same fixed, read-only program on both Macs. No user input is
// interpolated into this script. Only non-sensitive, typed fields leave it.
const probe=String.raw`set -eu
export LC_ALL=C
case "$1" in
  local) app="$PWD/dist/Uni Remote.app";;
  applications) app="/Applications/Uni Remote.app";;
  remote)
    ${remoteApp}
    ;;
  *) exit 20;;
esac
plist="$app/Contents/Info.plist"
exe="$app/Contents/MacOS/Uni Remote"
[ -d "$app" ] && [ ! -L "$app" ] && [ -f "$exe" ] && [ ! -L "$exe" ] || exit 20
field() { /usr/bin/plutil -extract "$1" raw "$plist" || exit 21; }
[ "$(field CFBundleIdentifier)" = local.uniremote.desktop ] && [ "$(field CFBundleExecutable)" = 'Uni Remote' ] || exit 21
version=$(field CFBundleShortVersionString)
[ "$(field CFBundleVersion)" = "$version" ] || exit 21
source=$(field UniRemoteBuildInputSHA256)
identity=$(/usr/bin/stat -f '%d:%i' "$exe") || exit 20
/usr/bin/codesign --verify --deep --strict "$app" || exit 22
/usr/bin/codesign --verify --strict -R='anchor apple generic and identifier "local.uniremote.desktop"' "$app" || exit 22
signature=$(/usr/bin/codesign -d --verbose=4 "$app" 2>&1) || exit 22
hash=$(printf '%s\n' "$signature" | /usr/bin/awk -F= '$1=="CDHash"{print $2}')
if [ "$2" = running ]; then
  main() { /usr/bin/pgrep -u "$(/usr/bin/id -u)" -x 'Uni Remote' || exit 23; }
  pid=$(main)
  case "$pid" in ''|0|*[!0-9]*) exit 23;; esac
  [ "$(/bin/ps -p "$pid" -o comm=)" = "$exe" ] || exit 24
  # A bundle replaced in place may have the same path as a stale process.
  # Filter by file, process and mapping type together, then check its inode.
  entries=$(/usr/sbin/lsof -nP -a -p "$pid" -d txt -Ffin "$exe") || exit 25
  inode=$(/usr/bin/stat -f '%i' "$exe") || exit 25
  printf '%s\n' "$entries" | /usr/bin/awk -v p="$pid" -v i="$inode" -v f="$exe" '
    /^p/ {proc=($0=="p" p); file=0}
    /^f/ {file=proc && $0=="ftxt"; same=0; named=0}
    /^i/ {same=($0=="i" i)}
    /^n/ {named=($0=="n" f)}
    file && same && named {found=1}
    END {exit !found}' || exit 25
  [ "$(main)" = "$pid" ] || exit 23
elif [ "$2" = output ]; then
  tool="$app/Contents/Helpers/UniDisplayMode"
  [ -f "$tool" ] && [ -x "$tool" ] && [ ! -L "$tool" ] || exit 26
  /usr/bin/codesign --verify --strict -R='anchor apple generic' "$tool" || exit 26
  file=$(/usr/bin/shasum -a 256 "$tool" | /usr/bin/cut -d ' ' -f 1) || exit 26
  if [ "$#" = 4 ]; then
    [ "$hash" = "$3" ] && [ "$file" = "$4" ] || exit 26
    result=$("$tool" --output-policy) || exit 27
    [ "$file" = "$(/usr/bin/shasum -a 256 "$tool" | /usr/bin/cut -d ' ' -f 1)" ] || exit 26
    [ "$(/usr/bin/stat -f '%d:%i' "$exe")" = "$identity" ] || exit 25
    printf '%s\n' "$result"
    exit
  fi
  printf '%s\t' "$file"
elif [ "$2" != installed ]; then exit 20
fi
[ "$(/usr/bin/stat -f '%d:%i' "$exe")" = "$identity" ] || exit 25
printf '%s\t%s\t%s\n' "$version" "$source" "$hash"
`;
const problems={
  20:'找不到指定安装位置的 Uni Remote。',
  21:'版本信息或构建标识缺失，请重新打包。',
  22:'应用签名或标识验证失败。',
  23:'需要恰好一个正在运行的 Uni Remote 主进程。',
  24:'运行的是其他路径下的副本，请退出后打开最新安装版。',
  25:'无法确认运行中的映射与安装文件相同，请完全退出并重开新版。',
  26:'显示状态工具与当前签名构建不符。',
  27:'无法稳定读回显示状态。'
};

function validTarget(value,lan=allowed) {
  if(typeof value!=='string' || /[^a-zA-Z0-9._@-]/.test(value)) return false;
  // A bare name refers to an existing trusted SSH alias. Literal addresses
  // must include an account and pass the app's direct private LAN checks.
  if(/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(value)) return value.toLowerCase()!=='localhost';
  const match=/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}@([0-9.]+)$/.exec(value);
  return !!match && privateIP(match[1]) && lan(match[1])===true;
}

function readProbe(target,mode,run,expected,localApplications=false) {
  const side=target?'远端':'本机';
  try {
    // Optional arguments can only be the already validated hexadecimal
    // signature and helper digest. No paths or flags come from the peer.
    const pins=expected ? [expected.hash,expected.tool] : [];
    const args=target?[...options,'--',target,['/bin/sh -s -- remote',mode,...pins].join(' ')]
      :['-s','--',localApplications?'applications':'local',mode,...pins];
    return run(target?'/usr/bin/ssh':'/bin/sh',args,{cwd:root,input:probe,encoding:'utf8',
      stdio:['pipe','pipe','pipe'],timeout:20000,maxBuffer:32768});
  } catch(error) {
    const reason=Object.hasOwn(problems,error?.status)?problems[error.status]:'无法完成只读版本核验。';
    throw new GateError(side+reason);
  }
}

function inspect(target,mode,run,localApplications=false) {
  const side=target?'远端':'本机';
  let out=readProbe(target,mode,run,undefined,localApplications);
  let tool;
  if (mode==='output') {
    if (!/^[a-f0-9]{64}\t/.test(out)) throw new GateError(side+'显示状态工具标识无效。');
    tool=out.slice(0,64);out=out.slice(65);
  }
  const record=/^([0-9]+\.[0-9]+\.[0-9]+)\t([a-f0-9]{64})\t([a-f0-9]{40})\n$/.exec(out);
  if(!record) throw new GateError(side+'返回的构建标识无效。');
  return {version:record[1],source:record[2],hash:record[3],tool};
}

function readOutput(target,run,pins,localApplications=false) {
  const response=readProbe(target,'output',run,pins,localApplications);
  const fields=/^\{"state":([0-4]),"external":([0-3]),"canCapture":(true|false),"canChangeLayout":(true|false),"bare":(true|false)\}\n$/.exec(response);
  if (!fields || (fields[1]==='1')!==(fields[3]==='true') ||
      ((!['1','3'].includes(fields[1]) || fields[2]!=='1') && fields[4]==='true') ||
      (fields[5]==='true' && (fields[2]!=='1' || fields[1]==='1' || fields[1]==='0')))
    throw new GateError('显示状态读数不一致，已停止检查。');
  const state=['状态未知','已有活动输出','输出休眠','没有在线输出','输出未激活'][Number(fields[1])];
  const external=['外屏连接未知','驱动未检出外屏','驱动检出外屏','驱动检出 HDMI 外屏'][Number(fields[2])];
  return state+'，'+external+'，'+(fields[3]==='true'?'可检查画面来源':'禁止采集和输入')+
    '，'+(fields[4]==='true'?'允许核对布局':'禁止变更布局')+
    '，'+(fields[5]==='true'?'无可用输出且未检出实体屏':'不满足临时登录屏条件');
}

function checkPair(args,{run=execFileSync,lan=allowed,version=require('../package.json').version,
    identity=()=>require('./build-identity.cjs').buildIdentity(root)}={}) {
  const output=args.includes('--output-policy');
  const installed=args.includes('--installed-only');
  const localApplications=args.includes('--local-applications');
  const [target]=args.filter(arg=>!['--installed-only','--output-policy','--local-applications'].includes(arg));
  if((installed && output) || args.length!==1+Number(installed || output)+Number(localApplications) || !validTarget(target,lan))
    throw new GateError('请指定一个 SSH 别名或 用户名@同网段私有IPv4地址，可选 --local-applications 及 --installed-only 或 --output-policy。');
  const mode=output?'output':installed?'installed':'running';
  const expected=identity();
  const local=inspect(null,mode,run,localApplications);
  if(local.version!==version || local.source!==expected) throw new GateError('本机安装包与当前源码不符，请重新构建并更新。');
  const remote=inspect(target,mode,run);
  if(remote.version!==version || remote.source!==expected || remote.hash!==local.hash || remote.tool!==local.tool)
    throw new GateError('远端与本机不是同一份最新签名构建，请同步更新。');
  const after=inspect(null,mode,run,localApplications);
  if(identity()!==expected || after.hash!==local.hash || after.source!==expected || after.version!==version || after.tool!==local.tool)
    throw new GateError('检查期间源码或本机应用发生变化，请重新核验。');
  if (output) {
    const localState=readOutput(null,run,local,localApplications);
    const remoteState=readOutput(target,run,local);
    if (identity()!==expected) throw new GateError('检查期间源码发生变化，请重新核验。');
    return {ready:false,message:'双端 '+version+' 同版签名工具只读检查。\n本机'+localState+'。\n远端'+remoteState+
      '。\n未启动主程序，未验证实际面板电源、登录或控制。'};
  }
  return {ready:!installed,message:installed
    ? '两端安装包均为 '+version+' 同一构建。未核对运行进程，不可据此开始实机测试。'
    : '两端均在运行当前源码对应的 '+version+' 同一签名构建，版本核验通过。'};
}

if(require.main===module) {
  try {console.log(checkPair(process.argv.slice(2)).message);}
  catch(error) {
    // Never print raw child errors, SSH destinations, paths or signing data.
    console.error(error instanceof GateError ? error.message : '无法核验当前构建，已停止。');
    process.exitCode=1;
  }
}
module.exports={checkPair,validTarget,remoteApp,sshOptions:Object.freeze([...options])};
