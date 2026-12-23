#!/bin/bash
# macOS only. No real agent, system permissions or application profiles.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $EUID -ne 0 && $# == 0 && $(uname -s) == Darwin ]] || exit 64
umask 077
mkdir -p work/first-launch
temp=$(mktemp -d "$PWD/work/first-launch/fixture.XXXXXX")
trap '/bin/rm -rf "$temp"' EXIT
app="$temp/AccessFixture.app"
mkdir -p "$app/Contents/MacOS"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleName</key><string>AccessFixture</string>
<key>CFBundleIdentifier</key><string>local.uniremote.tests.accessfixture</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleExecutable</key><string>AccessFixture</string>
<key>LSBackgroundOnly</key><true/>
</dict></plist>
PLIST
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
xcrun clang -isysroot "$sdk" -Wall -Werror -O2 -mmacosx-version-min=14.4 -x c - -o "$app/Contents/MacOS/AccessFixture" <<'C'
#include <stdio.h>
#include <string.h>
int main(int argc,char **argv) {
    if (argc!=2 || strcmp(argv[1],"--check-access")) return 64;
    return printf("UR_ACCESS 1 0\n")==14 ? 0:1;
}
C
codesign --sign - --force --options runtime --timestamp=none "$app" 2>/dev/null
codesign --verify --strict "$app"
node - "$app" <<'JS'
const assert=require('node:assert/strict');
const {execFile}=require('node:child_process');
const {createAgentAccess}=require('./src/main/login-agent-access.cjs');
const fixture=process.argv[2];
const expected='/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginAgent.app';
const access=createAgentAccess({installed:()=>true,run:(cmd,args,opts,done)=>{
  assert.equal(cmd,'/usr/bin/open');
  assert.equal(args[7],expected);
  assert(fixture.endsWith('/AccessFixture.app'));
  args[7]=fixture;
  execFile(cmd,args,opts,done);
}});
access().then(result=>{
  assert.deepEqual(result,{screen:true,input:false});
  console.log('PASS: isolated Launch Services round trip, no permission APIs');
}).catch(()=>{console.error('Failed to read the fixed application test response');process.exitCode=1;});
JS
