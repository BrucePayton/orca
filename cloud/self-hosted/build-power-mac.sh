#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
arch=${1:-$(uname -m)}
case "$arch" in
  x64) arch=x86_64 ;;
  x86_64|arm64) ;;
  *) exit 2 ;;
esac
mkdir -p "$(dirname "$2")"
/usr/bin/xcrun clang -arch "$arch" -mmacosx-version-min=13.4 -fobjc-arc -O2 -Wall -Wextra \
  -framework Foundation -framework IOKit mobile-power.m -o "$2"
/usr/bin/codesign --force --sign - "$2"
