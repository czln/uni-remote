#!/bin/bash
# Builds only. Neither the broker nor the graphical agent is ever executed.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
if [[ $# -gt 2 || ( $# -gt 0 && "$1" != --sign-development ) ||
      ( $# -eq 2 && ! "$2" =~ ^[A-F0-9]{40}$ ) || $EUID -eq 0 ]]; then
    echo 'Usage as an ordinary user: bash scripts/mac-first-login/build.sh [--sign-development [identity SHA-1]]' >&2
    exit 64
fi
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || exit 69
out=work/first-login/unified
mkdir -p "$out"
[[ ! -L "$out" ]]
dir=$(mktemp -d "$out/build.XXXXXX")
trap '/bin/rm -rf "$dir"' EXIT
module=native/mac/first-login
broker=UniLoginBroker
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
cc=(xcrun clang++ -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter -Wno-deprecated-declarations
    -isysroot "$sdk" -arch arm64 -mmacosx-version-min=14.4 -fobjc-arc -fvisibility=hidden -Inative/mac -I"$module")
swift=(xcrun swiftc -sdk "$sdk" -target arm64-apple-macosx14.4 -O -warnings-as-errors -module-cache-path "$out/SwiftCache")
for name in PeerCode Broker Server Beacon Enrollment VideoRelay TLS Wire; do
    "${cc[@]}" -c "$module/$name.mm" -o "$dir/$name.o"
done
"${cc[@]}" -c native/mac/Channel.mm -o "$dir/Channel.o"
"${swift[@]}" -parse-as-library -module-name URFirstTLS -emit-object "$module/TLSKey.swift" -o "$dir/TLSKey.o"
"${swift[@]}" "$dir"/*.o -lc++ -framework Foundation -framework Network -framework Security \
    -framework SystemConfiguration -o "$dir/$broker"
nm -uj "$dir/$broker" > "$dir/broker-symbols"
if grep -Eq '^_(CGEvent.*|CGWindow.*|CGDisplay.*|AX.*|exec.*|system|popen|OBJC_CLASS_\$_(SCStream|NSApplication))$' "$dir/broker-symbols"; then
    echo 'Unexpected GUI dependency in broker' >&2
    exit 1
fi
grep -q '^_nw_listener_create$' "$dir/broker-symbols"
if strings "$dir/$broker" | grep -E '^PORT %'; then
    echo 'Unexpected test endpoint in release build' >&2
    exit 1
fi
id=local.uniremote.firstlogin
cert=-
if [[ $# -eq 2 ]]; then
    cert="$2"
elif [[ $# -eq 1 ]]; then
    cert=$(node -e '
      const {execFileSync}=require("node:child_process");
      const {developmentIdentity}=require("./scripts/pack-mac.cjs");
      process.stdout.write(developmentIdentity(execFileSync("/usr/bin/security",
          ["find-identity","-v","-p","codesigning"],{encoding:"utf8"})));
    ')
    [[ "$cert" =~ ^[A-F0-9]{40}$ ]]
fi
chmod 0755 "$dir/$broker"
codesign --force --options runtime --identifier "$id.broker" --timestamp=none --sign "$cert" "$dir/$broker"
codesign --verify --strict "$dir/$broker"
if [[ "$cert" != "-" ]]; then
    codesign --verify --strict '-R=anchor apple generic and certificate leaf[subject.CN] = "Apple Development: "*' "$dir/$broker"
fi
[[ $(stat -f %z "$dir/$broker") -le 4194304 ]] || { echo 'Broker exceeds the 4 MiB installer limit' >&2; exit 1; }
[[ ! -L "$out/$broker" ]]
mv -f "$dir/$broker" "$out/$broker"
echo '已编译并验证 UniLoginBroker。图形登录入口由主应用打包器编译。未安装或启动服务。'
