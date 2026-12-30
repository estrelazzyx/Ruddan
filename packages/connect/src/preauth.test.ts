import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { ConnectError, openPreAuth, probeEnvironment } from './index.ts';
import { realWait, startFakeGateway, type FakeGateway } from './testing.ts';

const gateways: FakeGateway[] = [];
after(async () => {
  for (const gateway of gateways) await gateway.close();
});
const gateway = async (options: Parameters<typeof startFakeGateway>[0] = {}): Promise<FakeGateway> => {
  const created = await startFakeGateway(options);
  gateways.push(created);
  return created;
};

const codeIs = (code: ConnectError['code'], permanent: boolean) => (error: unknown): boolean => {
  assert.ok(error instanceof ConnectError, `应当是 ConnectError，实际是 ${String(error)}`);
  assert.equal(error.code, code);
  assert.equal(error.permanent, permanent);
  return true;
};

describe('握手之前的那一段连接：读环境描述', () => {
  it('探测：读完就关，只发了 env.describe；拿到的是未鉴权的 hello', async () => {
    const server = await gateway({ environmentId: 'env-1', name: '工作用的 Mac' });
    const result = await probeEnvironment(server.url, { expectedEnvironmentId: 'env-1' });
    assert.equal(result.descriptor.ok, true);
    assert.ok(result.descriptor.ok);
    assert.equal(result.descriptor.descriptor.name, '工作用的 Mac');
    assert.equal(result.hello.sessionId, null);
    assert.deepEqual(result.hello.scopes, []);
    assert.deepEqual(server.requests.map((request) => request.method), ['env.describe']);
    await realWait();
    assert.equal(server.helloCount(), 1, '只连过一次');
  });

  it('对方不是预期的环境：如实报出来，不通过', async () => {
    const server = await gateway({ environmentId: 'env-1' });
    const result = await probeEnvironment(server.url, { expectedEnvironmentId: 'env-home' });
    assert.equal(result.descriptor.ok, false);
    assert.ok(!result.descriptor.ok);
    assert.equal(result.descriptor.problem, 'wrong_environment');
  });

  it('连不上：unreachable，不是永久的（对方可能只是没开机）', async () => {
    await assert.rejects(probeEnvironment('ws://127.0.0.1:1/rpc', { openTimeoutMs: 3_000 }), codeIs('unreachable', false));
  });

  it('对方不是 Ruddan（一个普通的 HTTP 服务）：等不到 hello，提示检查端口', async () => {
    const plain = createServer((_request, response) => {
      response.end('ok');
    });
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
    const { port } = plain.address() as AddressInfo;
    try {
      await assert.rejects(probeEnvironment(`ws://127.0.0.1:${port}/rpc`, { timeoutMs: 300, openTimeoutMs: 1_000 }), (error: unknown) => {
        codeIs('unreachable', false)(error);
        assert.match((error as Error).message, /没有接受连接.*远程网关/);
        return true;
      });
    } finally {
      plain.close();
    }
  });

  it('线协议版本不一致：protocol_mismatch，重试没有用', async () => {
    const server = await gateway({ protocol: 2 });
    await assert.rejects(probeEnvironment(server.url), codeIs('protocol_mismatch', true));
  });

  it('env.describe 的回答不符合约定：bad_descriptor，不往下走', async () => {
    const server = await gateway({ describeOverride: { hello: 'world' } });
    await assert.rejects(probeEnvironment(server.url), codeIs('bad_descriptor', true));
  });

  it('openPreAuth：用过要关；关了之后再发请求立刻失败，不会挂住', async () => {
    const server = await gateway();
    const session = await openPreAuth(server.url);
    assert.equal(session.hello.environmentId, 'env-fake');
    session.close();
    await assert.rejects(session.rpc.request('env.describe', undefined, 'read'));
    // 同一个地址可以再开一条。
    const again = await openPreAuth(server.url);
    again.close();
  });
});
