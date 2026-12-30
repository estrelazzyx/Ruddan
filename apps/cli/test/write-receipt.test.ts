import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { run } from '../src/main.ts';

it('FR-RMT-16 本机已收到写操作，回执断开或缺失时只查状态，不自动重发', async t => {
  const home = mkdtempSync(join(tmpdir(), 'marina-cli-receipt-'));
  const writes: string[] = [];
  const server = createServer(async (request, response) => {
    assert.equal(request.url, '/api/rpc');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { method } = JSON.parse(Buffer.concat(chunks).toString());
    if (method === 'thread.list') {
      response.end(JSON.stringify({ result: { threads: [{ id: 'test-thread' }] } }));
      return;
    }
    writes.push(method);
    if (method === 'delegation.create') {
      response.destroy();
      return;
    }
    switch (writes.length) {
      case 1: response.destroy(); break;
      case 2: response.end('{"result":'); break;
      case 3: response.end('{}'); break;
      default: response.end(JSON.stringify({ error: { code: 'conflict', message: '回合已变化' } }));
    }
  });
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  for (let i = 1; i <= 4; i++) {
    const out: string[] = [];
    const code = await run(['checkpoint', 'retry', 'test', '--turn', '1', '--json'],
      { out: line => out.push(line), err: line => assert.fail(line) },
      { MARINA_HOME: home, MARINA_URL: 'http://127.0.0.1:' + addr.port + '/', HOME: home });
    assert.equal(writes.length, i);
    assert.equal(writes[i - 1], 'checkpoint.retry');
    assert.equal(out.length, 1);
    const result = JSON.parse(out[0]!);
    assert.equal(code, 1);
    assert.equal(result.error.code, i === 4 ? 'conflict' : 'outcome_unknown');
    assert.match(result.next.join(' '), /ruddan checkpoint list test-thread/);
  }

  const out: string[] = [];
  const code = await run(['delegate', 'create', 'test', '只发一次', '--agent', 'codex', '--json', '--idempotency-key', 'same-job'],
    { out: line => out.push(line), err: line => assert.fail(line) },
    { MARINA_HOME: home, MARINA_URL: 'http://127.0.0.1:' + addr.port + '/', HOME: home });
  assert.equal(code, 1);
  assert.equal(out.length, 1);
  const receipt = JSON.parse(out[0]!);
  assert.equal(receipt.error.code, 'outcome_unknown');
  assert.match(receipt.next.join(' '), /same-job.*ruddan delegate list test-thread/);
  assert.deepEqual(writes.slice(4), ['delegation.create']);
});
