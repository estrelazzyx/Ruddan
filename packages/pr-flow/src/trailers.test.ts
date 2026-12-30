import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PrFlowError } from './errors.ts';
import {
  DEFAULT_AGENT_IDENTITIES,
  DEFAULT_AGENT_TRAILER_POLICY,
  cleanMergeMessage,
  composeSquashMessage,
  splitTrailers,
  stripAgentTrailers,
} from './trailers.ts';
import type { AgentTrailerPolicy } from './trailers.ts';

const CLAUDE = 'Co-Authored-By: Claude <noreply@anthropic.com>';
const HUMAN = 'Co-authored-by: Ada Lovelace <ada@example.com>';
const SIGN = 'Signed-off-by: Grace Hopper <grace@example.com>';
const options = { agentIdentities: ['noreply@anthropic.com'] };

const message = ['Fix the login redirect', '', 'The session cookie was dropped.', '', HUMAN, CLAUDE, SIGN].join('\n');
const cleaned = ['Fix the login redirect', '', 'The session cookie was dropped.', '', HUMAN, SIGN].join('\n');

function code(run: () => unknown): string {
  try {
    run();
    return 'ok';
  } catch (error) {
    return error instanceof PrFlowError ? error.code : `不是 PrFlowError：${String(error)}`;
  }
}

test('FR-GIT-09 配置项：默认不动提交说明，开了才去掉智能体的署名，人类的共同作者留下', () => {
  assert.equal(DEFAULT_AGENT_TRAILER_POLICY, 'keep');
  const kept = cleanMergeMessage(message, 'keep', options);
  assert.equal(kept.text, message);
  assert.deepEqual(kept.removed, []);
  assert.deepEqual(kept.kept, []);

  const stripped = cleanMergeMessage(message, 'strip', options);
  assert.equal(stripped.text, cleaned);
  assert.deepEqual(stripped.removed.map((trailer) => trailer.raw), [CLAUDE]);
  assert.deepEqual(stripped.kept.map((trailer) => trailer.raw), [HUMAN, SIGN]);
});

test('FR-GIT-09 只认登记过的邮箱：名字不算数，认不出的一律保留', () => {
  // 名字一样、邮箱不一样：不是登记的那个身份。
  const sameName = ['Fix', '', 'Co-authored-by: Claude <claude@example.com>', CLAUDE].join('\n');
  const first = stripAgentTrailers(sameName, options);
  assert.deepEqual(first.removed.map((trailer) => trailer.raw), [CLAUDE]);
  assert.equal(first.text, 'Fix\n\nCo-authored-by: Claude <claude@example.com>');
  // 名字不一样、邮箱是登记的：去掉。写法上的出入（大小写、分隔符、不带尖括号）也不影响。
  const variants = [
    'Co-authored-by: Claude Code <NOREPLY@ANTHROPIC.COM>',
    'Co-Authored-By = Claude <noreply@anthropic.com>',
    'co-authored_by:Claude <noreply@anthropic.com>',
    'Co-authored-by: noreply@anthropic.com',
  ];
  for (const variant of variants) {
    assert.equal(stripAgentTrailers(`Fix\n\n${variant}`, options).text, 'Fix', variant);
  }
  // 没登记的智能体、别的键：都留着。
  const unknown = ['Fix', '', 'Co-authored-by: Codex <noreply@openai.com>', 'Assisted-by: Claude <noreply@anthropic.com>', 'Generated-By: claude'].join('\n');
  assert.equal(stripAgentTrailers(unknown, options).text, unknown);
  assert.deepEqual(stripAgentTrailers(message, { agentIdentities: [] }).removed, []);
  assert.deepEqual(stripAgentTrailers(message, { agentIdentities: ['  '] }).removed, []);
});

test('FR-GIT-09 通配符：编号会变的邮箱按形状认，别的不受影响', () => {
  const wild = { agentIdentities: ['*+copilot[bot]@users.noreply.github.com'] };
  const bot = 'Co-authored-by: Copilot <198982749+Copilot[bot]@users.noreply.github.com>';
  assert.deepEqual(stripAgentTrailers(`Fix\n\n${bot}`, wild).removed.map((trailer) => trailer.raw), [bot]);
  // 编辑器里旧式的 Copilot 署名是另一个邮箱，不在名单里就留着。
  const legacy = 'Co-authored-by: Copilot <copilot@github.com>';
  assert.equal(stripAgentTrailers(`Fix\n\n${legacy}`, wild).text, `Fix\n\n${legacy}`);
});

test('FR-GIT-09 只动末尾的尾注块：正文中间的同一行、标题都不动', () => {
  const quoted = ['Fix', '', 'The commit says:', CLAUDE, '', 'Done.', '', SIGN].join('\n');
  const result = stripAgentTrailers(quoted, options);
  assert.deepEqual(result.removed, []);
  assert.equal(result.text, quoted);
  // 标题哪怕长得像尾注，也只是标题。
  assert.deepEqual(splitTrailers('Fix: the redirect'), { subject: 'Fix: the redirect', body: '', trailers: [] });
});

test('FR-GIT-09 与 git 的认法一致：末段不全是尾注时，没有签署就不算尾注块', () => {
  const mixed = ['Fix', '', 'The cookie was dropped.', CLAUDE].join('\n');
  assert.equal(stripAgentTrailers(mixed, options).text, mixed);
  const suffix = 'Fix\n\nCo-authored-by: noreply@anthropic.com-account';
  assert.equal(stripAgentTrailers(suffix, options).text, suffix);
  // 有签署、尾注占到四分之一以上：算尾注块；不是尾注的那一行留在正文里。
  const signed = ['Fix', '', 'The cookie was dropped.', CLAUDE, SIGN].join('\n');
  assert.equal(stripAgentTrailers(signed, options).text, ['Fix', '', 'The cookie was dropped.', '', SIGN].join('\n'));
  // 有签署但尾注不足四分之一：不算，原样留着。
  const crowded = ['Fix', '', 'One.', 'Two.', 'Three.', 'Four.', 'Five.', 'Six.', 'Seven.', CLAUDE, SIGN].join('\n');
  assert.equal(stripAgentTrailers(crowded, options).text, crowded);
});

test('FR-GIT-09 去掉之后不留多余的空行；没有可去的原样返回；换行符 CRLF 也认', () => {
  assert.equal(stripAgentTrailers(`Fix\r\n\r\n${CLAUDE}\r\n`, options).text, 'Fix');
  // 只有一行时它是标题，不是尾注。
  assert.equal(stripAgentTrailers(CLAUDE, options).text, CLAUDE);
  const untouched = ['Fix', '', 'Body.'].join('\n');
  assert.equal(stripAgentTrailers(untouched, options).text, untouched);
  assert.equal(stripAgentTrailers('', options).text, '');
});

test('FR-GIT-09 折行的续行跟着尾注一起走', () => {
  const folded = ['Fix', '', 'Co-authored-by: Claude <noreply@anthropic.com>', '  continued on the next line', SIGN].join('\n');
  const result = stripAgentTrailers(folded, options);
  assert.equal(result.removed[0]?.value, 'Claude <noreply@anthropic.com> continued on the next line');
  assert.equal(result.text, `Fix\n\n${SIGN}`);
});

test('FR-GIT-09 拆开一条提交说明：标题、正文、尾注', () => {
  assert.deepEqual(splitTrailers(message), {
    subject: 'Fix the login redirect',
    body: 'The session cookie was dropped.',
    trailers: [
      { key: 'Co-authored-by', value: 'Ada Lovelace <ada@example.com>', raw: HUMAN },
      { key: 'Co-Authored-By', value: 'Claude <noreply@anthropic.com>', raw: CLAUDE },
      { key: 'Signed-off-by', value: 'Grace Hopper <grace@example.com>', raw: SIGN },
    ],
  });
});

const commits = [
  ['Add the cookie', '', 'Sets it on redirect.', '', CLAUDE, HUMAN].join('\n'),
  ['Cover it with a test', '', 'Co-authored-by: Claude <noreply@anthropic.com>', HUMAN].join('\n'),
  ['Tidy up', '', SIGN].join('\n'),
];

test('FR-GIT-09 合并多个提交：逐个提交处理尾注，人类的共同作者去重后放在合并提交的末尾', () => {
  const result = composeSquashMessage({ commits, subject: 'Fix the login redirect (#12)' }, 'strip', options);
  assert.equal(
    result.text,
    [
      'Fix the login redirect (#12)',
      '',
      '* Add the cookie',
      '',
      '  Sets it on redirect.',
      '',
      '* Cover it with a test',
      '',
      '* Tidy up',
      '',
      HUMAN,
      SIGN,
    ].join('\n'),
  );
  assert.equal(result.removed.length, 2);
  assert.deepEqual(result.kept.map((trailer) => trailer.raw), [HUMAN, SIGN]);

  // 配置项是 keep：智能体的署名也留着，同样去重。
  const kept = composeSquashMessage({ commits, subject: 'Fix the login redirect (#12)' }, 'keep', options);
  assert.deepEqual(kept.removed, []);
  assert.deepEqual(kept.kept.map((trailer) => trailer.raw), [CLAUDE, HUMAN, SIGN]);
  // 各条提交里自己的尾注不再留在段落里。
  assert.equal(kept.text.split('\n').filter((line) => line === CLAUDE).length, 1);
});

test('FR-GIT-09 合并单个提交：正文直接用它的，标题可以省略', () => {
  const result = composeSquashMessage({ commits: [commits[0] ?? ''] }, 'strip', options);
  assert.equal(result.text, ['Add the cookie', '', 'Sets it on redirect.', '', HUMAN].join('\n'));
  assert.equal(result.removed.length, 1);
  assert.equal(composeSquashMessage({ commits: ['Just a subject'] }, 'strip', options).text, 'Just a subject');
});

test('FR-GIT-09 参数不对时明说', () => {
  const bad = 'sometimes' as AgentTrailerPolicy;
  assert.equal(code(() => cleanMergeMessage(message, bad, options)), 'bad-policy');
  assert.equal(code(() => composeSquashMessage({ commits }, bad, options)), 'bad-policy');
  assert.equal(code(() => composeSquashMessage({ commits: [] }, 'strip', options)), 'no-commits');
  assert.equal(code(() => composeSquashMessage({ commits }, 'strip', options)), 'bad-subject');
  assert.equal(code(() => composeSquashMessage({ commits: ['', ''] }, 'strip', options)), 'bad-subject');
});

test('FR-GIT-09 默认名单：每一项都认得出它说的那个署名，且只认邮箱', () => {
  for (const identity of DEFAULT_AGENT_IDENTITIES) {
    assert.ok(identity.includes('@'), identity);
    const result = stripAgentTrailers(`Fix\n\nCo-authored-by: Whatever <${identity.replace('*', '198982749')}>`, { agentIdentities: [identity] });
    assert.equal(result.removed.length, 1, identity);
  }
});

test('FR-GIT-09 一条尾注含多个署名时整条保留', () => {
  const mixed = `Fix\n\n${CLAUDE}, Ada <ada@example.com>`;
  assert.equal(stripAgentTrailers(mixed, options).text, mixed);
  const suffix = 'Fix\n\nCo-authored-by: noreply@anthropic.com-account';
  assert.equal(stripAgentTrailers(suffix, options).text, suffix);
});
