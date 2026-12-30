#!/bin/sh
# 在专属空目录测试构建和替换，不触碰 Applications、工作区预览或用户配置。
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/ruddan-build.XXXXXX")
trap 'rm -rf "$work"' EXIT
root="$work/预览 & test"
mkdir "$root" "$work/tools"
printf '#!/bin/sh\nexit 42\n' > "$work/tools/swiftc"
chmod +x "$work/tools/swiftc"

refuse() {
  if PATH="$work/tools:$PATH" sh build.sh "$1" >"$work/expected.log" 2>&1; then
    echo "错误地接收了输出路径 $1" >&2
    exit 1
  fi
}
mkdir "$root/Other.app"
echo original > "$root/Other.app/README"
refuse "$root/Other.app"
test "$(cat "$root/Other.app/README")" = original
refuse "$root"
test -f "$root/Other.app/README"
ln -s "$root/Other.app" "$root/Alias.app"
refuse "$root/Alias.app"
test -L "$root/Alias.app"
echo "无关目录、其他应用和符号链接保留"

app="$root/Ruddan.app"
sh build.sh "$app"
test -x "$app/Contents/MacOS/Ruddan"
codesign --verify --strict "$app"
before=$(stat -f %i "$app")
refuse "$app"
test "$before" = "$(stat -f %i "$app")"
codesign --verify --strict "$app"
echo "模拟编译失败后仍能校验旧构建"
mv "$work/tools/swiftc" "$work/tools/codesign"
refuse "$app"
test "$before" = "$(stat -f %i "$app")"
codesign --verify --strict "$app"
echo "模拟签名失败后仍能校验旧构建"
sh build.sh "$app"
test "$before" != "$(stat -f %i "$app")"
codesign --verify --strict "$app"
test -z "$(find "$root" -name '.ruddan-build.*' -print)"
echo "同一位置连续构建成功，未留下暂存目录"
