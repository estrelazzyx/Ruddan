/**
 * 访客链接的握手（FR-RMT-07、10）：换票据、交票据、以第二次 hello 为准；本机端口不走握手；
 * 链接失效时给出明确的原因而不是一直重试。
 * 运行：node --test apps/web/src/lib/（通配写在引号里会被 shell 原样交给 node，由它自己展开）
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMemoryLink, PortError, createRpcClient, type CloseReason, type RpcClient, type WireTransport } from '@marina/client-runtime';
import type { ServerHello, SessionInfo } from '@marina/contracts';
import { FatalHandshakeError, guestAuthenticate, isDeadLink } from './guest-auth.ts';

const TOKEN = 'S7Pb4WGKmMAFepMgyh02J6Rso_2bo4gNAbgXyZICw4U';
const SESSION: SessionInfo = {
  id: 'guest-1',
  kind: 'guest',
  deviceId: null,
  scopes: ['thread:read'],
  guestThreadId: 'thr-1',
  createdAt: 1,
  lastActiveAt: 1,
  idleExpiresAt: 2,
  revokedAt: null,
};

const hello = (patch: Partial<ServerHello> = {}): ServerHello => ({
  protocol: 1,
  version: '0.0.1',
  environmentId: 'env-1',
  name: '书房的 Mac',
  scopes: [],
  sessionId: null,
  implemented: ['env.describe', 'session.ticket', 'session.open', 'thread.list'],
  ...patch,
});

interface Harness {
  context: { rpc: RpcClient; transport: WireTransport; closed: Promise<CloseReason | null> };
  first: ServerHello;
  requests: { method: string; params: unknown }[];
}

/**
 * 假的远程网关：和真的一样，连接一建立就把第一次 hello 发出去（早于客户端登记处理器）。
 * secondBeforeResponse 让第二次 hello 抢在 session.open 的响应之前到；replayFirst 让第一次 hello
 * 被重放一次，看得出握手是不是按会话标识认第二次 hello。
 */
async function harness(options: { first?: ServerHello; ticket?: 'ok' | 'invalid_token'; secondBeforeResponse?: boolean; replayFirst?: boolean } = {}): Promise<Harness> {
  const first = options.first ?? hello();
  const link = createMemoryLink();
  await link.client.open();
  await link.server.open();
  const rpc = createRpcClient({ transport: link.client });
  link.client.onFrame((frame) => rpc.handleFrame(frame));
  let abandon: (reason: CloseReason | null) => void = () => undefined;
  const closed = new Promise<CloseReason | null>((resolve) => { abandon = resolve; });
  link.client.onClose(abandon);

  const requests: Harness['requests'] = [];
  link.server.onFrame((frame) => {
    const message = JSON.parse(frame) as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof message.id !== 'number' || typeof message.method !== 'string') return;
    const id = message.id;
    const method = message.method;
    const params = message.params;
    requests.push({ method, params });
    const respond = (value: unknown): void => link.server.send(JSON.stringify(value));
    if (method === 'session.ticket') {
      if (options.ticket === 'invalid_token') respond({ id, error: { code: 'unauthorized', message: '会话已被吊销' } });
      else respond({ id, result: { ticket: 'ticket-1', expiresAt: 99 } });
      return;
    }
    if (method === 'session.open') {
      const second = { method: 'hello', params: hello({ sessionId: SESSION.id, scopes: ['thread:read'] }) };
      if (options.secondBeforeResponse) link.server.send(JSON.stringify(second));
      if (options.replayFirst) link.server.send(JSON.stringify({ method: 'hello', params: first }));
      respond({ id, result: { session: SESSION } });
      if (!options.secondBeforeResponse) link.server.send(JSON.stringify(second));
      return;
    }
    respond({ id, error: { code: 'method_not_found', message: `假网关不认识：${method}` } });
  });
  link.server.send(JSON.stringify({ method: 'hello', params: first }));
  return { context: { rpc, transport: link.client, closed }, first, requests };
}

describe('访客链接的握手', () => {
  for (const secondBeforeResponse of [false, true]) {
    it(`换票据、交票据，以第二次 hello 为准（第二次 hello 在响应${secondBeforeResponse ? '之前' : '之后'}到达）`, async () => {
      const h = await harness({ secondBeforeResponse });
      const result = await guestAuthenticate(TOKEN)(h.context, h.first);
      assert.equal(result.hello.sessionId, SESSION.id);
      assert.deepEqual(result.hello.scopes, ['thread:read'], '作用域是交接之后那一次 hello 里的');
      assert.deepEqual(result.session, SESSION);
      assert.deepEqual(h.requests, [
        { method: 'session.ticket', params: { token: TOKEN } },
        { method: 'session.open', params: { ticket: 'ticket-1' } },
      ], '长效令牌只用来换票据，交给这条连接的是一次性票据');
    });
  }

  it('第一次 hello 被重放时不会被当成交接后的那一次', async () => {
    const h = await harness({ replayFirst: true });
    const result = await guestAuthenticate(TOKEN)(h.context, h.first);
    assert.equal(result.hello.sessionId, SESSION.id);
  });

  it('这个端口不走握手（本机端口）：按第一次 hello 工作，一个凭据都不发', async () => {
    const first = hello({ scopes: ['env:read', 'thread:read'], implemented: ['env.describe', 'thread.list', 'session.open'] });
    const h = await harness({ first });
    const result = await guestAuthenticate(TOKEN)(h.context, first);
    assert.equal(result.hello, first);
    assert.equal(result.session, null);
    assert.deepEqual(h.requests, []);
  });

  it('令牌被拒（链接已被关闭）：明确说这条链接失效，带上服务端的原因', async () => {
    const h = await harness({ ticket: 'invalid_token' });
    await assert.rejects(guestAuthenticate(TOKEN)(h.context, h.first), (error: unknown) => {
      assert.ok(error instanceof FatalHandshakeError);
      assert.equal(error.code, 'unauthorized');
      return true;
    });
  });

  it('回答不符合约定：握手失败，并说明是约定的问题', async () => {
    const link = createMemoryLink();
    await link.client.open();
    await link.server.open();
    const rpc = createRpcClient({ transport: link.client });
    link.client.onFrame((frame) => rpc.handleFrame(frame));
    let abandon: (reason: CloseReason | null) => void = () => undefined;
    const closed = new Promise<CloseReason | null>((resolve) => { abandon = resolve; });
    link.client.onClose(abandon);
    link.server.onFrame((frame) => {
      const message = JSON.parse(frame) as { id?: unknown };
      if (typeof message.id === 'number') link.server.send(JSON.stringify({ id: message.id, result: { ticket: 42 } }));
    });
    const first = hello();
    link.server.send(JSON.stringify({ method: 'hello', params: first }));
    await assert.rejects(guestAuthenticate(TOKEN)({ rpc, transport: link.client, closed }, first), FatalHandshakeError);
  });
});

describe('判断“这条链接已经不能再用”', () => {
  it('服务端明确说凭据不能再用才算', () => {
    assert.equal(isDeadLink(new PortError('remote', '令牌不正确', 'unauthorized')), true);
    assert.equal(isDeadLink(new PortError('remote', '会话已被吊销', 'unauthorized')), true);
    assert.equal(isDeadLink(new PortError('remote', '这条会话不允许在当前通道上使用', 'transport_downgrade')), true);
    assert.equal(isDeadLink(new PortError('remote', '失败次数太多，请稍后再试', 'too_many_attempts')), false, '稍后再试可能就好了，不算失效');
    assert.equal(isDeadLink(new PortError('remote', '不存在', 'not_found')), false);
    assert.equal(isDeadLink(new PortError('offline', '连接在握手完成之前断开', null)), false);
    assert.equal(isDeadLink(new Error('invalid_token')), false);
    assert.equal(isDeadLink(null), false);
  });
});
