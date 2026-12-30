import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { createApp } from '../src/app.ts';
import { git, makeRepo, scratch, write } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';

async function fixture() {
  const temp = scratch('review');
  const repo = makeRepo(temp.dir, '项目 repo');
  git(repo, ['config', 'user.name', 'Ruddan Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.hooksPath', '/dev/null']);
  const app = createApp({ dataDir: temp.dir, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [] });
  const { url } = await app.listen(0);
  const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  const create = async (cwd: string) => (await client.call('thread.create', { driverId: 'fake', command: [process.execPath], cwd })).thread.id;
  const threadId = await create(repo);
  return { app, temp, repo, client, create, threadId, async close() { client.dispose(); await app.close(); temp.cleanup(); } };
}

it('FR-REV-01 FR-GIT-01 真实 WebSocket 按范围审查、按文件暂存、仅提交暂存区', async () => {
  const { repo, threadId, client, close } = await fixture();
  try {
    git(repo, ['switch', '-q', '-c', 'feature']);
    write(join(repo, 'src/a.js'), 'console.log(2)\n');
    git(repo, ['add', 'src/a.js']);
    write(join(repo, 'src/a.js'), 'console.log(3)\n');
    write(join(repo, '说明 [1].md'), '第一行\n第二行\n');
    write(join(repo, 'node_modules/ignored'), 'ignored');
    writeFileSync(join(repo, 'pic x.png'), Buffer.from([0, 1, 2, 3]));
    const index = join(repo, '.git', 'index');
    const before = readFileSync(index);
    const read = () => client.call('change.get', { threadId, source: 'uncommitted' });
    const work = await read();
    assert.equal(work.branch, 'feature');
    assert.equal(work.pkg.diff.length, 3);
    assert.ok(work.pkg.diff.some(f => f.path === 'pic x.png' && f.isBinary));
    assert.equal(work.pkg.diff.find(f => f.path === '说明 [1].md')?.additions, 2);
    assert.deepEqual(readFileSync(index), before);
    const staged = await client.call('change.get', { threadId, source: 'staged' });
    assert.equal(staged.pkg.diff.length, 1);
    assert.match(JSON.stringify(staged.pkg.diff), /console.log\(2\)/);
    assert.match(JSON.stringify(work.pkg.diff), /console.log\(3\)/);
    const stage = (paths: string[]) => client.call('git.stage', { threadId, expectedHash: work.hash, paths });
    await assert.rejects(stage(['../secret']), { code: 'invalid_params' });
    await stage(['说明 [1].md']);
    const commit = (expectedHash: string) => client.call('git.commit', { threadId, expectedHash, message: '部分提交' });
    await assert.rejects(commit(staged.hash), { code: 'conflict' });
    const next = await client.call('change.get', { threadId, source: 'staged' });
    assert.equal(next.pkg.diff.length, 2);
    const result = await commit(next.hash);
    assert.equal(result.commitSha, git(repo, ['rev-parse', 'HEAD']).trim());
    assert.equal(git(repo, ['show', 'HEAD:src/a.js']), 'console.log(2)\n');
    assert.equal((await read()).pkg.diff.length, 2);
    assert.equal((await client.call('change.get', { threadId, source: 'commits' })).pkg.diff.length, 2);
    const branch = await client.call('change.get', { threadId, source: 'branch', baseBranch: 'main' });
    assert.equal(branch.pkg.diff.length, 3);
    await assert.rejects(client.call('change.get', { threadId, source: 'branch', baseBranch: '--help' }), { code: 'invalid_params' });
    await assert.rejects(stage(['src/a.js']), { code: 'conflict' });
  } finally { await close(); }
});

it('FR-REV-01 不扩展到父目录、不伪造回合差异、支持初始提交', async () => {
  const { temp, repo, threadId, client, create, close } = await fixture();
  try {
    for (const path of [join(repo, 'src'), temp.dir]) {
      const id = await create(path);
      await assert.rejects(client.call('change.get', { threadId: id, source: 'uncommitted' }), { code: 'unsupported' });
    }
    await assert.rejects(client.call('change.get', { threadId, source: 'turn' }), { code: 'unsupported' });
    assert.equal((await client.call('change.get', { threadId, source: 'commits' })).pkg.diff.length, 3);
    assert.equal((await client.call('change.get', { threadId, source: 'uncommitted' })).pkg.diff.length, 0);
    write(join(repo, 'src/a.js'), 'console.log(2)\n');
    const changed = await client.call('change.get', { threadId, source: 'uncommitted' });
    assert.equal(changed.pkg.diff[0]?.path, 'src/a.js', '同秒改写等长内容也能发现');
    git(repo, ['add', 'src/a.js']);
    await assert.rejects(client.call('git.stage', { threadId, paths: ['src/a.js'], expectedHash: changed.hash }), { code: 'conflict' });
  } finally { await close(); }
});

it('FR-REV-02、03 跨文件批注随行移动、按快照核对、批量送达一次，未解决的批注保留', async () => {
  const { app, repo, threadId, client, close } = await fixture();
  try {
    const scope = { threadId, source: 'uncommitted' as const };
    const read = () => client.call('change.get', scope);
    write(join(repo, 'new.js'), 'const a = 2;\nconst b = 3;\n');
    write(join(repo, 'src/a.js'), 'console.log(4)\n');
    const expectedHash = (await read()).hash;
    const first = { ...scope, expectedHash, commandId: 'review-1', endLine: 2,
      annotation: { path: 'new.js', side: 'new' as const, line: 1, body: '合并声明' } };
    const one = (await client.call('change.annotate', first)).annotation;
    assert.equal((await client.call('change.annotate', first)).annotation.id, one.id);
    assert.equal(one.endLine, 2);
    assert.ok(!('quote' in one));
    const saved = app.orchestrator.store.db.raw.prepare('SELECT anchor FROM review_annotations').get();
    assert.doesNotMatch(JSON.stringify(saved), /const a = 2/);
    const two = (await client.call('change.annotate', { ...scope, expectedHash, commandId: 'review-2',
      annotation: { path: 'src/a.js', side: 'old', line: 1, body: '保留原来的日志' } })).annotation;
    await assert.rejects(client.call('change.annotate', { ...first, commandId: 'bad', endLine: 3 }), { code: 'invalid_params' });
    write(join(repo, 'new.js'), '// header\nconst a = 2;\nconst b = 3;\n');
    await assert.rejects(client.call('change.annotate', { ...first, commandId: 'stale' }), { code: 'conflict' });
    const moved = await read();
    const relocated = moved.pkg.annotations.find(note => note.id === one.id)!;
    assert.deepEqual([relocated.line, relocated.endLine, relocated.location], [2, 3, 'moved']);
    assert.deepEqual((await client.call('change.get', { threadId, source: 'staged' })).pkg.annotations, []);
    const batch = { ...scope, clientMessageId: 'send-review', expectedHash: moved.hash, annotationIds: [two.id, one.id] };
    const preview = await client.call('change.previewAnnotations', batch);
    assert.match(preview.text, /const a = 2;/);
    assert.equal((await client.call('thread.history', { threadId })).events.filter(e => e.payload.type === 'user.message').length, 0);
    await client.call('change.sendAnnotations', batch);
    await client.call('change.sendAnnotations', batch);
    const history = (await client.call('thread.history', { threadId })).events.map(e => e.payload).filter(p => p.type === 'user.message');
    assert.equal(history.length, 1);
    assert.equal(history[0]!.text, preview.text);
    assert.match(history[0]!.text, /new.js 第 2-3 行/);
    assert.match(history[0]!.text, /合并声明/);
    assert.match(history[0]!.text, /保留原来的日志/);
    assert.equal((await read()).pkg.annotations.filter(note => !note.resolved).length, 2);
    const resolution = { ...scope, expectedHash: moved.hash, annotationId: one.id };
    await client.call('change.resolveAnnotation', { ...resolution, resolved: true });
    await assert.rejects(client.call('change.sendAnnotations', { ...batch, clientMessageId: 'stale-send' }), { code: 'conflict' });
    await client.call('change.resolveAnnotation', { ...resolution, resolved: false });
    write(join(repo, 'new.js'), 'nothing left\n');
    assert.equal((await read()).pkg.annotations.find(note => note.id === one.id)?.location, 'lost');
  } finally { await close(); }
});

it('FR-REV-03 批注跨重启仍存在，终端线程只允许保存，不执行回传内容', async () => {
  const temp = scratch('notes-persist');
  const repo = makeRepo(temp.dir);
  write(join(repo, 'notes.md'), 'review me\n');
  const boot = async () => {
    const app = createApp({ dataDir: temp.dir, knownBinaries: [] });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    return { client, async close() { client.dispose(); await app.close(); } };
  };
  let service = await boot();
  try {
    const { thread } = await service.client.call('thread.create', { driverId: 'pty', command: ['/bin/sh'], cwd: repo });
    const params = { threadId: thread.id, source: 'uncommitted' as const };
    const { hash } = await service.client.call('change.get', params);
    const { annotation } = await service.client.call('change.annotate', { ...params, expectedHash: hash, commandId: 'local',
      annotation: { path: 'notes.md', side: 'new', line: 1, body: '先确认内容' } });
    await service.close();
    service = await boot();
    assert.deepEqual((await service.client.call('change.get', params)).pkg.annotations, [annotation]);
    await assert.rejects(service.client.call('change.sendAnnotations', { ...params, expectedHash: hash, clientMessageId: 'test', annotationIds: [annotation.id] }), { code: 'unsupported' });
    assert.equal((await service.client.call('thread.get', {threadId:thread.id})).thread.sessionAlive, false);
  } finally { await service.close(); temp.cleanup(); }
});

it('FR-REV-01 本回合排除先前改动、合并带来的路径及结束后的修改，批注按轮次隔离', async () => {
  const { app, repo, threadId, client, close } = await fixture();
  const read = () => client.call('change.get', { threadId, source: 'turn' });
  const start = () => client.call('thread.send', { threadId, text: 'hang' });
  const finish = () => app.orchestrator.recordProviderEvent(threadId, { type: 'turn.ended', reason: 'completed' });
  try {
    git(repo, ['switch', '-qc', 'incoming']);
    write(join(repo, '上游 [1].txt'), 'foreign\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'incoming']);
    git(repo, ['switch', '-q', 'main']);
    write(join(repo, 'before.md'), 'before\n');
    write(join(repo, 'src/a.js'), 'local\n');
    await start();
    await assert.rejects(read(), { code: 'unsupported' });
    git(repo, ['merge', '--no-ff', '-qm', 'merge', 'incoming']);
    write(join(repo, '上游 1.txt'), 'mine\n');
    write(join(repo, 'src/a.js'), 'local\nadded\n');
    const index = join(repo, '.git', 'index');
    const saved = readFileSync(index);
    finish();
    write(join(repo, 'after.md'), 'after\n');
    const snapshot = await read();
    assert.deepEqual(snapshot.turn, { number: 1, excluded: 1 });
    assert.deepEqual(snapshot.pkg.diff.map(f => f.path), ['src/a.js', '上游 1.txt']);
    assert.equal(snapshot.pkg.additions, 2);
    assert.deepEqual(readFileSync(index), saved);
    const annotate = () => client.call('change.annotate', {
      threadId, source: 'turn', expectedHash: snapshot.hash, commandId: 'turn-note',
      annotation: { path: 'src/a.js', side: 'new', line: 2, body: '请确认新增行' },
    });
    await annotate();
    assert.equal((await read()).pkg.annotations.length, 1);
    await start();
    finish();
    const next = await read();
    assert.equal(next.turn?.number, 2);
    assert.deepEqual(next.pkg.diff, []);
    assert.deepEqual(next.pkg.annotations, []);
    await assert.rejects(annotate(), { code: 'conflict' });
  } finally { await close(); }
});

it('FR-REV-01 回合结束时工作树已干净仍显示被还原的内容', async () => {
  const { app, repo, threadId, client, close } = await fixture();
  try {
    write(join(repo, 'README.md'), 'dirty\n');
    await client.call('thread.send', { threadId, text: 'hang' });
    write(join(repo, 'README.md'), 'hello\n');
    app.orchestrator.recordProviderEvent(threadId, { type: 'turn.ended', reason: 'completed' });
    const { pkg } = await client.call('change.get', { threadId, source: 'turn' });
    assert.equal(pkg.diff[0]?.path, 'README.md');
    assert.equal(pkg.deletions, 1);
    assert.equal(pkg.additions, 1);
  } finally { await close(); }
});

it('FR-REV-07 提交说明只取暂存区，PR 描述标明验证范围，可切换风格并拒绝过期差异', async () => {
  const { repo, threadId, client, close } = await fixture();
  try {
    git(repo, ['switch', '-qc', 'topic']);
    write(join(repo, 'README.md'), 'doc\n');
    git(repo, ['add', 'README.md']);
    write(join(repo, 'other.js'), 'other\n');
    write(join(repo, 'marina.json'), JSON.stringify({ verify: ['node', 'local-only.js'] }));
    const staged = await client.call('change.get', { threadId, source: 'staged' });
    const describe = (style: 'plain' | 'conventional') => client.call('change.describe', {
      threadId, source: 'staged', expectedHash: staged.hash, style,
    });
    const commit = (await describe('conventional')).text;
    assert.match(commit, /^docs: 更新 README.md/);
    assert.doesNotMatch(commit, /other.js/);
    assert.match((await describe('plain')).text, /^更新 README.md/);
    const branch = await client.call('change.get', { threadId, source: 'branch', baseBranch: 'main' });
    const pr = await client.call('change.describe', {
      threadId, source: 'branch', baseBranch: 'main', style: 'conventional', expectedHash: branch.hash,
    });
    assert.match(pr.text, /topic → main：feat: /);
    assert.match(pr.text, /other.js/);
    assert.match(pr.text, /当前工作区/);
    assert.match(pr.text, /无验证证据/);
    assert.doesNotMatch(pr.text, /没有声明验证命令|local-only/);
    assert.deepEqual(branch.pkg.merge?.reasons, ['无验证证据']);
    git(repo, ['add', 'other.js']);
    await assert.rejects(describe('plain'), { code: 'conflict' });
  } finally { await close(); }
});

it('FR-REV-09 同仓库工作树的未合并提交、未跟踪文件与重命名前的路径，排除归档、已合并和无关仓库', async () => {
  const { repo, threadId, client, close, temp, create, app } = await fixture();
  try {
    const peer = join(temp.dir, '第二 工作树');
    git(repo, ['worktree', 'add', '-q', '-b', 'parallel', peer]);
    const id = await create(peer);
    const other = makeRepo(temp.dir, 'unrelated');
    await create(other);
    write(join(other, 'README.md'), 'same name only\n');
    write(join(peer, 'src/a.js'), 'peer content must stay private\n');
    git(peer, ['add', 'src/a.js']);
    git(peer, ['commit', '-qm', 'parallel change']);
    const extra = '新文件 [1].txt';
    write(join(peer, extra), 'another private change\n');
    write(join(peer, 'private-peer-only.txt'), 'other\n');
    git(repo, ['mv', 'src/a.js', 'src/moved.js']);
    write(join(repo, extra), 'new text\n');
    write(join(repo, 'README.md'), 'updated\n');
    const read = (source: 'uncommitted' | 'staged' = 'uncommitted') => client.call('change.get', { threadId, source });
    const result = await read();
    assert.equal(result.pkg.overlap?.incomplete, false);
    assert.deepEqual(result.pkg.overlap?.threads.map(t => t.id), [id]);
    assert.deepEqual(result.pkg.overlap?.threads[0]?.paths.sort(), ['src/a.js', extra].sort());
    assert.deepEqual(result.pkg.riskFlags.map(f => f.kind), ['overlap']);
    assert.doesNotMatch(JSON.stringify(result.pkg), /private-peer-only|peer content must stay private|another private change/);
    assert.deepEqual((await read('staged')).pkg.overlap?.threads[0]?.paths, ['src/a.js']);
    write(join(peer, 'README.md'), 'staged only\n');
    git(peer, ['add', 'README.md']);
    git(peer, ['restore', '--source=HEAD', '--worktree', 'README.md']);
    const stagedOnly = await read();
    assert.equal(stagedOnly.pkg.overlap?.threads[0]?.count, 3);
    assert.equal(stagedOnly.hash, result.hash);
    await client.call('thread.archive', { threadId: id });
    assert.equal((await read()).pkg.overlap, undefined);
    await client.call('thread.archive', { threadId: id, archived: false });
    app.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(id, JSON.stringify({ state: 'merged' }));
    const clean = await read();
    assert.equal(clean.pkg.overlap, undefined);
    assert.equal(clean.hash, result.hash);
  } finally { await close(); }
});

it('FR-REV-09 共用目录只认对方回合的快照，不把同目录全部脏文件算给对方', async () => {
  const { repo, threadId, client, close, create, app } = await fixture();
  try {
    const peer = await create(repo);
    const read = () => client.call('change.get', { threadId, source: 'uncommitted' });
    const before = git(repo, ['rev-parse', 'HEAD^{tree}']).trim();
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    write(join(repo, 'README.md'), 'edit\n');
    git(repo, ['add', 'README.md']);
    const after = git(repo, ['write-tree']).trim();
    write(join(repo, 'src/a.js'), 'unrelated\n');
    assert.equal((await read()).pkg.overlap, undefined);
    app.orchestrator.store.db.raw.prepare(`INSERT INTO review_turn(thread_id,turn,start_tree,start_head,end_tree,end_head)
      SELECT id,turn_count,?,?,?,? FROM threads WHERE id=?`).run(before, head, after, head, peer);
    const result = await read();
    assert.deepEqual(result.pkg.overlap?.threads[0]?.paths, ['README.md']);
    git(repo, ['commit', '-qm', 'incoming']);
    app.orchestrator.store.db.raw.prepare('UPDATE review_turn SET end_head=? WHERE thread_id=?').run(git(repo, ['rev-parse','HEAD']).trim(), peer);
    write(join(repo, 'README.md'), 'later\n');
    assert.equal((await read()).pkg.overlap, undefined);
    app.orchestrator.store.db.raw.prepare('UPDATE review_turn SET end_tree=? WHERE thread_id=?').run('1'.repeat(40), peer);
    assert.equal((await read()).pkg.overlap?.incomplete, true);
  } finally { await close(); }
});

it('FR-REV-10 规则导览无需模型，跳过敏感路径和生成物，模型只能选择真实改动行，拒绝过期导览', async () => {
  const { repo, threadId, client, close } = await fixture();
  const saved = { model: process.env.MARINA_GUIDE_MODEL, port: process.env.MARINA_GUIDE_PORT };
  const requests: string[] = [];
  let mode = 'normal';
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(raw);
    if (mode === 'stale') write(join(repo, 'README.md'), 'new text during inference\n');
    if (mode === 'redirect') { res.writeHead(307, { location: '/other' }); res.end(); return; }
    const data = JSON.parse(JSON.parse(raw).messages[1].content);
    const index = data.find((f: { path: string }) => f.path === 'src/a.js').index;
    const step = { index, line: 1, explanation: '修改输出', focus: '核对调用方' };
    const steps = mode === 'invalid' ? [{ ...step, line: 900 }] : [
      { ...step, index: 999 }, { ...step, line: 999 }, step, { ...step, line: -1 },
    ];
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ steps }) } }] }));
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    process.env.MARINA_GUIDE_PORT = String(addr.port);
    delete process.env.MARINA_GUIDE_MODEL;
    write(join(repo, 'src/a.js'), 'console.log(2) // ghp_12345678901234567890\n');
    write(join(repo, 'README.md'), 'docs\n');
    write(join(repo, '.ENV.local'), 'private-only\n');
    write(join(repo, 'yarn.lock'), 'mechanical-only\n');
    const read = () => client.call('change.get', { threadId, source: 'uncommitted' });
    const initial = await read();
    assert.equal(initial.guide?.model, undefined);
    assert.deepEqual(initial.guide?.steps.map(s => s.category), ['source', 'source', 'doc', 'mechanical']);
    assert.equal(initial.guide?.steps.find(s => initial.pkg.diff[s.index]!.path === 'src/a.js')?.line, -1);
    const generate = () => client.call('change.guide', { threadId, source: 'uncommitted', model: 'fixture', language: 'zh', expectedHash: initial.hash });
    await assert.rejects(generate(), /配置/);
    process.env.MARINA_GUIDE_MODEL = 'fixture';
    assert.equal((await read()).guide?.model, 'fixture');
    assert.equal(requests.length, 0);
    const { steps } = await generate();
    assert.equal(steps.length, 4);
    assert.equal(steps[0]?.line, 1);
    assert.equal(steps[0]?.focus, '核对调用方');
    assert.equal(steps.filter(s => s.explanation).length, 1);
    assert.equal(steps.at(-1)?.category, 'mechanical');
    assert.doesNotMatch(requests[0]!, /private-only|mechanical-only|ENV.local|ghp_|yarn.lock/);
    assert.match(requests[0]!, /已抹掉的令牌/);
    mode = 'invalid';
    await assert.rejects(generate(), /有效导览/);
    mode = 'redirect';
    await assert.rejects(generate(), /有效导览/);
    mode = 'stale';
    await assert.rejects(generate(), /差异已变化/);
    await assert.rejects(generate(), /差异已变化/);
    assert.equal(requests.length, 4);
  } finally {
    if (saved.model === undefined) delete process.env.MARINA_GUIDE_MODEL;
    else process.env.MARINA_GUIDE_MODEL = saved.model;
    if (saved.port === undefined) delete process.env.MARINA_GUIDE_PORT;
    else process.env.MARINA_GUIDE_PORT = saved.port;
    server.close();
    await close();
  }
});

it('FR-REV-04 说明只使用本回合的助手文本，排除工具和用户消息，不带到其他范围', async () => {
  const { app, repo, threadId, client, close } = await fixture();
  const start = () => client.call('thread.send', { threadId, text: 'hang' });
  const finish = () => app.orchestrator.recordProviderEvent(threadId, { type: 'turn.ended', reason: 'completed' });
  const reply = (text: string) => app.orchestrator.recordProviderEvent(threadId, { type: 'text.delta', text });
  try {
    await start();
    reply(' previous');
    finish();
    await start();
    write(join(repo, 'src/a.js'), 'new code\n');
    write(join(repo, 'README.md'), 'docs\n');
    reply(' changed src/');
    app.orchestrator.recordProviderEvent(threadId, { type: 'tool.call', callId: 'tool', name: 'read', summary: 'README.md', input: '{}' });
    reply('a.js ghp_12345678901234567890');
    finish();
    const snapshot = await client.call('change.get', { threadId, source: 'turn' });
    assert.equal(snapshot.pkg.agentNotes, 'hang changed src/a.js [已抹掉的令牌]');
    assert.equal(snapshot.pkg.diff.length, 2);
    assert.equal((await client.call('change.get', { threadId, source: 'uncommitted' })).pkg.agentNotes, '');
    await start();
    reply('very long '.repeat(3400));
    finish();
    assert.equal((await client.call('change.get', { threadId, source: 'turn' })).pkg.agentNotes, '');
  } finally { await close(); }
});
