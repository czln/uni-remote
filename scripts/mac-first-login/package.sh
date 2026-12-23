#!/bin/bash
# Build an offline, administrator-reviewable package. Never sign or install it.
set -euo pipefail
if [[ $# != 2 || "$1" != --account || "$EUID" == 0 ]]; then
    echo 'Usage: bash scripts/mac-first-login/package.sh --account <local-short-name>' >&2
    exit 64
fi
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
cd -P "$(dirname "$0")/../.."
exec /usr/bin/python3 -I -B scripts/mac-first-login/verify-package.py --account "$2"
