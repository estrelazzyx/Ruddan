#!/usr/bin/env node
// Ruddan 发行包工具（FR-INS-01、06；FR-OPS-06 的验签部分）。
//
//   node install/packaging/release.mjs keygen   --out <目录>
//   node install/packaging/release.mjs build    --out <目录> [--source <程序根目录>] [--version <版本>] [--base-url <地址>]
//                                                          [--sign-key <私钥文件>] [--homepage <地址>]
//   node install/packaging/release.mjs verify   <发行包> [--sha256 <值>] [--public-key <公钥>]
//   node install/packaging/release.mjs bootstrap --tarball <发行包> --version <版本> --base-url <地址>
//                                                          --signature <签名> --public-key <公钥> --out <文件>
//
// 签名用 Ed25519：签名是确定性的，同样的包用同一把钥匙每次签出来都一样；验签只需要 Node 内置的 crypto。
// 私钥永远不进仓库：keygen 生成的私钥文件权限是 0600，发布负责人自己保管。
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as signBytes, verify as verifyBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRelease, sha256 } from './lib/archive.mjs';

const HELP = `用法：
  release.mjs keygen   --out <目录>
      生成一对 Ed25519 钥匙：ruddan-release.ed25519（私钥，权限 0600）与 ruddan-release.ed25519.pub（公钥）。
  release.mjs build    --out <目录> [--source <程序根目录>] [--version <版本>] [--base-url <地址>] [--sign-key <私钥文件>] [--homepage <地址>]
      打出 ruddan-<版本>.tar.gz 与 SHA256SUMS；给了 --sign-key 与 --base-url 时，再写出签名、
      自带校验值与签名的安装脚本 ruddan-install-<版本>.sh、Homebrew formula。
  release.mjs verify   <发行包> [--sha256 <值>] [--public-key <公钥文件或内容>]
      核对校验值，并核对旁边的 <发行包>.sig。
  release.mjs bootstrap --tarball <发行包> --version <版本> --base-url <地址> --signature <签名> --public-key <公钥> --out <文件>
      生成自带校验值与签名的安装脚本。
`;

function die(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function parseArgs(argv, flagsWithValues) {
  const options = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith('--')) {
      const name = arg.slice(2);
      if (!flagsWithValues.includes(name)) die(`不认识的参数：${arg}\n\n${HELP}`);
      const value = argv[index + 1];
      if (value === undefined) die(`${arg} 后面要跟一个值`);
      options[name] = value;
      index += 1;
    } else {
      options._.push(arg);
    }
  }
  return options;
}

/** 安装脚本里用来验签的那一小段程序。只用双引号，因为外面是单引号。 */
export const VERIFY_SOURCE_JS = [
  'import { readFileSync } from "node:fs";',
  'import { createPublicKey, verify } from "node:crypto";',
  'const [file, signature, key] = process.argv.slice(1);',
  'try {',
  '  const public_key = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });',
  '  process.exit(verify(null, readFileSync(file), public_key, Buffer.from(signature, "base64")) ? 0 : 1);',
  '} catch {',
  '  process.exit(2);',
  '}',
].join('\n');

export function keygen(outDir) {
  const privatePath = join(outDir, 'ruddan-release.ed25519');
  const publicPath = `${privatePath}.pub`;
  if (existsSync(privatePath) || existsSync(publicPath)) die(`${privatePath} 已经存在，不覆盖。换一个目录，或先把旧的移走。`);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  mkdirSync(dirname(privatePath), { recursive: true });
  writeFileSync(privatePath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  chmodSync(privatePath, 0o600);
  writeFileSync(publicPath, `${publicKeyBase64(publicKey)}\n`);
  return { privatePath, publicPath, publicKey: publicKeyBase64(publicKey) };
}

/** 公钥的线上形式：DER（SPKI）再 base64，一行。 */
export function publicKeyBase64(publicKey) {
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

export function loadPrivateKey(file) {
  const pem = readFileSync(file, 'utf8');
  if (pem.includes('-----BEGIN CERTIFICATE-----')) die('这里给的是证书而不是私钥，没法签名。请给私钥文件（pkcs8 PEM）。');
  return createPrivateKey(pem);
}

export function signTarball(tarball, privateKey) {
  return signBytes(null, tarball, privateKey).toString('base64');
}

export function loadPublicKey(value) {
  const text = existsSync(resolve(value)) ? readFileSync(value, 'utf8') : value;
  const base64 = text.trim();
  if (!/^[A-Za-z0-9+/=]+$/.test(base64)) die('公钥的格式不对：应当是 base64 的 DER（SPKI），即 keygen 生成的 .pub 文件的内容。');
  return createPublicKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki' });
}

/** 核对发行包。返回发现的问题列表；空数组表示全部通过。 */
export function verifyTarball(file, { sha256: expected, publicKey } = {}) {
  const tarball = readFileSync(file);
  const problems = [];
  if (expected !== undefined && sha256(tarball) !== expected.toLowerCase()) problems.push('校验值不符');
  if (publicKey !== undefined) {
    const signatureFile = `${file}.sig`;
    if (!existsSync(signatureFile)) problems.push(`找不到签名文件 ${signatureFile}`);
    else if (!verifyBytes(null, tarball, publicKey, Buffer.from(readFileSync(signatureFile, 'utf8').trim(), 'base64'))) problems.push('签名核验未通过（文件、签名与公钥对不上）');
  }
  return problems;
}

function shellQuote(value) {
  const text = String(value);
  if (/['\n\r]/.test(text)) die(`这个值里不能有单引号或换行：${text}`);
  return `'${text}'`;
}

/** 给 Ruby 字符串用。 */
function rubyString(value) {
  if (/["\\#\n]/.test(value)) die(`这个值里有 Ruby 字符串放不了的字符：${value}`);
  return `"${value}"`;
}

/**
 * 生成自带校验值与签名的安装脚本：把发布地址、SHA256、签名、公钥固定在脚本开头，
 * 后面接 install.sh 的正文。用户只需要执行这一个文件。
 */
export function renderBootstrap({ installSh, version, url, sha256: digest, signature, publicKey }) {
  if (!/^#!\/bin\/sh\n/.test(installSh)) die('install.sh 的第一行必须是 #!/bin/sh');
  return `#!/bin/sh
# Ruddan 安装脚本（版本 ${version}）——由 install/packaging/release.mjs 生成，请不要手改。
#
# 程序副本的地址、SHA256 校验值与 Ed25519 签名已经固定在这个文件里，安装时会逐项核对，
# 任何一项对不上都会中止、不安装。用法与选项和 install.sh 相同，见下面的说明。
# 首次使用前请核对：这个文件是从项目的官方发布地址取得的；下面的公钥与项目公布的发布公钥一致。

MARINA_SOURCE=${shellQuote(url)}
MARINA_SHA256=${shellQuote(digest)}
MARINA_SIGNATURE=${shellQuote(signature)}
MARINA_PUBLIC_KEY=${shellQuote(publicKey)}
export MARINA_SOURCE MARINA_SHA256 MARINA_SIGNATURE MARINA_PUBLIC_KEY

${installSh.slice(installSh.indexOf('\n') + 1)}`;
}

/** Homebrew formula。程序副本放进 libexec；第一次执行 ruddan 时才把它装进 ~/.marina（与 rustup 的做法一样）。 */
export function renderFormula({ version, url, sha256: digest, homepage }) {
  return `class Ruddan < Formula
  desc "编码智能体控制台：在一个界面里监督多个编码智能体的线程、审批与变更包"
  homepage ${rubyString(homepage)}
  url ${rubyString(url)}
  version ${rubyString(version)}
  sha256 ${rubyString(digest)}

  # 安装脚本与启动器都是 sh 写的，依赖的 Node 由安装脚本自己装成私有运行时。
  def install
    libexec.install Dir["*"]
    (bin/"ruddan").write <<~SH
      #!/bin/sh
      # Homebrew 的入口：程序副本在 #{libexec}，真正运行的一份在 $MARINA_HOME（默认 ~/.marina）。
      # 第一次执行、或者 Homebrew 升级了 formula 之后，先（重新）安装到 $MARINA_HOME，再转给那里的启动器。
      MARINA_HOME="\${MARINA_HOME:-$HOME/.marina}"
      # 完整清单也能区分同版本的重新打包。避免在 Ruby 字符串中嵌入 sed 的转义与反向引用。
      if [ ! -x "$MARINA_HOME/bin/marina" ] || ! cmp -s "#{libexec}/RELEASE.json" "$MARINA_HOME/app/current/RELEASE.json"; then
        sh "#{libexec}/install/install.sh" --home "$MARINA_HOME" --source "#{libexec}" --no-start --no-path || exit 1
      fi
      exec "$MARINA_HOME/bin/marina" "$@"
    SH
    (bin/"marina").make_symlink("ruddan")
  end

  test do
    assert_match "Ruddan", shell_output("#{bin}/ruddan help")
  end
end
`;
}

function readVersion(source) {
  try {
    return JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(HELP);
    return;
  }
  const here = dirname(fileURLToPath(import.meta.url));

  if (command === 'keygen') {
    const options = parseArgs(rest, ['out']);
    if (!options.out) die(HELP);
    const result = keygen(resolve(options.out));
    console.log(`私钥：${result.privatePath}（权限 0600，不要提交进仓库，也不要放进发行包）`);
    console.log(`公钥：${result.publicPath}`);
    console.log(`公钥（base64）：${result.publicKey}`);
    return;
  }

  if (command === 'build') {
    const options = parseArgs(rest, ['out', 'source', 'version', 'base-url', 'sign-key', 'homepage']);
    if (!options.out) die(HELP);
    const source = resolve(options.source ?? join(here, '..', '..'));
    const out = resolve(options.out);
    const version = options.version ?? readVersion(source);
    const builtAt = new Date().toISOString();
    const { tarball, files, excluded } = buildRelease(source, { name: 'ruddan', version, builtAt });
    mkdirSync(out, { recursive: true });
    const name = `ruddan-${version}.tar.gz`;
    const tarballPath = join(out, name);
    writeFileSync(tarballPath, tarball);
    const digest = sha256(tarball);
    writeFileSync(join(out, 'SHA256SUMS'), `${digest}  ${name}\n`);
    console.log(`发行包：${tarballPath}（${tarball.length} 字节，${files.length} 个文件，${excluded.length} 个文件按规则没有打进来）`);
    console.log(`SHA256：${digest}`);

    const baseUrl = options['base-url'];
    const signKey = options['sign-key'];
    if (!baseUrl && !signKey) return;
    if (!baseUrl || !signKey) die('要生成安装脚本与 Homebrew formula，--base-url 与 --sign-key 两个都要给。');
    const privateKey = loadPrivateKey(resolve(signKey));
    const signature = signTarball(tarball, privateKey);
    const publicKey = publicKeyBase64(createPublicKey(privateKey));
    writeFileSync(`${tarballPath}.sig`, `${signature}\n`);
    const url = `${baseUrl.replace(/\/$/, '')}/${name}`;
    const installSh = readFileSync(join(source, 'install', 'install.sh'), 'utf8');
    const bootstrapPath = join(out, `ruddan-install-${version}.sh`);
    writeFileSync(bootstrapPath, renderBootstrap({ installSh, version, url, sha256: digest, signature, publicKey }), { mode: 0o755 });
    mkdirSync(join(out, 'homebrew'), { recursive: true });
    writeFileSync(join(out, 'homebrew', 'ruddan.rb'), renderFormula({ version, url, sha256: digest, homepage: options.homepage ?? 'https://example.invalid/ruddan' }));
    writeFileSync(join(out, 'RELEASE-PUBLIC-KEY.txt'), `${publicKey}\n`);
    console.log(`安装脚本：${bootstrapPath}`);
    console.log(`签名：${tarballPath}.sig`);
    console.log(`Homebrew formula：${join(out, 'homebrew', 'ruddan.rb')}`);
    console.log(`发布公钥（base64）：${publicKey}`);
    return;
  }

  if (command === 'verify') {
    const options = parseArgs(rest, ['sha256', 'public-key']);
    const file = options._[0];
    if (!file) die(HELP);
    const problems = verifyTarball(resolve(file), {
      sha256: options.sha256,
      publicKey: options['public-key'] ? loadPublicKey(options['public-key']) : undefined,
    });
    if (problems.length > 0) die(`核验未通过：\n- ${problems.join('\n- ')}`);
    console.log(`核验通过：${file}`);
    return;
  }

  if (command === 'bootstrap') {
    const options = parseArgs(rest, ['tarball', 'version', 'base-url', 'signature', 'public-key', 'out', 'source']);
    for (const name of ['tarball', 'version', 'base-url', 'signature', 'public-key', 'out']) {
      if (!options[name]) die(`${name} 是必填的。\n\n${HELP}`);
    }
    const source = resolve(options.source ?? join(here, '..', '..'));
    const name = basename(options.tarball);
    const installSh = readFileSync(join(source, 'install', 'install.sh'), 'utf8');
    const url = `${options['base-url'].replace(/\/$/, '')}/${name}`;
    writeFileSync(
      resolve(options.out),
      renderBootstrap({ installSh, version: options.version, url, sha256: sha256(readFileSync(resolve(options.tarball))), signature: options.signature, publicKey: options['public-key'] }),
      { mode: 0o755 },
    );
    console.log(`安装脚本：${resolve(options.out)}`);
    return;
  }

  die(`不认识的命令：${command}\n\n${HELP}`);
}

if (import.meta.main) {
  await main();
}
