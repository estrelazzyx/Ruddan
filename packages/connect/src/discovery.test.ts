import assert from 'node:assert/strict';
import { createSocket, type Socket } from 'node:dgram';
import { afterEach, describe, it } from 'node:test';
import { createFakeClock } from '@marina/client-runtime';
import {
  broadcastAddresses,
  createBeaconBroadcaster,
  createBeaconListener,
  decodeBeacon,
  DISCOVERY_PORT,
  encodeBeacon,
  MAX_BEACON_BYTES,
  MAX_DISCOVERED_ENTRIES,
  MIN_EMIT_INTERVAL_MS,
  routeForDiscovered,
  type BeaconBroadcaster,
  type BeaconListener,
} from './index.ts';
import { startFakeGateway, until } from './testing.ts';

const content = { environmentId: 'env-1', name: '工作用的 Mac', port: 47101, protocol: 1 };
const broadcasters: BeaconBroadcaster[] = [];
const listeners: BeaconListener[] = [];
const raw: Socket[] = [];
afterEach(async () => {
  for (const broadcaster of broadcasters.splice(0)) broadcaster.stop();
  for (const listener of listeners.splice(0)) await listener.stop();
  for (const socket of raw.splice(0)) {
    try {
      socket.close();
    } catch {
      // 已经关了。
    }
  }
});

/** 测试里的套接字一律只绑回环：不去碰真实的网卡，也不会弹出系统的防火墙提示。 */
const LOOPBACK = '127.0.0.1';

/** 监听在系统随便分配的端口上，把端口号告诉广播的那一侧：测试不去碰约定的 47110。 */
async function listenOnEphemeralPort(options: Parameters<typeof createBeaconListener>[0] = {}) {
  const listener = createBeaconListener({ ...options, port: 0, localAddress: LOOPBACK });
  listeners.push(listener);
  await listener.start();
  const port = listener.port();
  assert.ok(port !== null && port > 0);
  return { listener, port };
}

/** 用一个原始的 UDP 套接字往监听的那一侧发一封，像一个不相干的程序那样。 */
function rawSender(port: number): (text: string) => void {
  return (text: string): void => {
    const socket = createSocket('udp4');
    raw.push(socket);
    // 对面已经不听了的时候，发出去的这一封会招来一个「端口不可达」的错误；这里不关心。
    socket.on('error', () => {});
    socket.send(Buffer.from(text, 'utf8'), port, LOOPBACK);
  };
}

describe('局域网发现：信里没有秘密，也什么都不信', () => {
  it('编码与解码是逆运算；格式、字段、长度有任何不对都当没收到', () => {
    const text = encodeBeacon(content);
    assert.deepEqual(decodeBeacon(text), { magic: 'marina-env', v: 1, ...content });
    assert.ok(text.length < 200);
    assert.equal(text.includes('token'), false);
    for (const bad of ['', 'not json', 'x'.repeat(MAX_BEACON_BYTES + 1), JSON.stringify({ magic: 'other', v: 1 }), JSON.stringify({ magic: 'marina-env', v: 2, ...content })]) {
      assert.equal(decodeBeacon(bad), null, bad.slice(0, 40));
    }
    for (const patch of [{ environmentId: '' }, { environmentId: 'e'.repeat(129) }, { name: 'n'.repeat(65) }, { port: 0 }, { port: 70_000 }, { protocol: 0 }]) {
      assert.equal(decodeBeacon(JSON.stringify({ magic: 'marina-env', v: 1, ...content, ...patch })), null, JSON.stringify(patch));
    }
  });

  it('每块 IPv4 网卡的广播地址；回环、IPv6、/32 不算', () => {
    const info = (address: string, netmask: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false) => ({ address, netmask, family, internal, mac: '00:00:00:00:00:00', cidr: '', scopeid: 0 });
    const addresses = broadcastAddresses({
      lo0: [info('127.0.0.1', '255.0.0.0', 'IPv4', true)],
      en0: [info('192.168.1.10', '255.255.255.0'), info('fe80::1', 'ffff:ffff:ffff:ffff::', 'IPv6')],
      utun5: [info('10.0.0.2', '255.255.255.255'), info('fd7a:115c:a1e0::1', 'ffff:ffff:ffff:ffff::', 'IPv6')],
      bridge: [info('169.254.7.7', '255.255.0.0')],
      en1: [info('192.168.1.11', '255.255.255.0')],
    });
    assert.deepEqual(addresses, ['192.168.1.255', '169.254.255.255']);
  });

  it('经真实的 UDP（回环）：广播的一侧发，听的一侧收得到；带着地址，能拼出候选路由', async () => {
    const { listener, port } = await listenOnEphemeralPort({ ttlMs: 400 });
    const broadcaster = createBeaconBroadcaster(content, { port, broadcastAddresses: [LOOPBACK], localAddress: LOOPBACK, intervalMs: 20 });
    broadcasters.push(broadcaster);
    await broadcaster.start();
    assert.equal(await until(() => listener.list().length === 1), true);
    const found = listener.list()[0];
    assert.ok(found !== undefined);
    assert.equal(found.environmentId, 'env-1');
    assert.equal(found.name, '工作用的 Mac');
    assert.equal(found.port, 47101);
    assert.equal(found.address, '127.0.0.1');
    assert.deepEqual(routeForDiscovered(found), { address: '127.0.0.1:47101', kind: 'lan' });
    // 停播之后过了保留时间就消失。
    broadcaster.stop();
    broadcasters.length = 0;
    assert.equal(await until(() => listener.list().length === 0, 3_000), true);
  });

  it('自己的信不列进来；乱发的数据不认；名字再长也只是一段文字', async () => {
    const { listener, port } = await listenOnEphemeralPort({ selfId: 'env-self', ttlMs: 2_000 });
    const send = rawSender(port);
    send(encodeBeacon({ ...content, environmentId: 'env-self' }));
    send('GET / HTTP/1.1');
    send(JSON.stringify({ magic: 'marina-env', v: 1, environmentId: '<script>alert(1)</script>', name: 'n'.repeat(65), port: 1, protocol: 1 }));
    send(encodeBeacon({ ...content, environmentId: 'env-other', name: '别信这个名字' }));
    assert.equal(await until(() => listener.list().length === 1), true);
    const found = listener.list()[0];
    assert.equal(found?.environmentId, 'env-other');
    assert.equal(found?.name, '别信这个名字', '名字原样给界面，由界面按纯文本显示');
    assert.equal(listener.list().some((item) => item.environmentId === 'env-self'), false);
    assert.equal(listener.lastError(), null);
  });

  it('约定的发现端口只有一个：47110，不与远程网关的 47101 冲突；上限与合并间隔的默认值是固定的', () => {
    assert.equal(DISCOVERY_PORT, 47110);
    assert.equal(MAX_DISCOVERED_ENTRIES, 128);
    assert.equal(MIN_EMIT_INTERVAL_MS, 250);
  });

  it('UDP 谁都能发，所以列表有上限：满了之后新来的不收并如实说满了，已经列着的照常刷新；过期的清掉之后又腾出位置', async () => {
    let wall = 10_000;
    const { listener, port } = await listenOnEphemeralPort({ maxEntries: 3, ttlMs: 400, now: () => wall });
    const send = rawSender(port);
    for (const id of ['a', 'b', 'c', 'd', 'e']) send(encodeBeacon({ ...content, environmentId: id }));
    assert.equal(await until(() => listener.list().length === 3), true);
    // 后两封紧跟在后头：多等一小会儿，确认它们确实被挡在外面。
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(listener.list().length, 3, '第四、第五个没有列进来');
    assert.equal(listener.isFull(), true);
    assert.equal(listener.lastError(), null);

    // 已经列着的不受影响：再收到还是照常刷新。
    const kept = listener.list().map((item) => item.environmentId);
    assert.equal(kept.length, 3);
    const first = kept[0];
    assert.ok(first !== undefined);
    wall += 1;
    send(encodeBeacon({ ...content, environmentId: first }));
    assert.equal(await until(() => listener.list().find((item) => item.environmentId === first)?.lastSeenAt === wall), true);
    assert.deepEqual(
      listener.list().map((item) => item.environmentId).sort(),
      [...kept].sort(),
    );

    // 过了保留时间都被清掉，位置腾出来，新来的又能列进来。
    wall += 1_000;
    assert.equal(await until(() => listener.list().length === 0, 3_000), true);
    assert.equal(listener.isFull(), false);
    send(encodeBeacon({ ...content, environmentId: 'd' }));
    assert.equal(await until(() => listener.list().length === 1), true);
    assert.equal(listener.list()[0]?.environmentId, 'd');
  });

  it('只有列表真的变了才通知界面；连着来的变化合并成一次；同一个环境又发了一遍不算变', async () => {
    let wall = 5_000;
    const clock = createFakeClock();
    const listener = createBeaconListener({
      port: 0,
      ttlMs: 600,
      localAddress: LOOPBACK,
      minEmitIntervalMs: 100,
      now: () => wall,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    listeners.push(listener);
    await listener.start();
    const port = listener.port();
    assert.ok(port !== null);
    const send = rawSender(port);
    const seen: number[] = [];
    listener.onChange((list) => seen.push(list.length));

    send(encodeBeacon({ ...content, environmentId: 'a' }));
    send(encodeBeacon({ ...content, environmentId: 'b' }));
    send(encodeBeacon({ ...content, environmentId: 'c' }));
    assert.equal(await until(() => listener.list().length === 3), true);
    // 第一封立刻通知了一次；后两封被合并，等到下一拍。
    assert.deepEqual(seen, [1]);
    await clock.advance(100);
    assert.deepEqual(seen, [1, 3]);
    // 没有新的变化就不再通知。
    await clock.advance(1_000);
    assert.deepEqual(seen, [1, 3]);

    // 同一个环境又发了一遍：只刷新时间，不算变。
    wall += 50;
    send(encodeBeacon({ ...content, environmentId: 'a' }));
    assert.equal(await until(() => listener.list().find((item) => item.environmentId === 'a')?.lastSeenAt === wall), true);
    await clock.advance(1_000);
    assert.deepEqual(seen, [1, 3]);

    // 内容变了才算变。
    send(encodeBeacon({ ...content, environmentId: 'a', name: '换了个名字' }));
    assert.equal(await until(() => listener.list().find((item) => item.environmentId === 'a')?.name === '换了个名字'), true);
    await clock.advance(100);
    assert.deepEqual(seen, [1, 3, 3]);

    // 过期被清掉：通知一次，列表空了。
    wall += 10_000;
    await clock.advance(300);
    assert.deepEqual(seen, [1, 3, 3, 0]);
    assert.deepEqual(listener.list(), []);
  });

  it('新发现的排在前面；同一个环境又发一遍不改变顺序', async () => {
    let wall = 1_000;
    const { listener, port } = await listenOnEphemeralPort({ ttlMs: 60_000, now: () => wall });
    const send = rawSender(port);
    const ids = (): string[] => listener.list().map((item) => item.environmentId);
    const heard = (id: string): boolean => listener.list().find((item) => item.environmentId === id)?.lastSeenAt === wall;
    for (const id of ['a', 'b', 'c']) {
      wall += 10;
      send(encodeBeacon({ ...content, environmentId: id }));
      assert.equal(await until(() => heard(id)), true, id);
    }
    assert.deepEqual(ids(), ['c', 'b', 'a']);
    wall += 10;
    send(encodeBeacon({ ...content, environmentId: 'a' }));
    assert.equal(await until(() => heard('a')), true);
    assert.deepEqual(ids(), ['c', 'b', 'a'], '只是又收到了同一封，不该跳到最前面');
  });

  it('停下来的时候把清空后的列表交给界面，之后不再通知', async () => {
    const { listener, port } = await listenOnEphemeralPort();
    const send = rawSender(port);
    const seen: number[] = [];
    listener.onChange((list) => seen.push(list.length));
    send(encodeBeacon(content));
    assert.equal(await until(() => listener.list().length === 1), true);
    assert.deepEqual(seen, [1]);
    await listener.stop();
    assert.deepEqual(seen, [1, 0]);
    assert.deepEqual(listener.list(), []);
    send(encodeBeacon({ ...content, environmentId: 'late' }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(seen, [1, 0]);
    assert.deepEqual(listener.list(), []);
  });

  it('发现只是提出候选：连上去照样要核对环境（发现到的是 A，结果连到了 B，就不发凭据）', async () => {
    const discovered = await startFakeGateway({ environmentId: 'env-a' });
    const { listener, port } = await listenOnEphemeralPort();
    const broadcaster = createBeaconBroadcaster({ ...content, environmentId: 'env-a' }, { port, broadcastAddresses: [LOOPBACK], localAddress: LOOPBACK, intervalMs: 20 });
    broadcasters.push(broadcaster);
    await broadcaster.start();
    assert.equal(await until(() => listener.list().length === 1), true);
    broadcaster.stop();
    broadcasters.length = 0;
    await discovered.close();
    // 同一个端口上换成了另一台机器。
    const impostor = await startFakeGateway({ environmentId: 'env-b' });
    const { probeEnvironment } = await import('./index.ts');
    const result = await probeEnvironment(impostor.url, { expectedEnvironmentId: 'env-a', openTimeoutMs: 2_000 });
    assert.equal(result.descriptor.ok, false);
    assert.ok(!result.descriptor.ok);
    assert.equal(result.descriptor.problem, 'wrong_environment');
    assert.deepEqual(impostor.requests.map((request) => request.method), ['env.describe']);
    await impostor.close();
  });
});
