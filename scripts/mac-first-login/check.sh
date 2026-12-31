#!/bin/bash
# Tests run only against generated local data and loopback TLS fixtures.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
for name in policy wire peercode setup enrollment beacon relay xpc xpc-requirement tls server; do
    printf '\n[%s]\n' "$name"
    bash "scripts/mac-first-login/check-$name.sh"
done
/usr/bin/python3 -I -B scripts/mac-first-login/package-tests.py
printf '首次登录组件隔离测试通过。未安装或启动系统服务。\n'
