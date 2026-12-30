#!/bin/sh
# Resolve everything relative to this file. The receiver stores no data in the installation directory.
set -eu
cd "$(dirname "$0")"
node=node
if [ -x "./runtime/node" ]; then node=./runtime/node; fi
if ! command -v "$node" >/dev/null 2>&1 || ! "$node" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>24||a===24&&b>=2?0:1)' 2>/dev/null; then
  printf '%s\n' '请先安装 Node.js 24.2 或更高版本，再打开收件机。' 'Install Node.js 24.2 or later, then start the receiver again.' >&2
  exit 1
fi
exec "$node" ./ruddan-receiver.mjs "$@"
