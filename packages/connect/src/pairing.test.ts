import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { METHOD_META, type DeviceInfo } from '@marina/contracts';
import { buildPairingLink, formatPairingCode } from '@marina/remote-auth';
import {
  claimDevice,
  ConnectError,
  openPreAuth,
  pairDevice,
  pairingCodeOf,
  PRE_AUTH_METHODS,
  requestTicket,
} from './index.ts';
import { startFakeGateway, type FakeGateway } from './testing.ts';

const gateways: FakeGateway[] = [];
after(async () => {
  for (const gateway of gateways) await gateway.close();
});
const gateway = async (options: Parameters<typeof startFakeGateway>[0] = {}): Promise<FakeGateway> => {
  const created = await startFakeGateway(options);
  gateways.push(created);
  return created;
};

const rejected = (code: ConnectError['code'], permanent: boolean) => (error: unknown): boolean => {
  assert.ok(error instanceof ConnectError, `应当是 ConnectError，实际是 ${String(error)}`);
  assert.equal(error.code, code);
  assert.equal(error.permanent, permanent);
  return true;
};

describe('配对的客户端这一半（FR-RMT-04、07、12、18）', () => {
  it('握手之前要调的方法都在契约的方法表里，鉴权级别都是 bootstrap；env.describe 是 public', () => {
    for (const method of [...PRE_AUTH_METHODS, 'env.describe']) {
      assert.ok(Object.hasOwn(METHOD_META, method), method);
      assert.equal(METHOD_META[method as keyof typeof METHOD_META].access, method === 'env.describe' ? 'public' : 'bootstrap', method);
    }
  });

  it('兑换配对码：先核对环境，再发配对码；拿到令牌与会话，私钥不离开本机', async () => {
    const server = await gateway();
    const { code } = server.createCode();
    const outcome = await pairDevice({ url: server.url, code, deviceName: '我的手机' });
    assert.ok(outcome.status === 'paired');
    assert.equal(outcome.credential.environmentId, 'env-fake');
    assert.equal(outcome.credential.deviceName, '我的手机');
    assert.equal(outcome.credential.deviceId, outcome.device.id);
    assert.equal(outcome.credential.sessionId, outcome.session.id);
    assert.equal(outcome.credential.minTransport, 'loopback', '明文通道上配对的');
    assert.equal(outcome.device.name, '我的手机');
    assert.equal(outcome.device.state, 'active');
    assert.ok(outcome.credential.token.length >= 32, '拿到了长效令牌');
    // 请求的先后：先读环境描述，再兑换。
    assert.deepEqual(server.requests.map((request) => request.method), ['env.describe', 'env.pair.redeem']);
    const redeem = server.requests[1]?.params as { code: string; device: { name: string; publicKey: string } };
    assert.equal(redeem.code, code);
    assert.equal(redeem.device.name, '我的手机');
    assert.equal(redeem.device.publicKey, outcome.credential.publicKey);
    // 私钥没有离开本机：不出现在发出去的任何东西里。
    assert.equal(JSON.stringify(server.requests).includes(outcome.credential.privateKey), false);
  });

  it('配对码可以敲小写、带空格，或者直接贴整个配对链接', async () => {
    const server = await gateway();
    const { code } = server.createCode();
    assert.equal(pairingCodeOf(`  ${formatPairingCode(code).toLowerCase()} `), code);
    assert.equal(pairingCodeOf(buildPairingLink('https://192.168.1.8:47100/', code)), code, '链接里的配对码只在片段里');
    const outcome = await pairDevice({ url: server.url, code: buildPairingLink('https://192.168.1.8:47100/', code) });
    assert.ok(outcome.status === 'paired');
  });

  it('经 wss 配对（服务端看得到 TLS）：凭据记住「之后不走更弱的通道」', async () => {
    const server = await gateway({ facts: { loopback: false, tls: true } });
    const { code } = server.createCode();
    // 地址是不是 wss 在这里不重要：最低通道的要求以服务端看套接字得到的结论为准。
    const outcome = await pairDevice({ url: server.url, code });
    assert.ok(outcome.status === 'paired');
    assert.equal(outcome.credential.minTransport, 'tls');
    assert.equal(outcome.device.minTransport, 'tls');
  });

  it('配对码不对：pairing_rejected，重试没有用；错误信息里没有配对码', async () => {
    const server = await gateway();
    await assert.rejects(
      pairDevice({ url: server.url, code: 'AAAA-BBBB-CCCC' }),
      (error: unknown) => {
        rejected('pairing_rejected', true)(error);
        assert.equal((error as Error).message.includes('AAAA'), false);
        return true;
      },
    );
    await assert.rejects(pairDevice({ url: server.url, code: 'ab' }), rejected('pairing_rejected', true));
  });

  it('对方不是预期的环境：核对就停，配对码没有发出去', async () => {
    const server = await gateway({ environmentId: 'env-1' });
    const { code } = server.createCode();
    await assert.rejects(pairDevice({ url: server.url, code, expectedEnvironmentId: 'env-home' }), rejected('wrong_environment', true));
    assert.deepEqual(server.requests.map((request) => request.method), ['env.describe']);
  });

  it('要审批：只拿到认领凭据；批准之前是 waiting，批准之后换到令牌，用的还是同一把设备密钥', async () => {
    const server = await gateway({ requireApproval: true });
    const { code } = server.createCode();
    const first = await pairDevice({ url: server.url, code, deviceName: '新手机' });
    assert.ok(first.status === 'pending');
    assert.equal(first.device.state, 'pending');
    assert.equal('token' in first, false);
    assert.ok(first.pending.pendingToken.length >= 32);

    const waiting = await claimDevice(first.pending, { url: server.url, deviceName: '新手机' });
    assert.deepEqual(waiting, { status: 'waiting' });

    assert.equal(server.approvePending(), 1);
    const claimed = await claimDevice(first.pending, { url: server.url });
    assert.ok(claimed.status === 'paired');
    assert.equal(claimed.credential.privateKey, first.pending.privateKey);
    assert.equal(claimed.credential.deviceName, '新手机', '认领时不用再报一遍设备名：兑换时说过的记在认领凭据旁边');
    const stored = server.auth.listDevices()[0] as DeviceInfo;
    assert.equal(Object.hasOwn(stored, 'publicKey'), false, '线上的设备视图里没有公钥');
    assert.equal(claimed.device.state, 'active');

    // 认领凭据是一次性的：再认领一次被拒。
    await assert.rejects(claimDevice(first.pending, { url: server.url }), rejected('pairing_rejected', true));
  });

  it('换票据：设备证明按对方的时间签名，所以对方时钟差一分半也认；不校准就被拒，但不用重新配对', async () => {
    const skew = 90_000;
    const server = await gateway({ now: () => Date.now() + skew });
    const { code } = server.createCode();
    const outcome = await pairDevice({ url: server.url, code });
    assert.ok(outcome.status === 'paired');
    const session = await openPreAuth(server.url);
    try {
      const verified = await session.describe({ expectedEnvironmentId: 'env-fake' });
      assert.ok(verified.ok);
      assert.ok(Math.abs(verified.skewMs - skew) < 2_000);
      const ticket = await requestTicket(session.rpc, outcome.credential, { skewMs: verified.skewMs });
      assert.ok(ticket.ticket.length >= 16);
      assert.ok(ticket.expiresAt > Date.now() + skew - 2_000, '有效期按对方的时间算');

      await assert.rejects(requestTicket(session.rpc, outcome.credential, { skewMs: 0 }), rejected('session_rejected', false));
    } finally {
      session.close();
    }
  });

  it('吊销之后：换票据被拒，并且说明要重新配对；错误信息里没有令牌', async () => {
    const server = await gateway();
    const { code } = server.createCode();
    const outcome = await pairDevice({ url: server.url, code });
    assert.ok(outcome.status === 'paired');
    server.auth.revokeAll();
    const session = await openPreAuth(server.url);
    try {
      await assert.rejects(
        requestTicket(session.rpc, outcome.credential),
        (error: unknown) => {
          rejected('session_rejected', true)(error);
          assert.equal((error as Error).message.includes(outcome.credential.token), false);
          return true;
        },
      );
    } finally {
      session.close();
    }
  });
});
