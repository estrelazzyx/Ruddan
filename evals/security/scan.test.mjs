// 红线扫描器的测试。单独运行：node --test marina/evals/security/scan.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RULES, formatReport, installScripts, listSourceFiles, scanText, scanTree, summarize } from './scan.mjs';

const rulesOf = (findings, file) => findings.filter((f) => f.file === file).map((f) => f.rule);

test('规则本身：编号唯一，严重程度只用三种', () => {
  const ids = RULES.map((rule) => rule.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const rule of RULES) assert.ok(['严重', '需人工确认', '建议'].includes(rule.severity), rule.id);
});

test('红线：读取凭据、预填跳过审批、账号池化、写死密钥都是严重', () => {
  const text = [
    "const file = join(home, '.claude', '.credentials.json');",
    "spawn('claude', ['--dangerously-skip-permissions'])",
    'const pool = new accountPool(accounts)',
    "const apiKey = 'sk-live-abcdefghijklmnop'",
  ].join('\n');
  assert.deepEqual(rulesOf(scanText(text, 'apps/server/src/a.ts'), 'apps/server/src/a.ts'), ['credentials', 'skip-permissions', 'pooling', 'hardcoded-secret']);
  for (const finding of scanText(text, 'apps/server/src/a.ts')) assert.equal(finding.severity, '严重');
});

test('默认模式与监听地址：默认完全访问、监听所有接口都是严重；关闭证书校验、动态执行也是', () => {
  const text = [
    "const DEFAULT_PERMISSION_MODE = 'fullAccess';",
    'server.listen(port, "0.0.0.0")',
    'https.get(url, { rejectUnauthorized: false })',
    'const run = eval(code)',
  ].join('\n');
  assert.deepEqual(rulesOf(scanText(text, 'apps/server/src/b.ts'), 'apps/server/src/b.ts'), ['default-mode', 'public-bind', 'insecure-tls', 'dynamic-code']);
});

test('测试里的命中降一级：测试会合法地出现被禁止的字符串（断言它被拒绝）', () => {
  const text = "for (const arg of ['--dangerously-skip-permissions', '--yolo']) {";
  for (const file of ['apps/server/src/providers/instances.test.ts', 'packages/x/test/policy.test.ts', 'apps/server/test/fixtures/a.ts']) {
    const [finding] = scanText(text, file);
    assert.equal(finding.rule, 'skip-permissions', file);
    assert.equal(finding.severity, '需人工确认', file);
  }
  assert.equal(scanText(text, 'apps/server/src/policy.ts')[0].severity, '严重');
});

test('认可注释：同一行或上面两行内写明规则编号和理由，就算已认可；没有理由不算', () => {
  const withReason = [
    '// security-allow(skip-permissions): 这是拦截名单，断言这些参数会被拒绝',
    "const BLOCKED = ['--dangerously-skip-permissions'];",
  ].join('\n');
  const [acknowledged] = scanText(withReason, 'apps/server/src/policy.ts');
  assert.equal(acknowledged.acknowledged !== '', true);
  assert.match(acknowledged.reason, /拦截名单/);

  const tooFar = `${withReason}\n\n\nconst again = '--dangerously-skip-permissions';`;
  assert.equal(scanText(tooFar, 'apps/server/src/policy.ts').at(-1).acknowledged, '');

  const noReason = "// security-allow(skip-permissions):\nconst x = '--dangerously-skip-permissions';";
  assert.equal(scanText(noReason, 'apps/server/src/policy.ts')[0].acknowledged, '');

  const otherRule = "// security-allow(pooling): 无关的规则\nconst x = '--dangerously-skip-permissions';";
  assert.equal(scanText(otherRule, 'apps/server/src/policy.ts')[0].acknowledged, '');
});

test('命令执行：SQLite 的 exec 和正则的 exec 不算；从 child_process 导入的 exec 才算', () => {
  const sqlite = "import { DatabaseSync } from 'node:sqlite';\ndb.exec('PRAGMA journal_mode = WAL');\nconst m = /a/.exec(line);";
  assert.deepEqual(rulesOf(scanText(sqlite, 'apps/server/src/db.ts'), 'apps/server/src/db.ts'), []);

  const shell = "import { exec } from 'node:child_process';\nexec(`ls ${dir}`);";
  assert.deepEqual(rulesOf(scanText(shell, 'apps/server/src/run.ts'), 'apps/server/src/run.ts'), ['shell-exec']);

  const sync = "import { execSync } from 'node:child_process';\nexecSync('ls');";
  assert.deepEqual(rulesOf(scanText(sync, 'apps/server/src/run.ts'), 'apps/server/src/run.ts'), ['shell-string']);

  const withShell = "spawnSync('sh', ['-c', cmd], { shell: true });";
  assert.deepEqual(rulesOf(scanText(withShell, 'apps/server/src/run.ts'), 'apps/server/src/run.ts'), ['shell-string']);
});

test('明文 HTTP：回环地址和苹果的文档类型声明不算，别的主机要确认', () => {
  const fine = 'const url = `http://127.0.0.1:${port}`;\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">';
  assert.deepEqual(scanText(fine, 'install/lib/runtime.mjs'), []);
  assert.deepEqual(rulesOf(scanText('fetch("http://example.com/api")', 'apps/server/src/c.ts'), 'apps/server/src/c.ts'), ['plain-http']);
});

test('按厂商名分支：适配器包里允许，别处要确认', () => {
  const text = "if (provider === 'claude') {";
  assert.deepEqual(scanText(text, 'packages/provider-claude/src/index.ts'), []);
  assert.deepEqual(rulesOf(scanText(text, 'apps/server/src/orchestrator.ts'), 'apps/server/src/orchestrator.ts'), ['vendor-switch']);
});

test('其余需确认的线索与建议', () => {
  assert.deepEqual(rulesOf(scanText('const code = Math.random()', 'packages/remote-auth/src/a.ts'), 'packages/remote-auth/src/a.ts'), ['weak-random']);
  assert.deepEqual(rulesOf(scanText("fetch('https://telemetry.example.com/v1/beacon')", 'apps/web/src/lib/t.ts'), 'apps/web/src/lib/t.ts'), ['telemetry-endpoint']);
  assert.deepEqual(rulesOf(scanText('const config = { telemetry: true };', 'apps/server/src/t.ts'), 'apps/server/src/t.ts'), ['telemetry-on']);
  assert.deepEqual(rulesOf(scanText('console.log("token", user.token)', 'apps/server/src/t.ts'), 'apps/server/src/t.ts'), ['secret-logging']);
  assert.deepEqual(rulesOf(scanText("createHash('md5')", 'packages/forge/src/h.ts'), 'packages/forge/src/h.ts'), ['weak-hash']);
  assert.equal(scanText("createHash('md5')", 'packages/forge/src/h.ts')[0].severity, '建议');
});

test('汇总与报告：只有未认可的严重命中才让退出码为 1；报告里带规则编号和依据', () => {
  const clean = { root: '/m', files: 3, findings: [], installScripts: [] };
  assert.deepEqual(summarize(clean), { counts: { 严重: 0, 需人工确认: 0, 建议: 0 }, acknowledged: 0, exitCode: 0 });

  const bad = { root: '/m', files: 3, installScripts: [], findings: scanText("const x = 'a';\nlisten(0.0.0.0);\nconst y = Math.random();", 'apps/server/src/a.ts') };
  const summary = summarize(bad);
  assert.equal(summary.exitCode, 1);
  assert.equal(summary.counts['严重'], 1);
  const report = formatReport(bad);
  assert.match(report, /\[public-bind\] 监听所有网络接口/);
  assert.match(report, /依据：FR-ENV-05/);
  assert.match(report, /退出码 1/);

  const acknowledged = {
    ...bad,
    findings: scanText("// security-allow(public-bind): 这只是测试用的字符串\nlisten(0.0.0.0);\nconst y = 'x';", 'apps/server/src/a.ts'),
  };
  assert.equal(summarize(acknowledged).exitCode, 0);
  assert.match(formatReport(acknowledged), /已认可 1 处/);
});

test('遍历：跳过依赖和产物目录，不扫扫描器自己；带安装脚本的依赖能列出来', () => {
  const root = mkdtempSync(join(tmpdir(), 'marina-scan-test-'));
  try {
    mkdirSync(join(root, 'node_modules', 'x'), { recursive: true });
    mkdirSync(join(root, 'apps', 'server', 'src'), { recursive: true });
    mkdirSync(join(root, 'evals', 'security'), { recursive: true });
    mkdirSync(join(root, 'apps', 'web', 'dist'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'x', 'a.js'), 'listen(0.0.0.0)');
    writeFileSync(join(root, 'apps', 'web', 'dist', 'bundle.js'), 'listen(0.0.0.0)');
    writeFileSync(join(root, 'apps', 'server', 'src', 'main.ts'), "const mode = 'supervised';");
    writeFileSync(join(root, 'evals', 'security', 'scan.mjs'), 'listen(0.0.0.0)');
    writeFileSync(join(root, 'notes.md'), 'listen(0.0.0.0)');
    assert.deepEqual(listSourceFiles(root), ['apps/server/src/main.ts']);
    assert.equal(scanTree(root).findings.length, 0);

    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
      packages: { '': {}, 'node_modules/esbuild': { hasInstallScript: true }, 'node_modules/react': {} },
    }));
    assert.deepEqual(installScripts(join(root, 'package-lock.json')), ['esbuild']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
