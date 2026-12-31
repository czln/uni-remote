#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
[[ "$EUID" -ge 501 && "$(uname -s)" == Darwin ]] || exit 64
out="$PWD/work/enroll-tests"
mkdir -p "$out"
test ! -L "$out"
temp=$(mktemp -d "$out/trial.XXXXXX")
trap '/bin/rm -rf "$temp"' EXIT
sdk=$(xcrun --sdk macosx --show-sdk-path)
if [[ -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ]]; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
compile() {
    xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.4 -std=c++20 -fobjc-arc -arch arm64 \
        -O2 -Wall -Wextra -Werror "$@"
}
export UNI_FIRST_LOGIN_INSTALL=0123456789abcdef0123456789abcdef
compile -c native/mac/first-login/Enrollment.mm -o "$temp/Enrollment.o"
compile scripts/mac-first-login/enrollment-tests.mm -framework Foundation -o "$temp/verify"
if nm -u "$temp/verify" | grep -E 'getpwuid|NSHomeDirectory|NSUserName'; then
    echo 'Unexpected real account lookup in test executable' >&2
    exit 1
fi
(cd "$temp" && ./verify)
node - "$temp" <<'EOF'
const fs=require('node:fs'), path=require('node:path');
const {createEnrollment}=require('./src/main/login-enrollment.cjs');
const dir=path.join(process.argv[2],'cross','mock','Library','Application Support','Uni Remote');
fs.mkdirSync(dir,{recursive:true,mode:0o700});
const owner='a'.repeat(64), peer='b'.repeat(64);
const peers=[{id:peer,name:'模拟 / 测试 🖥',platform:'darwin'},
  {id:'c'.repeat(64),name:'Other',platform:'win32'}];
const write=(name,data)=>fs.writeFileSync(path.join(dir,name),data,{flag:'wx',mode:0o600});
write('identity.json','opaque-test-fixture');
write('sharing.json',JSON.stringify({enabled:true}));
write('trusted.json',JSON.stringify({owner,peers}));
const grants=createEnrollment({dir,pairing:{id:owner,trusted:()=>peers},eligible:()=>true});
grants.activate(process.env.UNI_FIRST_LOGIN_INSTALL);
grants.enable(peer);
EOF
(cd "$temp/cross" && ../verify --check-js-profile)
TMPDIR="$temp" node --test test/login-enrollment.test.cjs
