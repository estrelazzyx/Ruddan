import type { ThreadSummary } from '@marina/contracts';
import type { KernelCommand } from '../validate.ts';
import { composeMessage } from '../threads/compose.ts';
import { decodeFiles } from '../threads/files.ts';
import { isTerminal, type Core } from './core.ts';
import { prepareWork } from './work-mode.ts';

type Send = Extract<KernelCommand,{type:'thread.send'}>;
type Target = Pick<ThreadSummary, 'id'|'model'|'mode'|'driverId'|'status'|'pendingFollowUps'|'lastSeq'>;

/**
 * 不动会话或数据库。跨程序切换时先核对目标程序能否接受本条消息，随后在
 * 最终事务里重新解析引用和工作方式。只有真实提交才调用 work.commit。
 */
export function prepareMessage(core: Core, thread: Target, command: Send, direct: boolean, fresh: boolean) {
  const files = decodeFiles(command.files ?? []);
  const capabilities = core.capabilities(thread.driverId);
  const { model, effort, workMode, approvedPlan } = command;
  if ((model || effort !== undefined) && !direct) {
    return {error:{code:'conflict' as const, message:'请等当前回合结束后再切换模型'}};
  }
  if (!direct && files.images.length) {
    return {error:{code:'conflict' as const, message:'请等当前回合结束后再发送图片'}};
  }
  const rich = model || effort !== undefined || command.files || command.mentions || workMode || approvedPlan;
  const composed = rich ? composeMessage({
    text: command.text, model, attachments: [...files.records.keys()], mentions: command.mentions,
  }, {
    threadId: thread.id, currentModel: thread.model, capabilities: { supportsImageInput: capabilities?.supportsImageInput ?? false },
    attachmentOf: id => files.records.get(id) ?? null,
    threadOf: id => {
      const source = core.store.getThread(id);
      if (!source || isTerminal(core.capabilities(source.driverId))) return null;
      return { id, title: source.title, events: () => core.store.readEvents(id, Math.max(1, source.lastSeq - 499), 500) };
    },
  }) : null;
  if (composed && !composed.ok) return {error:{code:composed.code, message:composed.message}};
  const work = prepareWork(core,thread,command,direct,fresh,composed?.prompt ?? command.text);
  if ('error' in work) return work;
  return {work, composed, images:files.images};
}
