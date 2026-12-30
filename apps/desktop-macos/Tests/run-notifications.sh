#!/bin/sh
# 编译本机的消息处理器和隐藏的测试页面。没有链接应用入口或系统通知发送器。
set -eu
cd "$(dirname "$0")/.."
work="$(mktemp -d "${TMPDIR:-/tmp}/marina-notices.XXXXXX")"
trap 'rm -rf "$work"' EXIT
swiftc -swift-version 5 -target "$(uname -m)-apple-macos12.0" -sdk "$(xcrun --show-sdk-path)" \
  -warnings-as-errors -framework AppKit -framework WebKit \
  Sources/DesktopNotice.swift Sources/WebContentController.swift Tests/Notifications.swift -o "$work/test"
mkdir -p "$work/home" "$work/tmp"
HOME="$work/home" CFFIXED_USER_HOME="$work/home" TMPDIR="$work/tmp" MARINA_TEST_EXPORT_DIR="$work/tmp" "$work/test"
