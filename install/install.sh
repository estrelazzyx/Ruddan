#!/bin/sh
# Ruddan 一条命令安装（macOS、Linux）。不要求机器上预装 Node 或其他脚本运行时（FR-INS-01、FR-INS-09）。
# 用法见下面的 usage()，或执行 sh install.sh --help。
#
# 这个脚本只做不需要 Node 的三件事：取运行时并校验、放一份程序副本（从地址下载时先核验）、
# 把剩下的交给 install.mjs。
#
# 从地址下载的程序副本必须能核对：SHA256 校验值、Ed25519 签名，至少给一样；都不给就拒绝安装，
# 除非显式设 MARINA_ALLOW_UNVERIFIED=1。发布时生成的 ruddan-install-<版本>.sh 把这几样固定在脚本里，
# 用户只需要执行那一个文件。签名用刚装好的私有 Node 验，验签的程序写在本脚本里，不从下载的包里取。
#
# 注意：变量一律写成 ${名字}。macOS 自带的 /bin/sh 在变量名后面紧跟中文时会解析错，
# 而 sh -n 查不出这种错。
set -eu
umask 022

NODE_VERSION='24.24.0'
NODE_DIST_BASE='https://nodejs.org/dist'

HOME_DIR="${MARINA_HOME:-${HOME}/.marina}"
SOURCE=''
MARINA_SOURCE="${MARINA_SOURCE:-}"
MARINA_SHA256="${MARINA_SHA256:-}"
MARINA_SIGNATURE="${MARINA_SIGNATURE:-}"
MARINA_PUBLIC_KEY="${MARINA_PUBLIC_KEY:-}"
MARINA_ALLOW_UNVERIFIED="${MARINA_ALLOW_UNVERIFIED:-}"
START_FLAG='yes'
PATH_FLAG='yes'

die() {
  printf '安装失败：%s\n' "${1}" >&2
  exit 1
}

info() {
  printf '%s\n' "${1}"
}

usage() {
  cat <<'USAGE'
Ruddan 一条命令安装（macOS、Linux）。不要求机器上预装 Node 或其他脚本运行时。

从源码目录安装：
  sh marina/install/install.sh
经管道执行（程序副本从地址下载，必须给出校验值或签名）：
  MARINA_SOURCE=https://<发布地址>/ruddan-<版本>.tar.gz MARINA_SHA256=<校验值> sh -s -- --no-start
  或者直接执行发布时生成的 ruddan-install-<版本>.sh（校验值与签名已固定在里面）。

选项：
  --home <目录>          安装根目录，默认 ~/.marina
  --source <目录或地址>  程序副本的来源，默认是本脚本所在目录的上一级
  --sha256 <值>          程序副本的 SHA256（从地址下载时用）
  --signature <值>       程序副本的 Ed25519 签名，base64（从地址下载时用）
  --public-key <值>      发布公钥，base64（核对签名时用）
  --no-start             装完不启动
  --no-path              不往搜索路径上挂 ruddan 命令
  --allow-missing-web    Web 界面构建失败也继续（开发期用；装出来的产品会没有界面）

环境变量：MARINA_HOME（安装根目录）、MARINA_SOURCE、MARINA_SHA256、MARINA_SIGNATURE、MARINA_PUBLIC_KEY，
以及 MARINA_ALLOW_UNVERIFIED=1（明知不核验也要装，不建议）。
USAGE
}

# 核对程序副本签名的那一小段程序，用刚装好的私有 Node 运行。
# 它写在这里而不是下载的包里，这样验签不依赖被验签的东西。只用双引号，因为外面是单引号。
VERIFY_SOURCE_JS='import { readFileSync } from "node:fs";
import { createPublicKey, verify } from "node:crypto";
const [file, signature, key] = process.argv.slice(1);
try {
  const public_key = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
  process.exit(verify(null, readFileSync(file), public_key, Buffer.from(signature, "base64")) ? 0 : 1);
} catch {
  process.exit(2);
}'

while [ "$#" -gt 0 ]; do
  case "${1}" in
    --home) HOME_DIR="${2}"; shift 2 ;;
    --source) SOURCE="${2}"; MARINA_SOURCE="${2}"; shift 2 ;;
    --no-start) START_FLAG='no'; shift ;;
    --no-path) PATH_FLAG='no'; shift ;;
    --allow-missing-web) MARINA_ALLOW_MISSING_WEB='1'; export MARINA_ALLOW_MISSING_WEB; shift ;;
    --sha256) MARINA_SHA256="${2}"; shift 2 ;;
    --signature) MARINA_SIGNATURE="${2}"; shift 2 ;;
    --public-key) MARINA_PUBLIC_KEY="${2}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "不认识的参数：${1}" ;;
  esac
done

need() {
  command -v "${1}" >/dev/null 2>&1 || die "缺少 ${1}，请先安装它。"
}

# 取一个文件。优先 curl，其次 wget。
fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 -o "${2}" "${1}"
  else
    wget -q -O "${2}" "${1}"
  fi
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${1}" | awk '{print $1}'
  else
    sha256sum "${1}" | awk '{print $1}'
  fi
}

# 从地址下载的程序副本：先核对，再解压。校验值和签名至少给一样。
verify_source() {
  if [ -z "${MARINA_SHA256}" ] && [ -z "${MARINA_SIGNATURE}" ]; then
    [ "${MARINA_ALLOW_UNVERIFIED}" = '1' ] || die "从地址下载的程序副本没有可以核对的校验值或签名，已中止。请用发布时生成的安装脚本（里面固定了校验值与签名），或用 MARINA_SHA256 / MARINA_SIGNATURE 指明；确实要不核验就安装时设 MARINA_ALLOW_UNVERIFIED=1。"
    info "警告：没有核对程序副本的完整性就安装（MARINA_ALLOW_UNVERIFIED=1）。"
    return 0
  fi
  ACTUAL="$(sha256_of "${1}")"
  if [ -n "${MARINA_SHA256}" ]; then
    [ "${ACTUAL}" = "${MARINA_SHA256}" ] || die "程序副本的校验值不符（期望 ${MARINA_SHA256}，实际 ${ACTUAL}），已中止。"
    info "程序副本：SHA256 核对通过。"
  fi
  if [ -n "${MARINA_SIGNATURE}" ]; then
    [ -n "${MARINA_PUBLIC_KEY}" ] || die "给了签名但没有给公钥（MARINA_PUBLIC_KEY），没法核对，已中止。"
    if "${NODE_BIN}" --input-type=module -e "${VERIFY_SOURCE_JS}" "${1}" "${MARINA_SIGNATURE}" "${MARINA_PUBLIC_KEY}"; then
      info "程序副本：签名核对通过。"
    else
      die "程序副本的签名核对未通过（文件、签名与公钥对不上），已中止。"
    fi
  fi
}

# 解压之前先看一眼包里有什么：不收链接，也不收指向解压目录之外的路径。
check_archive() {
  if tar -tvzf "${1}" | awk 'substr($0, 1, 1) == "l" || substr($0, 1, 1) == "h" { bad = 1 } END { exit bad ? 0 : 1 }'; then
    die "程序副本里有链接，不安装。"
  fi
  if tar -tzf "${1}" | awk '$0 ~ /^\// || $0 ~ /(^|\/)\.\.(\/|$)/ { bad = 1 } END { exit bad ? 0 : 1 }'; then
    die "程序副本里有指向解压目录之外的路径，不安装。"
  fi
}

# 本地源码安装不要复制上次构建的程序、开发数据和配置。分两步检查 tar 的退出码。
copy_tree() {
  source_root="$(cd "${1}" && pwd -P)"
  target="${2}"
  set --
  # 允许在项目内指定单独的安装根目录，复制时不要把自己一并收进来。
  for skip in "${HOME_DIR}" "${WORK}"; do
    case "${skip}" in
      "${source_root}") die "请为安装目录和源码目录选择不同的位置" ;;
      "${source_root}"/*) set -- "$@" --exclude "./${skip#"${source_root}"/}" ;;
    esac
  done
  (cd "${source_root}" && tar -cf - "$@" --exclude node_modules --exclude .git --exclude .data \
    --exclude .env --exclude '.env.*' --exclude .npmrc --exclude .DS_Store \
    --exclude '*.log' --exclude '*.pem' --exclude '*.key' --exclude '*.p12' --exclude '*.pfx' \
    --exclude './apps/web/dist' --exclude './apps/desktop/resources' \
    --exclude './apps/desktop/src-tauri/target' --exclude './apps/desktop/src-tauri/gen' \
    --exclude './apps/desktop-macos/build' .) > "${WORK}/program.tar"
  (cd "${target}" && tar -xf -) < "${WORK}/program.tar"
}

need tar
command -v curl >/dev/null 2>&1 || need wget
command -v shasum >/dev/null 2>&1 || need sha256sum

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) die "暂不支持的系统：$(uname -s)（目前支持 macOS 与 Linux）" ;;
esac
case "$(uname -m)" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) die "暂支持的处理器架构里没有 $(uname -m)" ;;
esac

DIST="node-v${NODE_VERSION}-${os}-${arch}"
TARBALL="${DIST}.tar.gz"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/marina-install.XXXXXX")"
WORK="$(cd "${WORK}" && pwd -P)"
RELEASE=''
cleanup_install() {
  status=$?
  rm -rf "${WORK}"
  # 启动失败可能发生在切换之后。只清理本次创建且未成为当前版本的副本。
  if [ "${status}" != 0 ] && [ -n "${RELEASE}" ] && [ ! "${RELEASE}" -ef "${HOME_DIR}/app/current" ]; then
    rm -rf "${RELEASE}"
  fi
}
trap cleanup_install EXIT
trap 'exit 1' INT TERM

mkdir -p "${HOME_DIR}/runtime" "${HOME_DIR}/app/releases" "${HOME_DIR}/log" "${HOME_DIR}/run" "${HOME_DIR}/data"
HOME_DIR="$(cd "${HOME_DIR}" && pwd -P)"
chmod 700 "${HOME_DIR}/data" "${HOME_DIR}/run"

# 一、运行时：已有同版本的私有 Node 就复用，否则下载官方包并校验。
NODE_BIN="${HOME_DIR}/runtime/node/bin/node"
NODE_OK='no'
if [ -x "${NODE_BIN}" ]; then
  FOUND_VERSION="$("${NODE_BIN}" -v 2>/dev/null || true)"
  [ "${FOUND_VERSION}" = "v${NODE_VERSION}" ] && NODE_OK='yes'
fi
if [ "${NODE_OK}" = 'yes' ]; then
  info "运行时：已有 Node v${NODE_VERSION}，复用。"
else
  info "运行时：下载 Node v${NODE_VERSION}（${os}-${arch}）……"
  fetch "${NODE_DIST_BASE}/v${NODE_VERSION}/${TARBALL}" "${WORK}/${TARBALL}"
  fetch "${NODE_DIST_BASE}/v${NODE_VERSION}/SHASUMS256.txt" "${WORK}/SHASUMS256.txt"
  EXPECTED="$(awk -v f="${TARBALL}" '$2 == f { print $1 }' "${WORK}/SHASUMS256.txt")"
  [ -n "${EXPECTED}" ] || die "官方校验清单里找不到 ${TARBALL}"
  ACTUAL="$(sha256_of "${WORK}/${TARBALL}")"
  [ "${ACTUAL}" = "${EXPECTED}" ] || die "Node 安装包校验不符（期望 ${EXPECTED}，实际 ${ACTUAL}），已中止。"
  mkdir -p "${WORK}/node"
  tar -xzf "${WORK}/${TARBALL}" -C "${WORK}/node"
  [ -d "${WORK}/node/${DIST}" ] || die "解出来的目录里没有 ${DIST}"
  rm -rf "${HOME_DIR}/runtime/node.new"
  mv "${WORK}/node/${DIST}" "${HOME_DIR}/runtime/node.new"
  rm -rf "${HOME_DIR}/runtime/node"
  mv "${HOME_DIR}/runtime/node.new" "${HOME_DIR}/runtime/node"
  info "运行时：Node v${NODE_VERSION} 已就位。"
fi
[ -x "${NODE_BIN}" ] || die "运行时没有装好：${NODE_BIN} 不可执行"

# 二、程序副本：来自本地目录，或一个 .tar.gz 地址。
if [ -z "${SOURCE}" ]; then
  if [ -n "${MARINA_SOURCE}" ]; then
    SOURCE="${MARINA_SOURCE}"
  else
    SCRIPT_DIR="$(cd "$(dirname "${0}")" 2>/dev/null && pwd)" || SCRIPT_DIR=''
    case "${SCRIPT_DIR}" in
      ''|/) die "经管道执行时必须用 MARINA_SOURCE 指明程序副本从哪里来。" ;;
    esac
    SOURCE="$(dirname "${SCRIPT_DIR}")"
  fi
fi

case "${SOURCE}" in
  http://*|https://*)
    info "程序副本：从 ${SOURCE} 下载……"
    mkdir -p "${WORK}/src"
    fetch "${SOURCE}" "${WORK}/source.tar.gz"
    verify_source "${WORK}/source.tar.gz"
    check_archive "${WORK}/source.tar.gz"
    tar -xzf "${WORK}/source.tar.gz" -C "${WORK}/src" || die "下载到的包解不开：${SOURCE}"
    # 根目录就在最外层是通常的情况。往里找时不能把工作区里某个包的 package.json 当成根：先看最外层。
    if [ -f "${WORK}/src/package.json" ]; then
      SOURCE_DIR="${WORK}/src"
    else
      MANIFEST="$(find "${WORK}/src" -mindepth 2 -maxdepth 3 -name package.json -print | head -n 1)"
      [ -n "${MANIFEST}" ] || die "下载到的包里找不到 package.json"
      SOURCE_DIR="$(dirname "${MANIFEST}")"
    fi
    ;;
  *)
    [ -f "${SOURCE}/package.json" ] || die "${SOURCE} 里没有 package.json"
    SOURCE_DIR="${SOURCE}"
    ;;
esac

# 到这里程序副本已经核验过（或来自本地目录），才建版本目录：被拒绝的安装不留空目录。
RELEASE="$(mktemp -d "${HOME_DIR}/app/releases/$(date +%Y%m%d%H%M%S)-XXXXXXXX")"
info "程序副本：放入 ${RELEASE}……"
copy_tree "${SOURCE_DIR}" "${RELEASE}"
[ -f "${RELEASE}/install/install.mjs" ] || die "程序副本里没有 install/install.mjs，安装没法继续。"

# 三、剩下的交给 install.mjs：装依赖、切换当前版本、写启动器、挂搜索路径、启动。
FLAGS=''
[ "${START_FLAG}" = 'no' ] && FLAGS="${FLAGS} --no-start"
[ "${PATH_FLAG}" = 'no' ] && FLAGS="${FLAGS} --no-path"
# shellcheck disable=SC2086  # FLAGS 需要按空格拆成多个参数
"${NODE_BIN}" "${RELEASE}/install/install.mjs" --home "${HOME_DIR}" --release "${RELEASE}" ${FLAGS}
