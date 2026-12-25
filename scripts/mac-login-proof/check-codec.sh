#!/bin/bash
# Build in an ephemeral directory. --build-only never starts the probe.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $# == 0 || ( $# == 1 && $1 == --build-only ) ]] || exit 64
umask 077
ulimit -c 0
tmp=$(mktemp -d "${TMPDIR:-/tmp}/uni-login-codec.XXXXXX")
trap '/bin/rm -rf "$tmp"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
xcrun clang++ -isysroot "$sdk" -arch arm64 -mmacosx-version-min=14.4 -std=c++20 \
    -O2 -fobjc-arc -Wall -Wextra -Werror -Wno-unused-parameter -Inative/mac \
    scripts/mac-login-proof/CodecProof.mm native/mac/{Encoder,Decoder,Channel,Metrics}.mm \
    -framework Foundation -framework VideoToolbox -framework CoreMedia -framework CoreVideo \
    -o "$tmp/proof"
nm -uj "$tmp/proof" > "$tmp/imports"
for symbol in _socketpair _VTCompressionSessionEncodeFrameWithOutputHandler \
    _VTDecompressionSessionDecodeFrameWithOutputHandler \
    _kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder \
    _kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder; do
    grep -qx "$symbol" "$tmp/imports"
done
if grep -E '^_(CG|AX|IOHID|SCStream|MTL|nw_|inet_|getaddrinfo|OBJC_CLASS_\$_(NSWorkspace|NSWindow|NSApplication|NSEvent|NSScreen|SC[A-Z]|AVCapture|NSURL|NSTask))|^_(socket|bind|listen|accept|connectx?|send(to)?|recv(from)?|popen|system|exec[a-z]*|posix_spawnp?|fopen|open(at)?|freopen)(\$|$)' "$tmp/imports" >&2; then
    echo "Unexpected capability in isolated codec proof" >&2
    exit 1
fi
if [[ $# == 0 ]]; then "$tmp/proof"; else echo "PASS build and import checks only"; fi
