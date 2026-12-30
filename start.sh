#!/bin/sh
set -eu
cd "$(dirname "$0")"
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
export PATH
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  printf '%s\n' '请先安装 Node.js 24 和 npm，然后重新打开 Ruddan。' 'Install Node.js 24 with npm from https://nodejs.org/'
  exit 1
fi
exec npm start -- --open
