/**
 * 验证证据的测试（FR-REV-05、06、08、13；FR-WS-08 的逐字批准）。
 * 真的起进程跑，用的是 Node 自己（process.execPath），不依赖别的工具。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BoundEvidence } from './evidence.ts';
import {
  EVIDENCE_STATUSES,
  canMerge,
  describeUntracked,
  evidenceComplete,
  evidenceLabel,
  formatCommand,
  mergeAdvice,
  minimalEnv,
  missingEvidence,
  refreshEvidence,
  runVerification,
  stateFingerprint,
  stripAnsi,
  threadStatusAfter,
} from './evidence.ts';

const NODE = process.execPath;

test('DP-8 只有完整通过的声明项才能标为就绪，未声明项目沿用原有状态', () => {
  const missing = missingEvidence({ checkpointId: null, fingerprint: 'sample' });
  const check = { name: 'verify', command: 'npm test', status: 'passed' as const, durationMs: 20, summary: 'ok' };
  const passed = { ...missing, status: 'passed' as const, checks: [check] };
  assert.equal(threadStatusAfter(passed), 'ready');
  assert.equal(threadStatusAfter(missing), 'ready');
  for (const status of ['failed', 'skipped', 'expired', 'missing'] as const) {
    assert.equal(threadStatusAfter({ ...passed, status }), 'readyUnverified', status);
  }
  assert.equal(threadStatusAfter({ ...passed, checks: [] }), 'readyUnverified');
  assert.equal(threadStatusAfter({ ...passed, checks: [check, { ...check, status: 'skipped' }] }), 'readyUnverified');
});

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'marina-evidence-'));
}

async function verify(cwd: string, script: string, options: { approved?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv; skipped?: boolean } = {}): Promise<BoundEvidence> {
  return runVerification({
    cwd,
    verify: [NODE, '--input-type=module', '-e', script],
    isApproved: () => options.approved ?? true,
    binding: { checkpointId: 'cp1', fingerprint: 'fp-a' },
    skipped: options.skipped,
    timeoutMs: options.timeoutMs,
    env: options.env,
  });
}

test('FR-REV-05：声明并通过的验证命令跑完后，证据里有通过、耗时、绑定到的检查点', async () => {
  const dir = workdir();
  try {
    writeFileSync(join(dir, 'test.mjs'), 'console.log("1 passing"); console.error("warn: slow");\n');
    const evidence = await runVerification({
      cwd: dir,
      verify: [NODE, 'test.mjs'],
      isApproved: () => true,
      binding: { checkpointId: 'cp-7', fingerprint: 'fp-a' },
      now: 1_000,
    });
    assert.equal(evidence.status, 'passed');
    assert.equal(evidence.checks.length, 1);
    const check = evidence.checks[0]!;
    assert.equal(check.name, 'verify');
    assert.equal(check.status, 'passed');
    assert.equal(check.command, `${NODE} test.mjs`);
    assert.ok(check.durationMs >= 0);
    assert.match(check.summary, /^通过（退出码 0，耗时 [\d.]+ 秒）\n1 passing\nwarn: slow$/);
    assert.equal(evidence.boundCheckpointId, 'cp-7');
    assert.equal(evidence.generatedAt, 1_000);
    assert.equal(evidence.expiredAt, null);
    assert.equal(evidence.binding.fingerprint, 'fp-a');
    // 验收：变更包显示“验证通过”及耗时。
    assert.match(evidenceLabel(evidence), /^验证通过 · [\d.]+ 秒$/);
    assert.equal(threadStatusAfter(evidence), 'ready');
    assert.equal(mergeAdvice(evidence).recommended, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-05、06：验证失败时，证据带失败摘要，线程是“就绪但验证失败”，默认不建议合并', async () => {
  const dir = workdir();
  try {
    const evidence = await verify(dir, 'console.log("before"); console.error("AssertionError: expected 1 to be 2"); console.log("at test.mjs:12:5"); process.exit(3);');
    assert.equal(evidence.status, 'failed');
    assert.equal(evidence.checks[0]!.status, 'failed');
    // stdout 与 stderr 是独立管道。保留各自的先后顺序，跨管道到达顺序由系统调度决定。
    const [heading, ...lines] = evidence.checks[0]!.summary.split('\n');
    assert.match(heading!, /^失败（退出码 3，耗时 [\d.]+ 秒）$/);
    assert.deepEqual(lines.filter(line => !line.startsWith('AssertionError:')), ['before', 'at test.mjs:12:5']);
    assert.deepEqual(lines.filter(line => line.startsWith('AssertionError:')), ['AssertionError: expected 1 to be 2']);
    assert.equal(evidenceLabel(evidence), '验证失败');
    assert.equal(threadStatusAfter(evidence), 'readyUnverified');
    assert.deepEqual(mergeAdvice(evidence), { recommended: false, reasons: ['验证失败'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-05：项目没有声明验证命令时，明确标出“无验证证据”，不编造结果', async () => {
  const dir = workdir();
  try {
    for (const verifyCommand of [null, []]) {
      const evidence = await runVerification({ cwd: dir, verify: verifyCommand, isApproved: () => true, binding: { checkpointId: null, fingerprint: 'fp' } });
      assert.equal(evidence.status, 'missing');
      assert.deepEqual(evidence.checks, []);
      assert.equal(evidence.boundCheckpointId, null);
      assert.equal(evidenceLabel(evidence), '无验证证据：项目没有声明验证命令');
      assert.equal(threadStatusAfter(evidence), 'ready');
      assert.deepEqual(mergeAdvice(evidence), { recommended: false, reasons: ['无验证证据：项目没有声明验证命令'] });
    }
    assert.equal(evidenceLabel(missingEvidence({ checkpointId: null, fingerprint: 'fp' })), '无验证证据：项目没有声明验证命令');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-05：用户跳过验证时标出“验证被跳过”，不执行命令', async () => {
  const dir = workdir();
  try {
    const marker = join(dir, 'ran.txt');
    const evidence = await verify(dir, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`, { skipped: true });
    assert.equal(evidence.status, 'skipped');
    assert.equal(evidence.checks[0]!.status, 'skipped');
    assert.match(evidence.checks[0]!.summary, /用户跳过了这一轮验证/);
    assert.ok(!existsSync(marker));
    assert.equal(evidenceLabel(evidence), '无验证证据：验证被跳过');
    assert.deepEqual(mergeAdvice(evidence), { recommended: false, reasons: ['无验证证据：验证被跳过'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-WS-08：没有被人逐字批准的验证命令不执行；批准被撤回后，下一次执行前会重新核对', async () => {
  const dir = workdir();
  try {
    const marker = join(dir, 'ran.txt');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`;
    let approved = false;
    const run = (): Promise<BoundEvidence> => runVerification({ cwd: dir, verify: [NODE, '-e', script], isApproved: () => approved, binding: { checkpointId: 'cp', fingerprint: 'fp' } });

    const first = await run();
    assert.equal(first.status, 'skipped');
    assert.match(first.checks[0]!.summary, /还没有得到批准，没有执行：/);
    assert.ok(!existsSync(marker));

    approved = true;
    const second = await run();
    assert.equal(second.status, 'passed');
    assert.ok(existsSync(marker));

    rmSync(marker);
    approved = false;
    const third = await run();
    assert.equal(third.status, 'skipped');
    assert.ok(!existsSync(marker));
    assert.equal(evidenceLabel(third), '无验证证据：验证被跳过');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-05：验证命令跑个没完时，到时间就终止，记为失败并写明原因', async () => {
  const dir = workdir();
  try {
    const evidence = await verify(dir, 'console.log("started"); setInterval(() => {}, 1000);', { timeoutMs: 400 });
    assert.equal(evidence.status, 'failed');
    assert.match(evidence.checks[0]!.summary, /^失败（超过 0\.4 秒没有结束，已终止，耗时 [\d.]+ 秒）\nstarted$/);
    assert.equal(threadStatusAfter(evidence), 'readyUnverified');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-05：程序不存在时报“无法启动”，不会退回去经过 shell 解释', async () => {
  const dir = workdir();
  try {
    const marker = join(dir, 'pwned.txt');
    const evidence = await runVerification({
      cwd: dir,
      // 如果经过 shell，这条命令会创建 pwned.txt。它不经过 shell，所以只是一个不存在的程序名。
      verify: [`no-such-program; touch ${marker}`],
      isApproved: () => true,
      binding: { checkpointId: null, fingerprint: 'fp' },
    });
    assert.equal(evidence.status, 'failed');
    assert.match(evidence.checks[0]!.summary, /^失败（无法启动：spawn .*ENOENT.*，耗时 [\d.]+ 秒）$/);
    assert.ok(!existsSync(marker));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-05：输出很长时只保留末尾；颜色和进度回车被去掉；令牌被抹掉', async () => {
  const dir = workdir();
  try {
    const script = [
      'for (let i = 0; i < 5000; i += 1) console.log(`line ${i}`);',
      'process.stdout.write("\\u001b[32mgreen\\u001b[0m\\rprogress 1\\rprogress 2\\n");',
      // security-allow(secret-logging): 测试里故意打印一个假令牌，断言它会被注入的抹除函数处理
      'console.log("token=ghp_SECRETVALUE");',
      'process.exit(1);',
    ].join('\n');
    const evidence = await verify(dir, script, { timeoutMs: 20_000 });
    const summary = evidence.checks[0]!.summary;
    assert.ok(summary.length < 2300, `summary too long: ${summary.length}`);
    // 一共 5004 行输出。先按字节只留末尾约 16KB（管道分块不固定，具体字节数每次略有不同），再只留最后 20 行；
    // 省略了多少如实写出来，不写成“前面省略 N 行”了事——那样会少报三千多行。
    assert.match(summary, /\n……（输出一共 \d+ 字节，只保留了末尾 \d+ 字节；其中再省略 \d+ 行）\nline 4984\nline 4985\nline 4986\nline 4987\nline 4988\nline 4989\nline 4990\nline 4991\nline 4992\nline 4993\nline 4994\nline 4995\nline 4996\nline 4997\nline 4998\nline 4999\ngreen\nprogress 1\nprogress 2\ntoken=ghp_SECRETVALUE$/);
    assert.ok(!summary.includes('line 4983'));
    assert.ok(!summary.includes('\u001b'));
    assert.ok(!summary.includes('\r'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-05：证据里的令牌默认不抹，但可以注入抹除函数', async () => {
  const dir = workdir();
  try {
    const evidence = await runVerification({
      cwd: dir,
      verify: [NODE, '-e', 'console.log("https://user:hunter2@example.com/ repo"); process.exit(1)'],
      isApproved: () => true,
      binding: { checkpointId: null, fingerprint: 'fp' },
      redact: (text) => text.replace(/user:[^@]+@/g, 'user:***@'),
    });
    assert.ok(evidence.checks[0]!.summary.includes('https://user:***@example.com/'));
    assert.ok(!evidence.checks[0]!.summary.includes('hunter2'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-05：交给验证命令的环境变量只放行必要的几个', async () => {
  const dir = workdir();
  try {
    const evidence = await verify(dir, 'console.log(JSON.stringify({ marina: process.env.MARINA_TOKEN ?? null, path: Boolean(process.env.PATH), home: Boolean(process.env.HOME) }))', {
      env: minimalEnv({ ...process.env, PATH: process.env.PATH ?? '', HOME: '/tmp', MARINA_TOKEN: 'secret', GITHUB_TOKEN: 'secret' }),
    });
    const line = evidence.checks[0]!.summary.split('\n').at(-1) ?? '';
    assert.deepEqual(JSON.parse(line), { marina: null, path: true, home: true });
    assert.equal(minimalEnv({ MARINA_TOKEN: 'x', PATH: '/bin' }).MARINA_TOKEN, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-13：验证之后工作区又变了，证据标为已过期；原来的结果留着；重新验证后恢复', async () => {
  const dir = workdir();
  try {
    const before = { head: 'a'.repeat(40), diff: '+old line', untracked: '' };
    const fingerprint = stateFingerprint(before);
    const evidence = await runVerification({ cwd: dir, verify: [NODE, '-e', ''], isApproved: () => true, binding: { checkpointId: 'cp-3', fingerprint }, now: 1_000 });
    assert.equal(evidence.status, 'passed');

    // 工作区没变：保持通过。
    assert.equal(refreshEvidence(evidence, fingerprint, 2_000).status, 'passed');

    // 智能体在新回合里又改了文件。
    const changed = stateFingerprint({ ...before, diff: '+old line\n+new line' });
    const expired = refreshEvidence(evidence, changed, 2_000);
    assert.equal(expired.status, 'expired');
    assert.equal(expired.expiredAt, 2_000);
    assert.equal(expired.generatedAt, 1_000);
    assert.equal(expired.checks[0]!.status, 'passed');
    assert.match(evidenceLabel(expired), /^证据已过期/);
    assert.equal(mergeAdvice(expired).recommended, false);
    assert.deepEqual(canMerge(expired, { enforce: true }), { allowed: false, reasons: ['证据已过期：验证之后工作区又有改动', '按证据策略不得合并'] });
    // 已经过期的再刷新，不会改掉第一次过期的时间。
    assert.equal(refreshEvidence(expired, changed, 9_000).expiredAt, 2_000);

    // 分支头动了（提交或拉取）也算。
    assert.equal(refreshEvidence(evidence, stateFingerprint({ ...before, head: 'b'.repeat(40) }), 3_000).status, 'expired');
    // 新建了未跟踪的文件也算。
    assert.equal(refreshEvidence(evidence, stateFingerprint({ ...before, untracked: describeUntracked(dir, ['new.txt']) }), 3_000).status, 'expired');

    // 重新验证，绑定到新的状态。
    const fresh = await runVerification({ cwd: dir, verify: [NODE, '-e', ''], isApproved: () => true, binding: { checkpointId: 'cp-4', fingerprint: changed }, now: 4_000 });
    assert.equal(fresh.status, 'passed');
    assert.equal(refreshEvidence(fresh, changed, 5_000).status, 'passed');
    assert.equal(evidenceComplete(fresh), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-13：没有证据、被跳过的证据不会过期；失败的证据过期后同样标出', async () => {
  const dir = workdir();
  try {
    const binding = { checkpointId: null, fingerprint: 'fp' };
    const missing = missingEvidence(binding);
    assert.equal(refreshEvidence(missing, 'another', 5).status, 'missing');
    const skipped = await runVerification({ cwd: dir, verify: [NODE, '-e', ''], isApproved: () => false, binding });
    assert.equal(refreshEvidence(skipped, 'another', 5).status, 'skipped');
    const failed = await runVerification({ cwd: dir, verify: [NODE, '-e', 'process.exit(1)'], isApproved: () => true, binding });
    assert.equal(refreshEvidence(failed, 'another', 5).status, 'expired');
    // 指纹是确定性的，且三项都会影响它。
    assert.equal(stateFingerprint({ head: null, diff: '', untracked: '' }), stateFingerprint({ head: null, diff: '', untracked: '' }));
    assert.notEqual(stateFingerprint({ head: null, diff: '', untracked: '' }), stateFingerprint({ head: null, diff: ' ', untracked: '' }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-13：未跟踪文件的内容变了也算工作区变了；不读工作树之外的东西', () => {
  const dir = workdir();
  try {
    writeFileSync(join(dir, 'a.txt'), 'one');
    const first = describeUntracked(dir, ['a.txt', 'b.txt', '']);
    writeFileSync(join(dir, 'a.txt'), 'two');
    const second = describeUntracked(dir, ['a.txt', 'b.txt', '']);
    assert.notEqual(first, second);
    assert.match(first, /^a\.txt\t3\t[0-9a-f]{64}\nb\.txt\tunreadable$/);
    assert.match(second, /^a\.txt\t3\t[0-9a-f]{64}\nb\.txt\tunreadable$/);
    // 指向工作树之外的名字只记录、不读取。
    const outside = describeUntracked(dir, ['../outside-secret.txt']);
    assert.equal(outside, '../outside-secret.txt\toutside-worktree');
    assert.equal(describeUntracked(dir, []), '');
    // 同一个文件重复出现只算一次。
    assert.equal(describeUntracked(dir, ['a.txt', 'a.txt']).split('\n').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-08：证据策略——默认只给建议不强制；开了强制，证据不全或过期不得合并', () => {
  const base: BoundEvidence = { status: 'passed', checks: [{ name: 'verify', command: 'npm test', status: 'passed', durationMs: 10, summary: '通过' }], boundCheckpointId: null, generatedAt: 0, expiredAt: null, binding: { checkpointId: null, fingerprint: 'fp' } };
  const incomplete: BoundEvidence = { ...base, checks: [...base.checks, { name: 'lint', command: 'npm run lint', status: 'skipped', durationMs: 0, summary: '没批准' }] };
  const missing: BoundEvidence = missingEvidence({ checkpointId: null, fingerprint: 'fp' });
  const failed: BoundEvidence = { ...base, status: 'failed' };
  const expired: BoundEvidence = { ...base, status: 'expired', expiredAt: 1 };

  // 默认：一律放行，建议与否看证据。
  for (const evidence of [incomplete, missing, failed, expired]) {
    assert.equal(canMerge(evidence).allowed, true);
    assert.deepEqual(canMerge(evidence).reasons, mergeAdvice(evidence).reasons);
  }
  assert.equal(mergeAdvice(incomplete).recommended, true);
  assert.equal(mergeAdvice(incomplete, { requireComplete: true }).recommended, false);
  assert.equal(evidenceComplete(incomplete), false);
  assert.equal(evidenceComplete(base), true);
  assert.equal(evidenceLabel(incomplete), '验证通过（有未执行的验证）');

  // 开了强制：只有完整且通过才放行。
  assert.equal(canMerge(base, { enforce: true }).allowed, true);
  assert.equal(canMerge({ ...base, checks: [] }, { enforce: true }).allowed, false);
  assert.equal(evidenceComplete({ ...base, checks: [] }), false);
  assert.deepEqual(canMerge(incomplete, { enforce: true }), { allowed: false, reasons: ['有 1 项验证没有执行，证据不全', '按证据策略不得合并'] });
  assert.equal(canMerge(failed, { enforce: true }).allowed, false);
  assert.equal(canMerge(expired, { enforce: true }).allowed, false);
  assert.equal(canMerge(missing, { enforce: true }).allowed, false);

  // 策略允许没有证据时合并。
  assert.equal(mergeAdvice(missing, { allowWithoutEvidence: true }).recommended, true);
  assert.equal(canMerge(missing, { enforce: true, allowWithoutEvidence: true }).allowed, true);
});

test('显示用的命令文本、颜色去除、状态清单', () => {
  assert.equal(formatCommand(['npm', 'test']), 'npm test');
  assert.equal(formatCommand(['sh', '-c', 'echo "hi" && ls']), `sh -c 'echo "hi" && ls'`);
  assert.equal(formatCommand(["it's", 'a b']), `'it'\\''s' 'a b'`);
  assert.equal(stripAnsi('\u001b[32mok\u001b[0m \u001b]0;title\u0007plain\u001b[K'), 'ok plain');
  assert.deepEqual([...EVIDENCE_STATUSES], ['passed', 'failed', 'missing', 'expired', 'skipped']);
});
