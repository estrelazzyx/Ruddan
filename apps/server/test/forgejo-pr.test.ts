import { it } from 'node:test';
import assert from 'node:assert/strict';
import { openPr } from '../src/forge.ts';
import { publishingForge } from '../src/forgejo-pr.ts';
import { readPr, target } from '../src/pr-status.ts';

const repo = 'https://codeberg.org/owner/repo';
const draft = { title: 'update', body: 'demo', base: 'main' };
const pr = { id: '42', url: repo + '/pulls/42', title: draft.title, state: 'open', checks: 'unknown', hasConflicts: null } as const;
const head = '2'.repeat(40);
const token = async () => 'fixture-key';
const info = { number: 42, state: 'open', head: { sha: head }, base: { ref: 'main' }, mergeable: true };

it('Forgejo Codeberg 只向固定 API 创建，返回页面链接不能替换主机，禁止合并与路径穿越', async () => {
  const forge = publishingForge('git@codeberg.org:owner/repo.git');
  const result = await openPr(forge, 'work', draft, await token(), async (url, opts) => {
    assert.equal(url, 'https://codeberg.org/api/v1/repos/owner/repo/pulls');
    assert.equal(opts?.redirect, 'error');
    assert.equal(new Headers(opts?.headers).get('Authorization'), 'token fixture-key');
    assert.doesNotMatch(String(opts?.body), /fixture-key/);
    return Response.json({ number: 42, html_url: 'https://unexpected.invalid' });
  });
  assert.deepEqual(result, pr);
  assert.throws(() => target(result), { code: 'unsupported' });
  await assert.rejects(openPr(forge, 'work', draft, await token(), async () => new Response('fixture-key', { status: 409 })),
    (e: Error) => e.message.includes('409') && !e.message.includes('fixture-key'));
  for (const url of ['https://sub.codeberg.org/a/b', 'https://codeberg.org/a/%2e%2e', 'https://codeberg.org/a/b/c',
    'https://codeberg.org/../repo', 'https://codeberg.org/a//repo']) {
    await assert.rejects(openPr(publishingForge(url), 'work', draft, 'test', async () => assert.fail()), { code: 'unsupported' });
  }
  for (const url of [repo + '/pulls/21', repo + '/pull/42', repo + '/pulls/42?x', 'https://user@codeberg.org/owner/repo/pulls/42']) {
    let credentials = 0;
    await assert.rejects(readPr({ ...pr, url }, async () => assert.fail(), async () => { credentials++; return 'test'; }));
    assert.equal(credentials, 0);
  }
});

it('Forgejo 检查不混用其他提交，截断评审与拒绝读取时保留部分数据', async () => {
  let requests = 0;
  const result = await readPr(pr, async endpoint => {
    const path = new URL(endpoint).pathname;
    if (path.endsWith('/pulls/42')) return Response.json(info);
    if (path.endsWith('/status')) return Response.json({ sha: 'a'.repeat(40), statuses: [{ status: 'success', context: 'old' }] });
    if (path.endsWith('/reviews')) return Response.json(Array.from({ length: 12 }, (_,i) => ({ id: i + 1, state: 'COMMENT', comments_count: 1 })));
    if (path.includes('/reviews/')) {
      requests++;
      return Response.json([{ body: path, user: { login: 'reviewer' } }]);
    }
    return new Response('fixture-key', { status: 403 });
  }, token);
  assert.equal(requests, 8);
  assert.equal(result.checks, 'unknown');
  assert.deepEqual(result.snapshot?.checks, []);
  assert.equal(result.snapshot?.comments.length, 8);
  assert.ok(result.snapshot?.comments.some(note => note.body.includes('/reviews/12/')));
  assert.deepEqual(result.snapshot?.incomplete.sort(), ['checks', 'comments']);
  assert.doesNotMatch(JSON.stringify(result), /fixture-key/);
});

it('Forgejo 合并与关闭状态独立，空检查不伪造成功，评审分页按总数且有上限', async () => {
  for (const merged of [false, true]) {
    let pages = 0;
    const result = await readPr(pr, async endpoint => {
      const url = new URL(endpoint);
      if (url.pathname.endsWith('/pulls/42')) return Response.json({ ...info, merged, state: 'closed' });
      if (url.pathname.endsWith('/status')) return Response.json({ state: 'pending', sha: '', statuses: [] });
      if (url.pathname.endsWith('/reviews')) {
        pages++;
        assert.equal(url.searchParams.get('page'), String(pages));
        return Response.json([{ id: pages, state: 'APPROVED', body: 'review' }], { headers: { 'X-Total-Count': '5' } });
      }
      return Response.json([]);
    }, token);
    assert.equal(result.state, merged ? 'merged' : 'closed');
    assert.equal(pages, 3);
    assert.equal(result.checks, 'none');
    assert.deepEqual(result.snapshot?.incomplete, ['comments']);
    assert.equal(result.snapshot?.reviewIds, undefined);
  }
});
