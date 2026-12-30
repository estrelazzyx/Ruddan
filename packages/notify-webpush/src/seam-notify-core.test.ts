/**
 * 接缝测试：@marina/notify-core 的引擎 + @marina/notify-webpush 的发送器，走一遍需求里的验收。
 *
 * 两个包之间没有运行时依赖：靠的是结构一致（WebPushSink 的 deliver 与 notify-core 的 Sink 形状相同）。
 * notify-core 只在测试里用到（package.json 的 devDependencies）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createFakeClock,
  createMemoryQueue,
  createNotificationEngine,
  type NotificationContent,
  type Signal,
  type Sink,
} from '@marina/notify-core';
import { createWebPushSink, defaultLinkFor } from './sink.ts';
import { createMemorySubscriptionStore } from './store-memory.ts';
import {
  MAILTO,
  createBrowserKeys,
  createFakePushService,
  decryptAsBrowser,
  subscription,
  type FakePushService,
} from './testing.ts';
import type { VapidKeyPair, WebPushMessage } from './types.ts';
import { WebPushError } from './types.ts';
import { generateVapidKeyPair } from './vapid.ts';

const MINUTE = 60_000;
/** 2026-12-12 中午 12:00（上海）。 */
const NOON = Date.UTC(2026, 11, 12, 4, 0, 0);
const TZ = 'Asia/Shanghai';
const SECRETS = ['修复登录超时', '/Users/me/app', 'npm test'];
/** 真等地等推送服务的超时（发送器里是 20 毫秒的真实定时器）。 */
const realWait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 120));

/** 每个用例自己的计数器，避免用例之间因为标识相同互相去重。 */
let counter = 0;

function signalOf(kind: Signal['kind'], threadId: string, at: number): Signal {
  counter += 1;
  const requestId = kind === 'approval' || kind === 'question' ? `req-${counter}` : null;
  return {
    kind,
    key: `${kind}:${threadId}:${requestId ?? counter}`,
    threadId,
    itemId: requestId === null ? null : `inbox-${counter}`,
    requestId,
    at,
    environmentId: 'env-1',
    threadTitle: `修复登录超时（${threadId}）`,
    projectRoot: '/Users/me/app',
    summary: `想执行 npm test #${counter}`,
  };
}

async function harness(settings: { privacyMode?: boolean } = {}) {
  const clock = createFakeClock(NOON);
  const service: FakePushService = createFakePushService();
  const browser = await createBrowserKeys();
  const vapid: VapidKeyPair = generateVapidKeyPair();
  const store = createMemorySubscriptionStore();
  store.put(subscription('phone', browser));
  // 类型层面的接缝：推送发送器直接就是引擎要的 Sink。
  const sink: Sink = createWebPushSink({
    vapid,
    subject: MAILTO,
    fetch: service.fetch,
    subscriptions: store,
    linkFor: defaultLinkFor('https://marina.example.com/'),
    timeoutMs: 20,
  });
  const errors: Array<{ error: unknown; content: NotificationContent | null }> = [];
  const engine = createNotificationEngine({
    queue: createMemoryQueue(),
    sink,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    timeZone: TZ,
    settings,
  });
  engine.onError((error, content) => {
    errors.push({ error, content });
  });
  /** 第 index 条推送解密后的内容。 */
  const delivered = async (index: number): Promise<WebPushMessage & { url?: string }> => {
    const plaintext = await decryptAsBrowser(service.request(index).body, browser);
    return JSON.parse(Buffer.from(plaintext.subarray(0, -1)).toString('utf8')) as WebPushMessage & { url?: string };
  };
  return { clock, service, engine, errors, delivered };
}

describe('通知引擎接到 Web Push（FR-NTF-01、08、09、10）', () => {
  it('线程发起审批：不等任何定时器，推送已经到了推送服务（验收是 3 秒内）', async () => {
    const h = await harness();
    const signal = signalOf('approval', 't1', NOON);
    h.engine.ingest(signal);
    await h.clock.flush();
    assert.equal(h.service.requests.length, 1);
    assert.equal(h.service.requests[0]?.headers['Urgency'], 'high');
    const message = await h.delivered(0);
    assert.equal(message.title, '修复登录超时（t1）');
    assert.equal(message.body, '需要你审批');
    // 点通知直达那条待办。
    assert.equal(message.target?.itemId, signal.itemId);
    assert.equal(message.url, `https://marina.example.com/?thread=t1&item=${String(signal.itemId)}`);
    assert.equal(h.clock.pending(), 1, '合并窗口还开着');
  });

  it('一分钟内 5 个线程先后就绪：手机只收到一条合并通知（验收）', async () => {
    const h = await harness();
    for (const thread of ['a', 'b', 'c', 'd', 'e']) {
      h.engine.ingest(signalOf('ready', thread, h.clock.now()));
      await h.clock.advance(10_000);
    }
    assert.equal(h.service.requests.length, 0);
    await h.clock.advance(MINUTE);
    assert.equal(h.service.requests.length, 1);
    const message = await h.delivered(0);
    assert.equal(message.title, '5 个线程已就绪');
    assert.equal(message.count, 5);
  });

  it('隐私模式：到了推送服务的内容里找不到线程标题、项目路径、摘要，也没有直达目标', async () => {
    const h = await harness({ privacyMode: true });
    h.engine.ingest(signalOf('approval', 't1', NOON));
    h.engine.ingest(signalOf('ready', 't2', NOON));
    await h.clock.flush();
    await h.clock.advance(MINUTE);
    assert.equal(h.service.requests.length, 2);
    const approval = await h.delivered(0);
    assert.equal(approval.body, '有一个待审批');
    assert.equal(approval.target, null);
    // 链接只带对账游标：解锁之后按它从主机的队列里取正文。
    assert.equal(approval.url, 'https://marina.example.com/?after=0');
    // 密文之外（请求头、地址）也没有。注意解密内容里的标题固定是 Ruddan。
    const visible = h.service.requests.map((request) => `${request.url} ${JSON.stringify(request.headers)}`).join(' ');
    for (const secret of SECRETS) {
      assert.equal(JSON.stringify(approval).includes(secret), false);
      assert.equal(visible.includes(secret), false);
    }
  });

  it('推送服务联系不上：引擎记下错误、队列不变；恢复后补发能送到（FR-NTF-10、11）', async () => {
    const h = await harness();
    const signal = signalOf('approval', 't1', NOON);
    h.service.respond(() => 'hang');
    h.engine.ingest(signal);
    // 假时钟只管合并窗口；等推送服务的超时要真等。
    await h.clock.flush();
    await realWait();
    assert.equal(h.errors.length, 1);
    assert.ok(h.errors[0]?.error instanceof WebPushError);
    assert.equal(h.engine.pending().length, 1, '横幅没发出去，队列里仍然有');

    // 窗口结束时引擎自动再试一次；推送服务还是不回应。
    await h.clock.advance(MINUTE);
    await realWait();
    assert.equal(h.errors.length, 2);
    assert.equal(h.engine.pending().length, 1);
    assert.equal(h.engine.openBatches().length, 0, '窗口已经关了，这条记录现在只等补发');

    // 推送服务恢复了：补发能送到，内容仍然直达那条待办。
    h.service.respond(() => ({ status: 201 }));
    assert.equal(await h.engine.catchUp(), 1);
    assert.equal(h.service.requests.length, 3);
    const message = await h.delivered(2);
    assert.equal(message.body, '需要你审批');
    assert.equal(message.target?.itemId, signal.itemId);
    assert.equal(await h.engine.catchUp(), 0, '送到了就不重复');
  });
});
