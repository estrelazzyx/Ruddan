import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { KNOWN_AGENTS, planFirstMessage } from '@marina/onboarding-core';
import { RpcError, type RpcResult } from '@marina/contracts';
import { isExecutableFile } from '../discover.ts';
import { invalid, optionalText, type Params } from '../params.ts';
import type { AppContext } from '../rpc.ts';
import { absolute } from './project.ts';
import type { Progress } from './state.ts';

function defaultShell() {
  if (process.platform === 'win32') return process.env.ComSpec ?? 'cmd.exe';
  const userShell = process.env.SHELL;
  return userShell && isAbsolute(userShell) && isExecutableFile(userShell) ? userShell : '/bin/sh';
}

/** 建线程和发消息分别保留稳定的回执键，确认中断后绝不为同一次发送再建一个线程。 */
export async function firstMessage(ctx: AppContext, current: Progress, p: Params): Promise<RpcResult<'onboarding.firstMessage'>> {
  const state = current.state;
  if (!state?.scan || state.steps.project.status === 'pending') throw new RpcError('conflict', '请先扫描并选择工作目录');
  if (p.mode !== undefined && p.mode !== 'supervised') invalid('首条消息只支持监督模式');
  const id = optionalText(p, 'providerInstanceId', 128);
  if (id !== undefined && p.driverId !== undefined) invalid('选择实例后无需指定驱动');
  const profile = id ? ctx.profiles.find(id) ?? undefined : undefined;
  if (id && !profile) throw new RpcError('not_found', '该实例已不可用，请重新选择');
  const selected = profile?.driverId ?? optionalText(p, 'driverId', 64) ?? state.scan.usable[0];
  if (!selected) invalid('请选择一个智能体或通用终端');
  const terminal = selected === 'terminal' || selected === 'pty';
  const driver = terminal ? 'terminal' : selected;
  const driverId = terminal ? 'pty' : selected;
  if (!ctx.adapters().some(a => a.id === driverId)) throw new RpcError('unsupported', '本机没有此适配器');
  if (terminal && p.confirmTerminal !== true) throw new RpcError('confirmation_required', '请确认打开通用终端');
  if (!terminal && p.confirmTerminal !== undefined) invalid('智能体不需要确认终端');
  if (typeof p.text !== 'string' || p.text.includes('\0') || p.text.length > 65536 || (!terminal && !p.text.trim())) invalid('第一条消息无效');
  if (terminal && /[\r\n\x00-\x1f\x7f]/.test(p.text)) invalid('首个终端命令只能是一行文本');
  if (!profile && !terminal && !state.scan.usable.includes(driver) && !state.scan.selectable?.includes(driver)) invalid('请先选择扫描到的可用智能体');
  const text = terminal ? p.text : planFirstMessage(state, { text: p.text, driver, profile }).text;
  const agent = KNOWN_AGENTS.find(a => a.id === driver);
  if (!profile && !terminal && !agent) invalid('不支持该程序');
  const projectRoot = state.project.path;
  if (p.projectRoot !== undefined && p.projectRoot !== projectRoot) invalid('目录与向导选择不同');
  if (p.cwd !== undefined && projectRoot) invalid('已经关联项目');
  const cwd = projectRoot ?? absolute(optionalText(p, 'cwd', 4096) ?? ctx.getStatus().workingDirectory ?? process.cwd());
  const signature = createHash('sha256').update(JSON.stringify([driver, text, projectRoot, cwd, ...(profile ? [profile.id] : [])])).digest('hex');
  if (current.attempt && signature !== current.attempt.signature) throw new RpcError('conflict', '初始线程已创建，请返回该线程继续');
  if (state.finishedAt !== null && !current.attempt) throw new RpcError('conflict', '首启向导已结束');
  const attempt = current.attempt ?? { key: 'welcome:' + randomUUID(), driver, signature };
  const save = ctx.firstRun;
  const progress = current.attempt ? current : save.write(current, { attempt });
  const core = ctx.orchestrator;
  const createId = attempt.key + ':create';
  const sendId = attempt.key + ':send';
  const created = core.store.getReceipt(createId) ?? await core.execute({
    type: 'thread.create', commandId: createId,
    ...(profile ? { providerInstanceId: profile.id } : { driverId, command: [terminal ? defaultShell() : agent!.binary] }),
    ...(projectRoot ? { projectRoot, worktree: 'root' } : { cwd }),
    mode: 'supervised',
  });
  if (!created.ok) {
    save.write(progress, { attempt: null });
    throw new RpcError(created.error.code, '无法启动所选程序，请检查程序和项目位置');
  }
  const thread = created.threadId ? core.getThread(created.threadId) : null;
  if (!thread) throw new RpcError('conflict', '已创建的线程不可用，请返回线程列表');
  const sent = core.store.getReceipt(sendId);
  if (!sent?.ok) {
    if (thread.driverId !== driverId || thread.provider.instanceId !== (profile?.id ?? null) || thread.mode !== 'supervised' || thread.isArchived) {
      throw new RpcError('conflict', '已创建的线程状态发生变化，请在原线程里继续');
    }
    const receipt = await core.execute({ type: 'thread.send', threadId: thread.id, commandId: sendId, text,
      ...(terminal && !text ? { startOnly: true } : {}) });
    if (!receipt.ok) throw new RpcError(receipt.error.code, '已创建线程，但未确认首条消息，请在原线程继续');
  }
  const done = state.finishedAt !== null ? progress : save.step(progress, {
    type: 'firstMessage.sent', threadId: thread.id, driver,
    ...(profile ? { profile: { id: profile.id, driverId: profile.driverId } } : {}),
  });
  return { ...save.view(ctx, done), thread: core.getThread(thread.id), commandId: sendId };
}
