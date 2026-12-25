#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p work/native
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -Inative/mac -mmacosx-version-min=14.0 native/mac/{Channel,Decoder,Metrics}.mm \
    scripts/mac-perf/NativeTests.mm -framework CoreFoundation -framework Foundation \
    -framework CoreMedia -framework CoreVideo -framework VideoToolbox -o work/native/check
work/native/check
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -Inative/mac -mmacosx-version-min=14.0 scripts/mac-perf/DisplayRestoreTests.mm \
    -framework Foundation -framework CoreGraphics -o work/native/display-restore
if nm -u work/native/display-restore | grep -E 'CG(Display|.*DisplayList|Configure|MainDisplay|.*DisplayConfiguration)|NSClassFromString|_IO(Service|Registry|Iterator|PM)'; then
    echo 'Unexpected display access in simulation' >&2
    exit 1
fi
work/native/display-restore

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/AdaptiveRateTests.cpp -o work/native/adaptive-rate
work/native/adaptive-rate

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/CaptureRateTests.cpp -o work/native/capture-rate
work/native/capture-rate

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/flash/freshness-test.cpp -o work/native/freshness-test
work/native/freshness-test

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/SourceSkipTests.cpp -o work/native/source-skip
work/native/source-skip

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -Inative/mac -mmacosx-version-min=14.0 native/mac/{Channel,Metrics}.mm \
    scripts/mac-perf/SyncStateTests.mm -framework Foundation -framework CoreFoundation \
    -o work/native/sync-state
work/native/sync-state

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/LoginVisibilityTests.cpp -o work/native/login-visibility
work/native/login-visibility

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -fsanitize=address,undefined \
    -Inative/mac -mmacosx-version-min=14.0 scripts/mac-perf/ByteCreditTests.cpp \
    -o work/native/byte-credit
work/native/byte-credit

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -fsanitize=address,undefined -fno-omit-frame-pointer -DUR_DIRECT_TLS_TEST \
    -Inative/mac -mmacosx-version-min=14.0 native/mac/{Channel,DirectTls,Metrics}.mm \
    scripts/mac-perf/DirectTlsTests.mm -framework Foundation -framework CoreFoundation \
    -framework Network -framework Security -o work/native/direct-tls-tests
ASAN_OPTIONS=detect_leaks=0 UBSAN_OPTIONS=halt_on_error=1 work/native/direct-tls-tests
