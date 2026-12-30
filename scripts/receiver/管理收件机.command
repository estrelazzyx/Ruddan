#!/bin/sh
cd "$(dirname "$0")" || exit 1
/bin/sh ./start.sh --manage
result=$?
if [ -t 0 ]; then
  printf '\n按回车关闭管理窗口。Press Return to close. '
  read -r answer
fi
exit "$result"
