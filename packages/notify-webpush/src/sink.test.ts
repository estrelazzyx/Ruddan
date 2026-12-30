import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { utf8 } from './bytes.ts';
import { MAX_PAYLOAD_BYTES } from './encryption.ts';
import { createMemorySubscriptionStore } from './store-memory.ts';
import { DEFAULT_URGENCY, createWebPushSink, defaultLinkFor, serializeMessage, type WebPushSinkOptions } from './sink.ts';
import type { PushSubscription, SendOutcome, WebPushMessage } from './types.ts';
import { WebPushError } from './types.ts';
import {
  MAILTO,
  createBrowserKeys,
  createFakePushService,
  decryptAsBrowser,
  subscription,
  type BrowserKeys,
  type FakePushService,
} from './testing.ts';
import { generateVapidKeyPair } from './vapid.ts';

const approval: WebPushMessage = {
  kind: 'approval',
  count: 1,
  title: '修复登录超时',
  body: '需要你审批',
  target: { threadId: 't1', itemId: 'inbox-1', environmentId: 'env-1' },
  afterCursor: 3,
  generic: false,
};

const genericApproval: WebPushMessage = {
  kind: 'approval',
  count: 1,
  title: 'Ruddan',
  body: '有一个待审批',
  target: null,
  afterCursor: 3,
  generic: true,
};

async function setup(options: Partial<Omit<WebPushSinkOptions, 'subscriptions' | 'vapid' | 'subject'>> = {}) {
  const vapid = generateVapidKeyPair();
  const service: FakePushService = createFakePushService();
  const alice: BrowserKeys = await createBrowserKeys();
  const bob: BrowserKeys = await createBrowserKeys();
  const store = createMemorySubscriptionStore();
  store.put(subscription('alice', alice));
  store.put(subscription('bob', bob));
  const gone: string[] = [];
  const results: Array<{ subscriptionId: string; outcome: SendOutcome }> = [];
  const sink = createWebPushSink({
    vapid,
    subject: MAILTO,
    fetch: service.fetch,
    subscriptions: store,
    onGone: (id) => gone.push(id),
    onResult: (result) => results.push(result),
    timeoutMs: 20,
    ...options,
  });
  return { vapid, service, alice, bob, store, sink, gone, results };
}

/** 取出推给某个浏览器的 JSON 内容。 */
async function contentOf(service: FakePushService, index: number, browser: BrowserKeys): Promise<Record<string, unknown>> {
  const plaintext = await decryptAsBrowser(service.request(index).body, browser);
  return JSON.parse(Buffer.from(plaintext.subarray(0, -1)).toString('utf8')) as Record<string, unknown>;
}

describe('推给所有登记过的浏览器', () => {
  it('每个订阅各发一条，内容一样，都是加密的', async () => {
    const h = await setup({ linkFor: defaultLinkFor('https://marina.example.com/') });
    await h.sink.deliver(approval);
    assert.equal(h.service.requests.length, 2);
    assert.deepEqual(await contentOf(h.service, 0, h.alice), await contentOf(h.service, 1, h.bob));
    // 推给爱丽丝的内容，鲍勃的密钥解不开。
    await assert.rejects(decryptAsBrowser(h.service.request(0).body, h.bob));
    assert.equal(h.results.length, 2);
    assert.ok(h.results[0]?.outcome.ok);
    assert.deepEqual(h.gone, []);
  });

  it('订阅失效了（404、410）：从存储里删掉，并通知 onGone', async () => {
    const h = await setup();
    h.service.respond((request) => ({ status: request.url.endsWith('/alice') ? 201 : 410 }));
    await h.sink.deliver(approval);
    assert.deepEqual(h.store.list().map((entry) => entry.id), ['alice']);
    assert.deepEqual(h.gone, ['bob']);
    // 结果里只给标识，不给整个订阅（endpoint 是凭据）。
    assert.deepEqual(h.results.map((result) => result.subscriptionId), ['alice', 'bob']);
  });

  it('一个都没送到、又不是订阅都失效了：抛错，上层据此稍后补发；错误信息里只有各类结果的个数', async () => {
    const h = await setup();
    h.service.respond(() => 'hang');
    const error = await h.sink.deliver(approval).catch(
      (cause: unknown) => cause,
    );
    assert.ok(error instanceof WebPushError);
    assert.equal(error.code, 'unreachable');
    assert.equal(error.message, '没有送到任何设备：联系不上 2');
    assert.equal(error.message.includes('push.example.com'), false);
    // 订阅都还在：联系不上不等于失效。
    assert.equal(h.store.list().length, 2);
  });

  it('一部分没送到、另一部分送到了：算成功', async () => {
    const h = await setup();
    h.service.respond((_request, index) => ({ status: index === 0 ? 503 : 201 }));
    await h.sink.deliver(approval);
    assert.equal(h.store.list().length, 2);
  });

  it('订阅全部失效不算故障；没有订阅也不算', async () => {
    const h = await setup();
    h.service.respond(() => ({ status: 404 }));
    await h.sink.deliver(approval);
    assert.equal(h.store.list().length, 0);
    assert.deepEqual(h.gone.sort(), ['alice', 'bob']);

    const empty = createWebPushSink({
      vapid: h.vapid,
      subject: MAILTO,
      fetch: h.service.fetch,
      subscriptions: () => [],
    });
    await empty.deliver(approval);
    assert.equal(h.service.requests.length, 2);
  });

  it('订阅也可以来自一个函数', async () => {
    const h = await setup();
    const list: PushSubscription[] = [subscription('carol', h.alice)];
    const sink = createWebPushSink({ vapid: h.vapid, subject: MAILTO, fetch: h.service.fetch, subscriptions: () => list });
    h.service.respond(() => ({ status: 410 }));
    await sink.deliver(approval);
    assert.equal(h.service.requests.length, 1);
    // 来源是函数时由调用方自己删，这里只通知。
    assert.equal(list.length, 1);
  });
});

describe('隐私模式（FR-NTF-08）', () => {
  it('通用的内容发出去也只有通用内容：推送服务与浏览器都看不到线程标题、待办标识', async () => {
    const h = await setup({ linkFor: defaultLinkFor('https://marina.example.com/') });
    await h.sink.deliver(genericApproval);
    const content = await contentOf(h.service, 0, h.alice);
    assert.deepEqual(content, {
      kind: 'approval',
      count: 1,
      title: 'Ruddan',
      body: '有一个待审批',
      target: null,
      afterCursor: 3,
      generic: true,
      url: 'https://marina.example.com/?after=3',
    });
    const wire = Buffer.from(h.service.request(0).body).toString('latin1');
    assert.equal(wire.includes('inbox-1'), false, '待办标识不能出现在密文之外的任何地方');
    assert.equal(h.service.requests[0]?.headers['Topic'], 'approval', '主题只用类别');
  });

  it('普通模式的内容带标题与直达目标；链接只由标识拼成', async () => {
    const h = await setup({ linkFor: defaultLinkFor('https://marina.example.com/app') });
    await h.sink.deliver(approval);
    const content = await contentOf(h.service, 0, h.alice);
    assert.equal(content['title'], '修复登录超时');
    assert.deepEqual(content['target'], approval.target);
    assert.equal(content['url'], 'https://marina.example.com/app?thread=t1&item=inbox-1');
    assert.equal(defaultLinkFor('https://marina.example.com/')(approval).includes('修复'), false);
  });

  it('内容太大时退成只有通用内容的版本', () => {
    const huge: WebPushMessage = { ...approval, title: '很长的标题'.repeat(2000), body: '很长的正文'.repeat(2000) };
    const bytes = serializeMessage(huge, null);
    assert.ok(bytes.byteLength <= MAX_PAYLOAD_BYTES);
    const shrunk = JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>;
    assert.equal(shrunk['generic'], true);
    assert.equal(shrunk['target'], null);
    assert.equal(Buffer.from(bytes).includes(Buffer.from(utf8('很长的标题'))), false);
    // 不太大的时候原样带上链接。
    const normal = serializeMessage(approval, 'https://marina.example.com/?after=3');
    assert.equal((JSON.parse(Buffer.from(normal).toString('utf8')) as Record<string, unknown>)['url'], 'https://marina.example.com/?after=3');
  });
});

describe('紧急程度与主题', () => {
  it('按类别定紧急程度；主题就是类别，设备上同类只留最新一条', async () => {
    const h = await setup();
    h.store.remove('bob');
    for (const kind of ['approval', 'question', 'ready', 'failed', 'quota'] as const) {
      await h.sink.deliver({ ...genericApproval, kind });
    }
    assert.equal(h.service.requests.length, 5);
    assert.deepEqual(
      h.service.requests.map((request) => [request.headers['Urgency'], request.headers['Topic']]),
      [
        ['high', 'approval'],
        ['high', 'question'],
        ['normal', 'ready'],
        ['normal', 'failed'],
        ['low', 'quota'],
      ],
    );
    assert.deepEqual(Object.keys(DEFAULT_URGENCY).sort(), ['approval', 'failed', 'question', 'quota', 'ready']);
  });

  it('可以自己定紧急程度', async () => {
    const h = await setup({ urgencyFor: () => 'very-low' });
    h.store.remove('bob');
    await h.sink.deliver(approval);
    assert.equal(h.service.request(0).headers['Urgency'], 'very-low');
  });
});
