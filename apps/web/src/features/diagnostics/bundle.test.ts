/**
 * 诊断包：去掉路径里的目录部分（FR-OPS-04 的“脱敏”）。运行：node --test apps/web/src/features/diagnostics/
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDiagnosticsBundle, redactPathString, redactPaths } from './bundle.ts';
import type { DiagnosticsReport, DiscoveryReport, EnvStatus, UsageSummary } from '../../lib/transport.ts';

describe('一段文字里的路径', () => {
  it('整段就是路径的，只留最后一段', () => {
    assert.equal(redactPathString('/Users/dev/code/acme-web/.marina/worktrees/thr-login'), '…/thr-login');
    assert.equal(redactPathString('/opt/homebrew/bin/claude'), '…/claude');
    assert.equal(redactPathString('/Users/dev/Library/Application Support/marina'), '…/marina');
    assert.equal(redactPathString('~/bin/codex'), '…/codex');
  });

  it('PATH 这种以冒号隔开的一串，每一段各留最后一段', () => {
    assert.equal(redactPathString('/Users/dev/toolchain/bin:/usr/local/bin:/usr/bin'), '…/bin:…/bin:…/bin');
  });

  it('Windows 路径', () => {
    assert.equal(redactPathString('C:\\Users\\dev\\code\\acme-web'), '…\\acme-web');
  });

  it('夹在句子里的路径也去掉目录', () => {
    assert.equal(redactPathString('workspace: 创建工作树失败：/Users/dev/code/acme-web/.marina/worktrees/x'), 'workspace: 创建工作树失败：…/x');
  });

  it('不是路径的不动：时刻、网址、协议名加说明、相对路径、单个斜杠', () => {
    for (const text of ['22:00', 'http://example.invalid/acme/acme-web/pull/412', 'provider: 会话异常退出（退出码 1）', './bin/x', '/', '端口 47100', '0.0.1']) {
      assert.equal(redactPathString(text), text, text);
    }
  });
});

describe('一份数据里的路径', () => {
  it('嵌套的对象与数组都处理，数字、空值、布尔原样', () => {
    const input = { a: ['/Users/dev/x/y', 3, null, true], b: { c: 'ok: /Users/dev/p/q', d: false } };
    assert.deepEqual(redactPaths(input), { a: ['…/y', 3, null, true], b: { c: 'ok: …/q', d: false } });
  });

  it('不改动传进来的对象', () => {
    const input = { path: '/Users/dev/x/y' };
    const copy = JSON.parse(JSON.stringify(input)) as typeof input;
    redactPaths(input);
    assert.deepEqual(input, copy);
  });
});

describe('诊断包', () => {
  const env: EnvStatus = {
    environmentId: 'env-1',
    name: '书房的 Mac',
    version: '0.0.1',
    protocol: 1,
    pid: 42,
    startedAt: 1,
    now: 2,
    dataDir: '/Users/dev/Library/Application Support/marina',
    host: '127.0.0.1',
    port: 47100,
    networkAccess: false,
    workingDirectory: '/Users/dev/code',
  };

  it('默认去掉路径，并写明这一份是去掉过的', () => {
    const bundle = buildDiagnosticsBundle({ generatedAt: 7, environment: env, adapters: [{ id: 'pty' }], discovery: null, diagnostics: null, usage: null });
    assert.equal(bundle.paths, 'redacted');
    assert.equal(bundle.environment.dataDir, '…/marina');
    assert.equal(bundle.environment.workingDirectory, '…/code');
    assert.equal(bundle.generatedAt, 7);
    assert.equal(bundle.environment.pid, 42);
    assert.equal(JSON.stringify(bundle).includes('/Users/dev'), false);
  });

  it('选择包含路径时原样保留', () => {
    const bundle = buildDiagnosticsBundle({ generatedAt: 7, includePaths: true, environment: env, adapters: [], discovery: null, diagnostics: null, usage: null });
    assert.equal(bundle.paths, 'full');
    assert.equal(bundle.environment.dataDir, env.dataDir);
  });

  it('FR-OPS-04 只放行已知字段，目录选项不授权导出设备名、身份、网络地址、会话与扩展数据', () => {
    const original = {
      ...env, environmentId: 'private-id', name: 'private-laptop', host: '10.23.45.67', networkAccess: true,
      remote: { port: 8080, urls: ['https://private-laptop.local:8080', 'https://private-user:private-pass@internal.invalid/rpc?ticket=private-ticket'], key: 'private-key' },
      env: { FLAG: 'private-env' }, session: { id: 'private-session' }, extra: 'private-extra',
    };
    const adapters = [{ id: 'pty', command: 'private-command', environment: { CUSTOM: 'private-value' } }];
    const before = structuredClone({ original, adapters });
    for (const includePaths of [false, true]) {
      const bundle = buildDiagnosticsBundle({ environment: original, adapters, includePaths, usage: null, discovery: null, diagnostics: null });
      assert.doesNotMatch(JSON.stringify(bundle), /private-|10\.23\.45\.67|internal\.invalid/);
      assert.equal(bundle.environment.networkAccess, true);
      assert.equal(bundle.environment.protocol, 1);
      assert.equal(bundle.environment.version, '0.0.1');
      assert.deepEqual(bundle.environment.remote, { port: 8080, urls: [] });
      assert.deepEqual(bundle.adapters, [{ id: 'pty' }]);
    }
    assert.deepEqual({ original, adapters }, before);
  });

  it('FR-OPS-04 保留自检状态和版本号，程序原始输出与端点参数在任一路径模式都不进入报告', () => {
    const findings = [
      { status: 'found' as const, binary: 'codex', path: '/Users/demo/Library/Application Support/bin/codex',
        version: 'codex-cli 0.77.0 PRIVATE_SETTING=private-version', loginState: 'unknown' as const, env: { TEST: 'private-extra' } },
      { status: 'found' as const, binary: 'claude', path: '/bin/claude', version: '2.1.4 (Claude Code)', loginState: 'unknown' as const },
      { status: 'found' as const, binary: 'other', path: '/bin/other?ticket=private-ticket', version: 'private-stdout', loginState: 'unknown' as const },
      { status: 'notOnServicePath' as const, binary: 'opencode', path: 'C:\\Users\\demo\\tools\\opencode.exe' },
      { status: 'notInstalled' as const, binary: 'kimi', raw: 'private-raw' },
    ];
    const discovery: DiscoveryReport = { checkedAt: 8, servicePath: '/Users/demo/bin:/usr/bin', shellPath: 'C:\\Users\\demo\\apps;D:\\bin', findings };
    const diagnostics: DiagnosticsReport = { generatedAt: 9, providers: findings, stages: [], recentErrors: [] };
    for (const includePaths of [false, true]) {
      const bundle = buildDiagnosticsBundle({ environment: env, adapters: [], includePaths, usage: null, discovery, diagnostics });
      assert.doesNotMatch(JSON.stringify(bundle), /private-|PRIVATE_SETTING|ticket=/);
      assert.deepEqual(bundle.discovery?.findings, bundle.diagnostics?.providers);
      assert.deepEqual(bundle.discovery?.findings[0], {
        status: 'found', binary: 'codex', loginState: 'unknown', version: '0.77.0',
        path: includePaths ? findings[0]!.path : '…/codex',
      });
      assert.deepEqual(bundle.discovery?.findings[1], {
        status: 'found', binary: 'claude', loginState: 'unknown', version: '2.1.4', path: includePaths ? '/bin/claude' : '…/claude',
      });
      assert.deepEqual(bundle.discovery?.findings[3], {
        status: 'notOnServicePath', binary: 'opencode', path: includePaths ? findings[3]!.path : '…\\opencode.exe',
      });
      assert.deepEqual(bundle.discovery?.findings[4], { status: 'notInstalled', binary: 'kimi' });
      assert.equal(bundle.discovery?.servicePath, includePaths ? discovery.servicePath : '…/bin:…/bin');
      assert.equal(bundle.discovery?.shellPath, includePaths ? discovery.shellPath : '…\\apps;…\\bin');
      if (!includePaths) assert.doesNotMatch(JSON.stringify(bundle), /demo|Application Support/);
    }
  });

  it('FR-INS-08 保留自定义路径的成功与失效状态，两处自检记录默认均隐藏目录，完整模式仍过滤敏感值', () => {
    const findings: DiscoveryReport['findings'] = [
      { status: 'found', binary: 'codex', path: '/Users/private-user/tools/codex', version: '0.77.0', loginState: 'unknown', customPath: true },
      { status: 'overrideInvalid', binary: 'claude', path: '/Users/private-user/tools/claude' },
      { status: 'overrideInvalid', binary: 'opencode', path: '/bin/tool?ticket=private-key' },
      { status: 'overrideInvalid', binary: 'kimi', path: '…/kimi' },
    ];
    for (const includePaths of [false, true]) {
      const bundle = buildDiagnosticsBundle({
        environment: env, adapters: [], includePaths, usage: null,
        discovery: { checkedAt: 1, servicePath: '/bin', shellPath: null, findings },
        diagnostics: { generatedAt: 2, providers: findings, stages: [], recentErrors: [] },
      });
      const rows = bundle.discovery!.findings;
      assert.deepEqual(rows, bundle.diagnostics!.providers);
      assert.deepEqual(rows[0], { ...findings[0], path: includePaths ? '/Users/private-user/tools/codex' : '…/codex' });
      assert.deepEqual(rows[1], { status: 'overrideInvalid', binary: 'claude', path: includePaths ? '/Users/private-user/tools/claude' : '…/claude' });
      assert.equal(rows[2]!.status, 'overrideInvalid');
      assert.deepEqual(rows[3], findings[3]);
      assert.doesNotMatch(JSON.stringify(bundle), /private-key|ticket=/);
      if (!includePaths) assert.doesNotMatch(JSON.stringify(bundle), /private-user/);
    }
  });

  it('FR-OPS-04 保留服务器已缩短的程序路径、时间提示及修复建议，无法从报告还原原始目录', () => {
    const diagnostics: DiagnosticsReport = {
      generatedAt: 23, providers: [{ binary: 'codex', status: 'found', version: '0.77.0', path: '…/codex', loginState: 'unknown' }],
      stages: [{ id: 'clock', label: 'Clock difference', status: 'failed',
        detail: 'Estimated difference of 370 s including latency. The pairing limit is 5 minutes.',
        fix: 'Enable automatic time on both devices, then pair again.' }],
      recentErrors: [{ at: 20, message: 'An agent network request failed.' }],
    };
    for (const includePaths of [false, true]) {
      const bundle = buildDiagnosticsBundle({ environment: env, adapters: [], includePaths, usage: null, discovery: null, diagnostics });
      assert.deepEqual(bundle.diagnostics, diagnostics);
    }
  });

  it('FR-SEC-03 阶段、建议和旧主机错误不透传命令、地址、配对参数或凭据', () => {
    const sensitive = [
      '登录 https://private-user:private-pass@private-host.invalid/rpc?x=private-query#private-fragment',
      'wss://private-gateway.internal/session#private-key', 'ssh private-user@private-host',
      '连接到 private-gateway.local', '192.0.2.34:8787 可达', 'IPv6 [2001:db8::a]:9000',
      '登录 private-user:private-password', '用户名 private-login', 'user: private-account',
      'Authorization: Bearer private-access', 'cookie: session=private-cookie', 'token: private-token',
      'export CUSTOM_FLAG=private-data', 'CUSTOM_FLAG: private-variable', 'OPEN_TEST="private value with spaces"',
      '执行失败：/Users/private-user/Library/Application Support/secret', 'C:\\Users\\private-name\\agent.exe',
      '-----BEGIN PRIVATE KEY-----\nprivate-body\n-----END PRIVATE KEY-----', '配对码 562341',
      '运行失败 ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ12345', 'sk-short-private', '环境变量\r\nprivate-line',
    ];
    const ok = { id: 'host', label: '主机与电源', status: 'ok' as const, detail: '主机在线，接通电源', fix: null };
    const safeError = { at: 99, message: 'provider: 会话异常退出（退出码 1）' };
    const diagnostics = {
      generatedAt: 3, providers: [],
      stages: [ok, { id: 'dns', label: sensitive[0]!, status: 'failed' as const, detail: sensitive[1]!, fix: sensitive[2]!, raw: 'private-detail' }],
      recentErrors: [safeError, ...sensitive.map((message, at) => ({ at, message, stack: 'private-stack' }))],
      logs: ['private-logs'],
    };
    for (const includePaths of [false, true]) {
      const bundle = buildDiagnosticsBundle({ environment: env, adapters: [], includePaths, usage: null, discovery: null, diagnostics });
      assert.doesNotMatch(JSON.stringify(bundle), /private|562341|192\.0\.2\.34|2001:db8|ghp_|CUSTOM_FLAG|OPEN_TEST/i);
      assert.deepEqual(bundle.diagnostics?.stages[0], ok);
      assert.equal(bundle.diagnostics?.stages[1]?.status, 'failed');
      assert.deepEqual(bundle.diagnostics?.recentErrors[0], safeError);
      assert.equal(bundle.diagnostics?.recentErrors.length, sensitive.length + 1);
    }
  });

  it('FR-OPS-04 恶意路径参数、共享地址和伪装成路径的命令始终隐藏，主目录末段默认不显示用户名', () => {
    for (const path of [
      'https://private-server.invalid/share', '//private-server/share', '\\\\private-server\\share',
      '/bin/demo --key private-value', '/bin/demo?x=private-query', '/bin/demo#private-fragment',
      '/Users/private@example.invalid/tool', '/bin/tool\nPRIVATE=private-env', '/opt/private-x/FLAG=private-token',
      '/bin/sk-test-private', '/bin/ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ12345',
    ]) {
      for (const includePaths of [false, true]) {
        const bundle = buildDiagnosticsBundle({
          environment: { ...env, dataDir: path, workingDirectory: path }, adapters: [{ id: path }], includePaths, usage: null,
          discovery: { checkedAt: 1, servicePath: path, shellPath: path, findings: [{ status: 'notOnServicePath', binary: path, path }] },
          diagnostics: null,
        });
        assert.doesNotMatch(JSON.stringify(bundle), /private|ghp_/i, path);
      }
    }
    for (const home of ['/Users/private-login', '/home/private-login/', 'C:\\Users\\private-login', 'C:/Users/private-login']) {
      const bundle = buildDiagnosticsBundle({ environment: { ...env, dataDir: home }, adapters: [], usage: null, discovery: null, diagnostics: null });
      assert.doesNotMatch(JSON.stringify(bundle), /private-login/);
    }
  });

  it('FR-USE-02 完整环境路径选项也不导出智能体历史、授权与单价', () => {
    const privateSummary = {
      source: 'history', byProvider: [{ label: 'private-provider', model: 'private-model', inputTokens: 11, outputTokens: 9,
        estCostUsd: 917.64, priceSource: 'custom' }],
      limits: [{ label: 'private-account', resetAt: 123, usedPct: 11 }],
      scans: [{ provider: 'codex', files: 8, skipped: 1, missing: false, truncated: false }],
    } satisfies UsageSummary;
    for (const includePaths of [false, true]) {
      const input = { environment: env, adapters: [], discovery: null, diagnostics: null, includePaths,
        settings: { history: { codex: true }, prices: [{ provider: 'private-provider', input: 917.64 }] },
        directory: 'private-directory' };
      const history = buildDiagnosticsBundle({ ...input, usage: privateSummary });
      assert.equal(history.usage, null);
      assert.doesNotMatch(JSON.stringify(history), /private-|917\.64|codex|scans/);
      const rows = { byProvider: privateSummary.byProvider, limits: privateSummary.limits };
      assert.equal(buildDiagnosticsBundle({ ...input, usage: rows }).usage, null);
      const local = buildDiagnosticsBundle({ ...input, usage: { ...rows, source: 'marina' } });
      assert.deepEqual(local.usage, { source: 'marina', inputTokens: 11, outputTokens: 9 });
      assert.doesNotMatch(JSON.stringify(local), /private-|917\.64|codex|scans/);
    }
  });
});
