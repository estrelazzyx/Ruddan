import { createFirstRun, nextStep } from '@marina/onboarding-core';
import { RpcError, type RpcMethodName, type RpcParams, type RpcResult } from '@marina/contracts';
import { invalid, optionalInt, recordOf, textOf, type Params } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';
import { chooseProject, folders } from './project.ts';
import { firstMessage } from './send.ts';
import { scan } from './welcome.ts';
import type { Progress } from './state.ts';

export type OnboardingMethod = Extract<RpcMethodName, `onboarding.${string}`>;
type Handlers = {
  [M in OnboardingMethod]: (ctx: AppContext, conn: Connection, params: RpcParams<M>) => RpcResult<M> | Promise<RpcResult<M>>;
};

function checked(conn: Connection, value: unknown, keys: string[]) {
  if (conn.transport || conn.sessionId !== undefined || conn.restrictToThread !== undefined) {
    throw new RpcError('permission_denied', '首启向导只用于本机');
  }
  const p = recordOf(value);
  if (Object.keys(p).some(key => !keys.includes(key))) invalid('未知的向导参数');
  return p;
}

function change<T>(keys: string[],
  fn: (ctx: AppContext, current: Progress, p: Params) => T | Promise<T>,
  retryMessage = false) {
  return (ctx: AppContext, conn: Connection, value: unknown) => {
    const p = checked(conn, value, ['revision', ...keys]);
    const revision = optionalInt(p, 'revision', 0, Number.MAX_SAFE_INTEGER);
    return ctx.firstRun.change(async () => {
      const current = ctx.firstRun.read();
      if (revision !== undefined && revision !== current.revision && !(retryMessage && current.attempt)) {
        throw new RpcError('conflict', '另一窗口已更新向导，请刷新');
      }
      return fn(ctx, current, p);
    });
  };
}

function checkProject(current: Progress) {
  if (!current.state || nextStep(current.state) !== 'project') throw new RpcError('conflict', '请先查找智能体或返回项目步骤');
}

export const onboardingHandlers: Handlers = {
  'onboarding.get': (ctx, conn, p) => {
    checked(conn, p, []);
    return ctx.firstRun.view(ctx, ctx.firstRun.read());
  },
  'onboarding.folders': (ctx, conn, p) => {
    const params = checked(conn, p, ['path', 'search', 'offset']);
    const current = ctx.firstRun.read();
    if (!current.state?.scan || current.state.finishedAt !== null) throw new RpcError('conflict', '请先进入向导的项目选择步骤');
    return folders(params);
  },
  'onboarding.dismiss': change([], (ctx, current) =>
    ctx.firstRun.view(ctx, current.dismissed ? current : ctx.firstRun.write(current, { dismissed: true }))),
  'onboarding.acknowledge': change([], (ctx, current) => {
    if (current.state) return ctx.firstRun.view(ctx, current);
    // 已使用过的主机可从设置页进入，但不能因此改变以后打开首页的行为。
    const dismissed = !ctx.firstRun.view(ctx, current).automatic;
    return ctx.firstRun.view(ctx, ctx.firstRun.step({ ...current, dismissed }, { type: 'disclose.acknowledged' }));
  }),
  'onboarding.scan': change([], async (ctx, current) => {
    if (!current.state || current.state.steps.project.status !== 'pending') throw new RpcError('conflict', '请先查看告知或返回查找步骤');
    const summary = await scan(ctx);
    return { ...ctx.firstRun.view(ctx, ctx.firstRun.step(current, { type: 'scan.completed', summary })), summary };
  }),
  'onboarding.back': change(['step'], (ctx, current, p) => {
    const state = current.state;
    if (p.step !== 'scan' && p.step !== 'project') invalid('无效的返回步骤');
    if (!state?.scan || state.finishedAt !== null || ctx.firstRun.pending(ctx, current)) throw new RpcError('conflict', '无法退回该步骤');
    const fresh = createFirstRun(state.startedAt);
    fresh.steps.disclose = state.steps.disclose;
    if (p.step === 'project') {
      fresh.steps.scan = state.steps.scan;
      fresh.scan = state.scan;
    }
    return ctx.firstRun.view(ctx, ctx.firstRun.write(current, { state: fresh, attempt: null }));
  }),
  'onboarding.openProject': change(['path'], (ctx, current, p) => {
    checkProject(current);
    return chooseProject(ctx, current, p, false);
  }),
  'onboarding.cloneProject': change(['remote', 'parentDir', 'ref', 'depth'], (ctx, current, p) => {
    checkProject(current);
    return chooseProject(ctx, current, p, true);
  }),
  'onboarding.skipProject': change(['reason'], (ctx, current, p) => {
    checkProject(current);
    const reason = textOf(p, 'reason', 128).trim();
    if (!reason) invalid('请填写跳过原因');
    return ctx.firstRun.view(ctx, ctx.firstRun.step(current, { type: 'project.skipped', reason }));
  }),
  'onboarding.firstMessage': change(['text', 'driverId', 'providerInstanceId', 'projectRoot', 'cwd', 'mode', 'confirmTerminal'],
    firstMessage, true),
};
