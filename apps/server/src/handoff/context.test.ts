import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { composePrompt, planHandoff } from './context.ts';
import type { HandoffActivity, HandoffMessage, HandoffRequest } from './types.ts';

let counter = 0;
const user = (text: string, id?: string): HandoffMessage => {
  counter += 1;
  return { id: id ?? `u${counter}`, role: 'user', text };
};
const assistant = (text: string): HandoffMessage => {
  counter += 1;
  return { id: `a${counter}`, role: 'assistant', text };
};
const activity = (name: string, summary: string, key = true): HandoffActivity => ({
  id: `act-${name}`,
  name,
  summary,
  key,
});
const line = (message: HandoffMessage): string => `[${message.role}] ${message.text}`;

interface Options {
  maxChars?: number;
  currentMessage?: string;
  currentMessageId?: string;
  native?: boolean;
  activities?: HandoffActivity[];
  maxRecentTurns?: number;
  maxKeyActivities?: number;
}

function request(messages: readonly HandoffMessage[], options: Options = {}): HandoffRequest {
  return {
    transcript: { messages, activities: options.activities },
    currentMessage: options.currentMessage ?? '继续',
    currentMessageId: options.currentMessageId,
    targetResumesNatively: options.native ?? false,
    budget: { maxChars: options.maxChars ?? 100_000, maxRecentTurns: options.maxRecentTurns, maxKeyActivities: options.maxKeyActivities },
  };
}

function transferOf(messages: readonly HandoffMessage[], options: Options = {}) {
  const plan = planHandoff(request(messages, options));
  if (plan.mode !== 'transfer' || plan.stats === null) throw new Error(`应该是 transfer，实际是 ${plan.mode}`);
  return plan;
}

describe('planHandoff：按预算转移对话上下文（FR-PRV-08）', () => {
  it('新的提供方能原生续接时什么都不用带', () => {
    assert.deepEqual(planHandoff(request([user('修登录 bug')], { native: true })), {
      mode: 'native',
      context: null,
      message: '继续',
      stats: null,
    });
  });

  it('没有可转移的历史时不带上下文', () => {
    assert.deepEqual(planHandoff(request([], { currentMessage: '你好' })), {
      mode: 'none',
      context: null,
      message: '你好',
      stats: null,
    });
    assert.equal(composePrompt(planHandoff(request([]))), '继续');
  });

  it('都放得下时整段原样带走，不压成摘要；只带标了关键的活动结果', () => {
    const history = [user('修登录 bug'), assistant('好的'), user('顺便加测试'), assistant('完成')];
    const plan = transferOf(history, {
      activities: [activity('Edit', '改了 login.ts'), activity('Bash', 'ls 看了一眼', false)],
    });
    assert.ok(plan.context.startsWith('[Handoff]'));
    const positions = history.map((message) => plan.context.indexOf(line(message)));
    assert.ok(positions.every((position) => position >= 0), '每条消息都在');
    assert.deepEqual([...positions].sort((a, b) => a - b), positions, '保持时间顺序');
    assert.ok(plan.context.includes('- Edit: 改了 login.ts'));
    assert.equal(plan.context.includes('ls 看了一眼'), false);
    assert.equal(plan.context.includes('继续'), false, '当前这条消息不进上下文文档');
    assert.deepEqual(plan.stats, { originalRequest: 'full', recentMessages: 4, droppedMessages: 0, keyActivities: 1 });
    assert.equal(composePrompt(plan), `${plan.context}\n\n---\n\n继续`);
  });

  it('原始请求优先保留；放不下时只省略中间，开头和结尾都在', () => {
    const original = `${'A'.repeat(2500)}${'B'.repeat(2500)}`;
    const plan = transferOf([user(original), assistant('好的')], { maxChars: 4000 });
    assert.equal(plan.stats.originalRequest, 'elided');
    assert.ok(plan.context.includes('A'.repeat(200)));
    assert.ok(plan.context.includes('B'.repeat(200)));
    assert.ok(plan.context.includes('characters omitted'));
    assert.ok(plan.context.length <= 4000);
    assert.deepEqual(plan.stats, { originalRequest: 'elided', recentMessages: 1, droppedMessages: 0, keyActivities: 0 });
  });

  it('放不下时最近几轮整条保留、首尾相接；第一条放不下的地方截断，更旧的都不带', () => {
    const history: HandoffMessage[] = [];
    for (let index = 0; index < 30; index += 1) {
      history.push(user(`用户消息 ${index} ${'u'.repeat(50)}`));
      history.push(assistant(`助手回复 ${index} ${'a'.repeat(50)}`));
    }
    const plan = transferOf(history, { maxChars: 1500 });
    const { recentMessages, droppedMessages } = plan.stats;
    assert.ok(recentMessages > 0);
    assert.equal(recentMessages + droppedMessages + 1, history.length, '最近保留的 + 丢掉的 + 原始请求 = 全部');
    const last = history.length - 1;
    const at = (index: number): HandoffMessage => {
      const message = history[index];
      if (message === undefined) throw new Error('越界');
      return message;
    };
    assert.ok(plan.context.includes(line(at(last))), '最新的一条一定在');
    assert.ok(plan.context.includes(line(at(last - recentMessages + 1))));
    const firstDropped = at(last - recentMessages);
    if (firstDropped !== history[0]) {
      assert.equal(plan.context.includes(line(firstDropped)), false, '第一条放不下的，以及比它更旧的，都不带');
    }
    assert.ok(plan.context.includes(line(history[0] ?? at(0))), '原始请求单独保留');
    assert.ok(plan.context.length <= 1500);
  });

  it('关键活动结果只留标了关键的、最新的几条；压紧时只占一部分，把地方留给最近的对话', () => {
    const activities = Array.from({ length: 20 }, (_, index) => activity(`name-${index}`, 's'.repeat(90)));
    activities.push(activity('noise', '不重要的一步', false));

    const roomy = transferOf([user('做点事')], { activities, maxKeyActivities: 5 });
    assert.equal(roomy.stats.keyActivities, 5);
    assert.ok(roomy.context.includes('name-19') && roomy.context.includes('name-15'));
    assert.equal(roomy.context.includes('name-14'), false);
    assert.equal(roomy.context.includes('noise'), false);

    const history: HandoffMessage[] = [];
    for (let index = 0; index < 30; index += 1) history.push(user(`第 ${index} 步 ${'x'.repeat(90)}`));
    const squeezed = transferOf(history, { activities, maxChars: 2000 });
    assert.equal(squeezed.stats.keyActivities, 4);
    assert.ok(squeezed.context.includes('name-19') && squeezed.context.includes('name-16'));
    assert.equal(squeezed.context.includes('name-15'), false);
    assert.ok(squeezed.stats.recentMessages > 0, '最近的对话仍然有地方');
    assert.ok(squeezed.context.length <= 2000);
  });

  it('压紧时最近最多保留指定的轮数', () => {
    const history: HandoffMessage[] = [];
    for (let index = 0; index < 10; index += 1) {
      history.push(user(`第 ${index} 轮请求 ${'q'.repeat(40)}`));
      history.push(assistant(`第 ${index} 轮回复 ${'r'.repeat(40)}`));
    }
    const plan = transferOf(history, { maxChars: 700, maxRecentTurns: 2 });
    // 从最新往前：第 10 轮的回复与请求、第 9 轮的回复与请求，再加上第 8 轮的回复（还没轮到第 8 轮的请求就停了）。
    assert.equal(plan.stats.recentMessages, 5);
    assert.equal(plan.stats.droppedMessages, history.length - 5 - 1);
    assert.ok(plan.context.length <= 700);
  });

  it('用户当前这条消息永远不被截短，也不占预算（FR-PRV-08）', () => {
    const current = 'C'.repeat(5000);
    const plan = transferOf([user('开始'), assistant('好')], { maxChars: 1000, currentMessage: current });
    assert.equal(plan.message, current);
    assert.ok(composePrompt(plan).endsWith(current));
    assert.ok(plan.context.length <= 1000);
    assert.equal(plan.context.includes('CCCC'), false);
  });

  it('已经记进历史的同一条消息不会被当成历史重复转移', () => {
    const byText = transferOf([user('开始'), assistant('好'), user('继续')]);
    assert.equal(byText.context.split('继续').length - 1, 0);
    assert.equal(byText.stats.recentMessages, 2);

    const byId = transferOf([user('第一条', 'm1'), user('待发的这条', 'm2')], { currentMessage: '别的', currentMessageId: 'm2' });
    assert.equal(byId.context.includes('待发的这条'), false);
    assert.ok(byId.context.includes('第一条'));
  });

  it('同样的输入一定得到同样的输出', () => {
    const history: HandoffMessage[] = [];
    for (let index = 0; index < 25; index += 1) history.push(index % 2 === 0 ? user(`请求 ${index} ${'q'.repeat(80)}`) : assistant(`回复 ${index} ${'r'.repeat(60)}`));
    const activities = [activity('Edit', '改了三个文件'), activity('Bash', 'npm test 通过')];
    const first = planHandoff(request(history, { maxChars: 1800, activities }));
    const second = planHandoff(request(history, { maxChars: 1800, activities }));
    assert.deepEqual(first, second);
  });

  it('文档的长度永远不超过预算', () => {
    const history: HandoffMessage[] = [];
    for (let index = 0; index < 40; index += 1) {
      history.push(index % 2 === 0 ? user(`请求 ${index} ${'q'.repeat(37 * ((index % 5) + 1))}`) : assistant(`回复 ${index} ${'r'.repeat(23 * ((index % 7) + 1))}`));
    }
    const activities = Array.from({ length: 15 }, (_, index) => activity(`name-${index}`, 'k'.repeat(31 * (index + 1))));
    for (let maxChars = 256; maxChars <= 4000; maxChars += 7) {
      const plan = planHandoff(request(history, { maxChars, activities, currentMessage: 'X'.repeat(maxChars * 2) }));
      if (plan.mode !== 'transfer') continue;
      assert.ok(plan.context.length <= maxChars, `预算 ${maxChars}：实际 ${plan.context.length}`);
      assert.equal(plan.message.length, maxChars * 2);
    }
  });

  it('预算小得不合理时直接报错，而不是悄悄给出一份残缺的文档', () => {
    assert.throws(() => planHandoff(request([user('开始')], { maxChars: 10 })), RangeError);
    assert.throws(() => planHandoff(request([user('开始')], { maxChars: Number.NaN })), RangeError);
  });
});
