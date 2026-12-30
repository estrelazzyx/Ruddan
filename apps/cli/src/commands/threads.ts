/**
 * ruddan thread 与 ruddan inbox：只读的几个视图（FR-THR、FR-INB）。
 *
 * 这些只是把服务端的数据原样列出来；处理待办（批准、回答）要在界面上做，
 * 或者用 `ruddan rpc` 直接调契约里的方法（thread.respond、inbox.resolve）。
 */
import type { InboxEntry, InboxKind, InboxListing, ThreadSummary } from '@marina/contracts';
import { board, moveCard } from './board.ts';
import { flag, list, text } from '../args.ts';
import type { CommandContext, Leaf } from '../context.ts';
import { withCaller } from '../context.ts';
import { select, usageError } from '../errors.ts';
import { formatTime, pad, succeed, untilText } from '../output.ts';

const KIND_LABEL: Readonly<Record<InboxKind, string>> = {
  approval: '待审批',
  question: '待回答',
  waiting: '等太久了',
  review: '待审查',
  failed: '失败',
};
const KINDS: readonly InboxKind[] = ['approval', 'question', 'waiting', 'review', 'failed'];
const short = (id: string): string => (id.length <= 12 ? id : `${id.slice(0, 12)}…`);
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

const limitOf = (raw: string | undefined, fallback: number, command: string): number => {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 1_000) throw usageError('--limit 要是 1 到 1000 的整数', command);
  return value;
};

const listThreads: Leaf = {
  path: ['thread', 'list'],
  spec: {
    summary: '列出线程（默认不含已归档的）。',
    usage: 'thread list [--all] [--limit 条数]',
    flags: {
      all: { kind: 'boolean', help: '连已归档的也列出来' },
      limit: { kind: 'string', value: '条数', help: '最多列多少条。默认 50' },
    },
  },
  async run(context) {
    const limit = limitOf(text(context.args, 'limit'), 50, 'thread list');
    const result = (await withCaller(context, (caller) => caller.call('thread.list', { includeArchived: flag(context.args, 'all') }))) as {
      threads: ThreadSummary[];
    };
    const data = { threads: result.threads.slice(0, limit), total: result.threads.length };
    return succeed(
      context,
      data,
      (value) => {
        if (value.total === 0) {
          context.sink.out('还没有线程。');
          return;
        }
        context.sink.out(`  ${pad('标识', 16)}${pad('状态', 14)}${pad('模式', 14)}${pad('待办', 6)}${pad('更新时间', 18)}标题`);
        for (const thread of value.threads) {
          const status = thread.statusReason === null ? thread.status : `${thread.status} (${thread.statusReason})`;
          context.sink.out(
            `  ${pad(short(thread.id), 16)}${pad(clip(status, 13), 14)}${pad(thread.mode, 14)}${pad(String(thread.openInboxCount), 6)}${pad(formatTime(thread.updatedAt), 18)}${thread.isPinned ? '★ ' : ''}${thread.isArchived ? '[已归档] ' : ''}${thread.title || '（没有标题）'}`,
          );
        }
      },
      data.total > data.threads.length ? [`只列了前 ${data.threads.length} 条，共 ${data.total} 条。全要：加 --limit，或者用 --json`] : [],
    );
  },
};

const get: Leaf = {
  path: ['thread', 'get'],
  spec: {
    summary: '看一个线程的详情。标识写前几位就行，只要对得上唯一一个。',
    usage: 'thread get <线程>',
    flags: {},
    positionals: [{ name: '线程', required: true }],
  },
  async run(context) {
    const selector = context.args.positionals[0] ?? '';
    return withCaller(context, async (caller) => {
      const listing = (await caller.call('thread.list', { includeArchived: true })) as { threads: Pick<ThreadSummary, 'id'>[] };
      const thread = select(listing.threads, selector, '线程');
      const value = (await caller.call('thread.get', { threadId: thread.id })) as { thread: ThreadSummary };
      return succeed(
        context,
        value.thread,
        (data) => {
          const line = (label: string, text: string): void => context.sink.out(`${pad(label, 12)}${text}`);
          line('线程', data.id);
          line('标题', data.title || '（没有标题）');
          line('状态', `${data.status}${data.statusReason === null ? '' : `（${data.statusReason}）`}${data.sessionAlive ? '' : '；现在没有活着的会话'}`);
          line('模式', data.mode);
          line('目录', data.cwd);
          if (data.branch !== null) line('分支', data.branch);
          if (data.projectTitle !== null) line('项目', data.projectTitle);
          if (data.model !== null) line('模型', data.model);
          line('待办', String(data.openInboxCount));
          line('更新时间', formatTime(data.updatedAt));
          if (data.isArchived) line('归档', '已归档');
        },
        value.thread.openInboxCount > 0 ? ['处理它的待办：ruddan inbox list'] : [],
      );
    });
  },
};

const listInbox: Leaf = {
  path: ['inbox', 'list'],
  spec: {
    summary: '列出等你处理的事：待审批、待回答、待审查、失败、等太久了（FR-INB-01）。',
    usage: 'inbox list [--kind 类型]... [--snoozed]',
    flags: {
      kind: { kind: 'repeatable', value: '类型', help: `只看这几类（可以写多次）：${KINDS.join('、')}` },
      snoozed: { kind: 'boolean', help: '连暂时收起的也列出来' },
    },
  },
  async run(context) {
    const kinds = list(context.args, 'kind') as InboxKind[];
    for (const kind of kinds) {
      if (!(KINDS as readonly string[]).includes(kind)) throw usageError(`不认识类型「${kind}」。可选：${KINDS.join('、')}`, 'inbox list');
    }
    const listing = (await withCaller(context, (caller) =>
      caller.call('inbox.list', { includeSnoozed: flag(context.args, 'snoozed'), ...(kinds.length > 0 ? { kinds } : {}) }),
    )) as InboxListing;
    return succeed(
      context,
      listing,
      (value) => {
        if (value.items.length === 0) {
          context.sink.out('没有等你处理的事。');
          return;
        }
        context.sink.out(`  ${pad('标识', 18)}${pad('类型', 10)}${pad('等了', 16)}${pad('线程', 16)}摘要`);
        for (const item of value.items as InboxEntry[]) {
          context.sink.out(
            `  ${pad(short(item.id), 18)}${pad(KIND_LABEL[item.kind], 10)}${pad(untilText(Date.now() - item.waitedMs).replace('已过去 ', ''), 16)}${pad(short(item.threadId), 16)}${clip(item.summary || item.threadTitle, 60)}`,
          );
        }
      },
      ['在界面的「收件箱」里处理；脚本里用 ruddan rpc inbox.resolve（见 ruddan rpc --help）'],
    );
  },
};

export const threadGroup = {
  summary: '列出对话、查看详情和调整看板排列。',
  usage: 'thread <list|get|board|move> …',
  detail: ['每条子命令的用法：ruddan thread <子命令> --help'],
};

export const inboxGroup = {
  summary: '待办：list 列出等你处理的事。',
  usage: 'inbox list …',
  detail: ['用法：ruddan inbox list --help'],
};

export const threadLeaves: Leaf[] = [listThreads, get, board, moveCard];
export const inboxLeaves: Leaf[] = [listInbox];
