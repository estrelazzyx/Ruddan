import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DelegationError, DelegationTree, decideApproval, planDelegation } from './delegation.ts';
import type { DelegationContext, DelegateInput } from './delegation.ts';
import { Mailboxes } from './mailbox.ts';
import { EnvironmentLinks } from './links.ts';
import type { PermissionMode } from './mode.ts';
import type { Actor } from './task.ts';

const human: Actor = { kind: 'human', deviceId: 'phone-1' };
const bot: Actor = { kind: 'automation', name: 'coordinator' };

function outcome(fn: () => unknown): string {
  try {
    fn();
    return 'none';
  } catch (error) {
    return error instanceof DelegationError ? error.code : `other:${(error as Error).constructor.name}`;
  }
}

test('FR-ORG-01 委派：可以选另一个智能体或模型，放在同一工作树、独立工作树或另一台已链接的机器', () => {
  let counter = 0;
  const newId = (prefix: string) => `${prefix}-${++counter}`;
  const context = (extra: Partial<DelegationContext> = {}): DelegationContext => ({ parentMode: 'auto', newId, ...extra }); // security-allow(mode-candidate): 测试夹具：父线程处于非监督模式，用来验证子线程的模式不会超过它；不是默认值
  const input = (extra: Partial<DelegateInput> = {}): DelegateInput => ({
    parentThreadId: 'th-parent',
    parentTaskId: null,
    title: '写测试',
    prompt: '给登录补测试',
    target: { kind: 'agent', driverId: 'codex' },
    placement: 'newWorktree',
    ...extra,
  });

  const local = planDelegation(
    input({ placement: 'sameWorktree', target: { kind: 'model', driverId: 'claude', model: 'm2' } }),
    context(),
  );
  assert.equal(local.taskId, 'task-1');
  assert.equal(local.childThreadId, 'thread-2');
  assert.equal(local.parentThreadId, 'th-parent');
  // 子线程的模式不高于父线程。
  assert.equal(local.mode, 'auto');
  assert.equal(local.environmentId, null);
  assert.deepEqual(local.target, { kind: 'model', driverId: 'claude', model: 'm2' });

  // 父线程是最严的监督时，子线程也只能是监督。
  const supervised = planDelegation(input(), context({ parentMode: 'supervised' }));
  assert.equal(supervised.mode, 'supervised');

  // 另一台已链接的机器：权限取父线程与链接级别中更严的。
  const links = new EnvironmentLinks();
  links.link({ id: 'l1', from: 'env-a', to: 'env-b', level: 'supervised' });
  links.link({ id: 'l2', from: 'env-a', to: 'env-c', level: 'fullAccess' });
  const linkLevel = (from: string, to: string) => links.level(from, to);
  const remote = planDelegation(
    input({ placement: 'linkedEnvironment', environmentId: 'env-b' }),
    context({ parentEnvironmentId: 'env-a', linkLevel }),
  );
  assert.equal(remote.mode, 'supervised');
  assert.equal(remote.environmentId, 'env-b');
  assert.equal(
    planDelegation(
      input({ placement: 'linkedEnvironment', environmentId: 'env-c' }),
      context({ parentEnvironmentId: 'env-a', linkLevel }),
    ).mode,
    'auto',
  );
  // 没有链接的环境不能派，没指明环境也不行。
  assert.equal(
    outcome(() =>
      planDelegation(
        input({ placement: 'linkedEnvironment', environmentId: 'env-x' }),
        context({ parentEnvironmentId: 'env-a', linkLevel }),
      ),
    ),
    'no-link',
  );
  assert.equal(
    outcome(() => planDelegation(input({ placement: 'linkedEnvironment' }), context({ parentEnvironmentId: 'env-a' }))),
    'missing-environment',
  );
  assert.equal(outcome(() => planDelegation(input({ prompt: '  ' }), context())), 'empty');
  assert.equal(outcome(() => planDelegation(input(), context({ parentMode: 'yolo' as PermissionMode }))), 'other:TypeError');
});

/** p → c（委派）→ g（委派，孙辈）；p → n（原生子智能体）；q → r 是另一棵树。 */
function tree(): DelegationTree {
  const nodes = new DelegationTree();
  // security-allow(mode-candidate): 测试夹具：这些线程本来就处于非监督模式，用来验证父线程收严时后代跟着收严；不是默认值
  nodes.add({ threadId: 'p', parentThreadId: null, kind: 'thread', taskId: 't-p', mode: 'auto' });
  nodes.add({ threadId: 'c', parentThreadId: 'p', kind: 'delegated', taskId: 't-c', mode: 'auto' });
  nodes.add({ threadId: 'g', parentThreadId: 'c', kind: 'delegated', taskId: 't-g', mode: 'supervised' });
  // security-allow(mode-candidate): 同上，测试夹具，不是默认值
  nodes.add({ threadId: 'n', parentThreadId: 'p', kind: 'nativeSubagent', taskId: null, mode: 'auto' });
  nodes.add({ threadId: 'q', parentThreadId: null, kind: 'thread', taskId: 't-q', mode: 'auto' });
  nodes.add({ threadId: 'r', parentThreadId: 'q', kind: 'delegated', taskId: 't-r', mode: 'auto' }); // security-allow(mode-candidate): 同上，测试夹具，不是默认值
  return nodes;
}

test('FR-ORG-03 子智能体的权限不高于父线程；父线程收严，后代的上限跟着收严，且只收不放', () => {
  const nodes = tree();
  assert.deepEqual(nodes.tighten('p', 'fullAccess'), []);
  const changed = nodes.tighten('p', 'supervised');
  assert.deepEqual(
    changed.map((node) => node.threadId).sort(),
    ['c', 'n', 'p'],
  );
  assert.equal(nodes.get('c')?.mode, 'supervised');
  assert.equal(nodes.get('n')?.mode, 'supervised');
  // g 本来就是监督，不在变化之列。
  assert.equal(nodes.get('g')?.mode, 'supervised');
  // 另一棵树不受影响。
  assert.equal(nodes.get('q')?.mode, 'auto');
  assert.equal(nodes.get('r')?.mode, 'auto');
  // 父线程没有登记之前，子线程挂不上来。
  assert.equal(
    // security-allow(mode-candidate): 测试夹具：往不存在的父线程下挂节点，断言被拒绝；不是默认值
    outcome(() => nodes.add({ threadId: 'x', parentThreadId: 'missing', kind: 'delegated', taskId: null, mode: 'auto' })),
    'unknown-thread',
  );
  assert.equal(outcome(() => nodes.tighten('missing', 'auto')), 'unknown-thread');
});

test('FR-ORG-03 停止父线程一并停止委派的子智能体，包含孙辈，最深的先停', () => {
  const plan = tree().stopPlan('p');
  assert.deepEqual(plan, [
    { threadId: 'g', taskId: 't-g', depth: 2 },
    { threadId: 'c', taskId: 't-c', depth: 1 },
    { threadId: 'p', taskId: 't-p', depth: 0 },
  ]);
  // 原生子智能体随父进程一起结束，不单独停。
  assert.equal(plan.some((entry) => entry.threadId === 'n'), false);
  // 没有后代的线程，停止计划只有它自己。
  assert.deepEqual(tree().stopPlan('g'), [{ threadId: 'g', taskId: 't-g', depth: 0 }]);
});

test('FR-ORG-02 原生子智能体是只读镜像，发给它的消息改投父线程；被委派的子智能体有自己的对话', () => {
  const nodes = tree();
  assert.deepEqual(nodes.routeMessage('n'), { to: 'p', redirected: true });
  assert.deepEqual(nodes.routeMessage('c'), { to: 'c', redirected: false });
  assert.deepEqual(nodes.routeMessage('g'), { to: 'g', redirected: false });
  assert.equal(outcome(() => nodes.routeMessage('missing')), 'unknown-thread');

  // 接上邮箱：给原生子智能体的「回复」最终落在父线程的信箱里。
  const boxes = new Mailboxes();
  const routed = nodes.routeMessage('n');
  boxes.send(routed.to, { from: 'human', body: '第三段再保守一点' });
  assert.equal(boxes.pending('n'), 0);
  assert.equal(boxes.pending('p'), 1);
});

test('FR-ORG-11 DP-9 工作者的权限提示默认只能由人批准，不靠提示词', () => {
  assert.deepEqual(decideApproval({ approver: bot, subject: 'worker' }), { ok: false, reason: 'worker-needs-human' });
  assert.deepEqual(decideApproval({ approver: human, subject: 'worker' }), { ok: true });
  assert.deepEqual(decideApproval({ approver: bot, subject: 'thread' }), { ok: true });
  // 用户明确改了策略才允许自动放行。
  assert.deepEqual(decideApproval({ approver: bot, subject: 'worker' }, { workersHumanOnly: false }), { ok: true });
  assert.deepEqual(decideApproval({ approver: human, subject: 'worker' }, { workersHumanOnly: false }), { ok: true });
});
