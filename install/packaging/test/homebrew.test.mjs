import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderFormula } from '../release.mjs';

// 用 Ruby 执行完整 heredoc，再直接运行由它生成的脚本。替身只负责提供 Formula 的目录与元数据接口。
const ruby = `
require "pathname"
class Formula
  def self.desc(*) end
  def self.homepage(*) end
  def self.url(*) end
  def self.version(*) end
  def self.sha256(*) end
  def self.test(*) end
  def bin; Pathname.new("bin"); end
  def libexec
    path = Pathname.pwd/"libexec"
    def path.install(*) end
    path
  end
end
load "ruddan.rb"
Ruddan.new.install
`;

test('FR-INS-01 Homebrew 入口按实际清单升级一次，保留带空格的参数并拒绝使用失败的升级', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'marina-brew-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const home = join(cwd, '用户目录 & 临时');
  const env = { HOME: cwd, MARINA_HOME: home, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' };
  const libexec = join(cwd, 'libexec');
  const manifest = join(libexec, 'RELEASE.json');
  const wrapper = join(cwd, 'bin/ruddan');
  const fixture = version => writeFileSync(manifest, JSON.stringify({ version, format: 1 }));
  const call = () => execFileSync(wrapper, ['doctor', '空 格', '$name'], { cwd, env, encoding: 'utf8' });
  const calls = () => readFileSync(join(home, 'installed'), 'utf8').trim().split('\n');
  mkdirSync(join(cwd, 'bin'));
  mkdirSync(join(libexec, 'install'), { recursive: true });
  fixture('1.0.0');
  writeFileSync(join(cwd, 'ruddan.rb'), renderFormula({
    version: '1.0.0', sha256: 'a'.repeat(64), homepage: 'https://example.invalid', url: 'https://example.invalid/1.tar.gz',
  }));
  writeFileSync(join(libexec, 'install/install.sh'), `#!/bin/sh
set -eu
test "$1" = --home && test "$2" = "$MARINA_HOME"
test "$3" = --source && test "$5" = --no-start && test "$6" = --no-path
if [ -e "$2/refuse" ]; then exit 1; fi
mkdir -p "$2/bin" "$2/app/current"
cp "$4/RELEASE.json" "$2/app/current/RELEASE.json"
cat "$4/RELEASE.json" >> "$2/installed"
echo >> "$2/installed"
cat > "$2/bin/marina" <<'ENTRY'
#!/bin/sh
printf '%s\\n' "$@"
ENTRY
chmod +x "$2/bin/marina"
`);
  execFileSync('ruby', ['-e', ruby], { cwd, env });
  chmodSync(wrapper, 0o700);
  assert.equal(call(), 'doctor\n空 格\n$name\n');
  assert.equal(execFileSync(join(cwd, 'bin/marina'), ['version'], { cwd, env, encoding: 'utf8' }), 'version\n');
  call();
  assert.equal(calls().length, 1, '同一份清单不能每次启动都重装');
  fixture('1.0.1');
  call();
  call();
  assert.deepEqual(calls().map(row => JSON.parse(row).version), ['1.0.0', '1.0.1']);
  writeFileSync(join(home, 'refuse'), '1');
  fixture('1.0.2');
  const failed = spawnSync(wrapper, ['start'], { cwd, env, encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.equal(calls().length, 2);
});
