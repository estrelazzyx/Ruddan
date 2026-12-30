#!/bin/sh
# 由 Linux 测试机准备独立的网络命名空间。这里不改动网络配置，也不用管理员权限。
set -eu
test "$(id -u)" != 0
test -d "${MARINA_PACKAGING_CACHE:?需要含当前平台依赖的 npm 缓存}/_cacache"
export MARINA_LOOPBACK_ONLY=1 MARINA_PACKAGING_E2E=1
node --test install/packaging/single/accept.mjs
node --test --test-name-pattern '经管道安装后|本地安装保留源码' install/packaging/test/release.test.mjs
