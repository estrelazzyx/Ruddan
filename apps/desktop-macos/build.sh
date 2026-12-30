#!/bin/sh
# 构建 Ruddan 的 macOS 原生桌面壳：编译成一个 Ruddan.app。
#
#   sh marina/apps/desktop-macos/build.sh [输出的 .app 路径]
#
# 只需要 Xcode 命令行工具（swiftc、macOS SDK），不需要完整的 Xcode，也不需要 Rust。
# 做不了正式签名，这里做临时签名；对外分发时请用发布证书重签。
set -eu
cd "$(dirname "$0")"

APP="${1:-build/Ruddan.app}"
case "$APP" in
  *.app) ;;
  *) echo "请指定 .app 输出路径" >&2; exit 1 ;;
esac
case "$APP" in /*) ;; *) APP="$PWD/$APP" ;; esac

check_output() {
  mode=new
  if [ -L "$APP" ]; then
    echo "不能将应用写到符号链接" >&2
    exit 1
  fi
  if [ -e "$APP" ]; then
    mode=$(stat -f '%d:%i' "$APP")
    plist="$APP/Contents/Info.plist"
    if [ ! -x "$APP/Contents/MacOS/Ruddan" ] ||
       [ "$(plutil -extract CFBundleIdentifier raw "$plist" 2>/dev/null)" != dev.marina.desktop ] ||
       [ "$(plutil -extract CFBundleExecutable raw "$plist" 2>/dev/null)" != Ruddan ]; then
      echo "已有其他文件或应用，请选择新的输出路径" >&2
      exit 1
    fi
  fi
}
check_output
SDK="$(xcrun --show-sdk-path)"
ARCH="$(uname -m)"

parent=$(dirname "$APP")
mkdir -p "$parent"
stage=$(mktemp -d "$parent/.ruddan-build.XXXXXX")
trap 'rm -rf "$stage"' EXIT
bundle="$stage/Ruddan.app"
mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Resources"

swiftc \
  -swift-version 5 \
  -O \
  -sdk "${SDK}" \
  -target "${ARCH}-apple-macos12.0" \
  -framework AppKit -framework WebKit -framework UserNotifications \
  Sources/*.swift \
  -o "$bundle/Contents/MacOS/Ruddan"

cp Info.plist "$bundle/Contents/Info.plist"
printf 'APPL????' > "$bundle/Contents/PkgInfo"
codesign --force --sign - --timestamp=none "$bundle"
codesign --verify --strict "$bundle"

# 同级目录内原子交换。新建时若位置已被占用则保留原样。
check_output
xcrun swift - "$bundle" "$APP" "$mode" <<'SWIFT'
import Darwin
let args = CommandLine.arguments
let replace = args[3] != "new"
if replace {
    var current = stat()
    guard lstat(args[2], &current) == 0, "\(current.st_dev):\(current.st_ino)" == args[3] else {
        fputs("输出目录有变动，请检查后重试\n", stderr)
        exit(1)
    }
}
let flags = replace ? RENAME_SWAP : RENAME_EXCL
if renamex_np(args[1], args[2], UInt32(flags)) != 0 {
    perror("Ruddan")
    exit(1)
}
SWIFT
echo "已构建 ${APP}（临时签名）"
