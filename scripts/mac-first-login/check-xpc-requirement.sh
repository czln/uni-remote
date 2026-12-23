#!/bin/bash
# One process, self-inspection and anonymous XPC only. Default to ad hoc.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
if [[ $EUID -eq 0 || $# -gt 1 || ( $# -eq 1 && "$1" != --sign-development ) ]]; then
    echo 'Usage: bash scripts/mac-first-login/check-xpc-requirement.sh [--sign-development]' >&2
    exit 64
fi
mkdir -p work/first-xpc
[[ ! -L work/first-xpc ]]
out=$(mktemp -d work/first-xpc/requirement.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
mode=-DUR_XPC_ADHOC_CHECK
if [[ $# -eq 1 ]]; then mode=-DUR_XPC_APPLE_SIGNED_CHECK; fi
xcrun clang++ "$mode" -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -arch arm64 \
    -fobjc-arc -fvisibility=hidden -mmacosx-version-min=14.4 \
    scripts/mac-first-login/xpc-requirement-tests.mm -framework Foundation -framework Security -o "$out/check"
nm -uj "$out/check" > "$out/imports"
strings "$out/check" > "$out/strings"
if grep -Eq '^_(nw_.*|CG.*|AX.*|connect|accept|bind|listen|socket.*|bootstrap_.*|popen|system|exec.*)$' "$out/imports" ||
    grep -Eq '^initWith(Mach)?ServiceName:' "$out/strings"; then
    echo 'Unexpected capability in the anonymous XPC requirement fixture' >&2
    exit 1
fi
identity=-
if [[ $# -eq 1 ]]; then
    # Optional local development check. Never select a different signer on failure.
    identity=$(node -e '
      const {execFileSync}=require("node:child_process");
      const {developmentIdentity}=require("./scripts/pack-mac.cjs");
      process.stdout.write(developmentIdentity(execFileSync("/usr/bin/security",
          ["find-identity","-v","-p","codesigning"],{encoding:"utf8"})));
    ' 2>/dev/null) || { echo 'Apple Development test identity unavailable' >&2; exit 1; }
    [[ "$identity" =~ ^[A-F0-9]{40}$ ]]
fi
if ! /usr/bin/codesign --force --options runtime --identifier local.uniremote.tests.xpc-requirement \
       --timestamp=none --sign "$identity" "$out/check" 2>/dev/null ||
   ! /usr/bin/codesign --verify --strict "$out/check" 2>/dev/null; then
    echo 'Cannot sign or verify anonymous XPC fixture' >&2
    exit 1
fi
unset identity
if ! (cd "$out" && ./check) 2>"$out/result"; then
    grep -E '^(FAIL anonymous XPC|Unexpected (request|callback|reply))' "$out/result" >&2 || true
    echo 'The signing requirement check did not pass in this environment' >&2
    exit 1
fi
