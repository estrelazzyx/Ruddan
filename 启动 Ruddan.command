#!/bin/sh
cd "$(dirname "$0")" || exit 1
/bin/sh ./start.sh
result=$?
if [ "$result" != 0 ] && [ "$result" != 130 ] && [ -t 0 ]; then
  printf '\n按回车关闭窗口。Press Return to close. '
  read -r answer
fi
exit "$result"
