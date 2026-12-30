/** DP-11、FR-ORG-01/10/11。使用对话页的同一套委派接口和尝试编号。 */
import { randomUUID } from 'node:crypto';
import type { DelegationControl, DelegationMessage, DelegationTask } from '@marina/contracts';
import { flag, text } from '../args.ts';
import type { Caller } from '../client.ts';
import type { CommandContext, Leaf } from '../context.ts';
import { CliError, select, usageError } from '../errors.ts';
import { succeed } from '../output.ts';
import type { Group } from './index.ts';
import { call, required, withThread } from './thread-context.ts';

const thread = { name: '线程', required: true, help: '线程标识或唯一前缀' };
const task = { name: '任务', required: true, help: '委派任务标识或唯一前缀' };
const key = { kind: 'string', value: '键', help: '仅在重试完全相同的请求时沿用此键' } as const;
const attempt = { kind: 'string', value: '尝试', help: '第几次尝试（例如 2），也可用完整标识。不会改选新尝试' } as const;
const change = { attempt, 'idempotency-key': key };
const read = 'delegate list';

const labels: Record<DelegationTask['state'], string> = {
  pending: '待启动', starting: '启动中', running: '进行中', waiting: '等待处理', stopping: '停止中',
  completed: '已完成', stopped: '已停止', failed: '失败', circuitOpen: '已熔断', unknown: '状态未知',
};
const receipts: Record<DelegationMessage['delivery'], string> = {
  pending: '等待送达', delivered: '已送达', mailbox: '未确认送达，仅留存',
};

// 只处理终端显示。机器回执保留原文。
const line = (value: string) => value.replace(/[\p{Cc}\u2028\u2029]/gu, ' ');
const next = (threadId: string) => 'ruddan delegate list ' + threadId;

function commandId(context: CommandContext) {
  const id = text(context.args, 'idempotency-key') ?? randomUUID();
  if (!id.trim() || id.length > 128 || /\p{Cc}/u.test(id)) throw usageError('操作标识须为 1 到 128 个可见字符', context.command);
  return id;
}

function content(context: CommandContext, index: number, max: number) {
  const value = context.args.positionals[index]?.trim();
  if (!value || value.length > max) throw usageError('请填写 1 到 ' + max + ' 个字符的正文', context.command);
  return value;
}

function describe(context: CommandContext, row: DelegationTask) {
  const current = row.attempts.at(-1);
  const state = row.waitingForInstall ? (row.installReady ? '待继续' : '待安装') : row.waitingForCheckpoint ? '待补存' : labels[row.state];
  context.sink.out(state + ' · ' + line(row.title) + ' · ' + row.taskId);
  context.sink.out('  ' + [row.driverId, row.model, row.effort && '推理强度 ' + row.effort, row.worktree === 'new' ? '独立工作树' : row.worktree === 'parent' ? '主对话目录' : '项目根目录'].filter(Boolean).map(s => line(s!)).join(' · '));
  if (current) context.sink.out('  第 ' + current.n + ' 次尝试 ' + current.id);
  if (row.childThreadId) context.sink.out('  子对话 ' + row.childThreadId);
  if (row.reason) context.sink.out('  ' + line(row.reason));
  if (row.waitingForInstall && row.childThreadId && current) {
    context.sink.out('  ruddan workspace install-info ' + row.childThreadId);
    context.sink.out((row.installReady ? '  继续任务  ' : '  核准后继续  ') + 'ruddan delegate retry ' + row.parentThreadId + ' ' + row.taskId + ' --attempt ' + current.n);
  }
  if (row.waitingForCheckpoint && row.childThreadId) context.sink.out('  ruddan checkpoint list ' + row.childThreadId);
  if (row.result) context.sink.out('  结果摘录 ' + line(row.result));
}

function report(context: CommandContext, threadId: string, id: string, row: DelegationTask) {
  return succeed(context, { threadId, commandId: id, task: row }, () => {
    describe(context, row);
    context.sink.out('操作标识 ' + id);
  }, [next(threadId)]);
}

const list: Leaf = {
  path: ['delegate', 'list'],
  spec: {
    summary: '查看父子任务、当前尝试和交付情况。',
    usage: 'delegate list <线程> [--messages]',
    positionals: [thread],
    flags: { messages: { kind: 'boolean', help: '包含最近 100 条协作消息的正文与回执' } },
  },
  run: context => withThread(context, read, async (caller, threadId) => {
    const { messages, ...view } = await call(caller, 'delegation.list', { threadId }, 'read');
    const include = flag(context.args, 'messages');
    return succeed(context, { threadId, ...view, ...(include ? { messages } : {}) }, data => {
      if (data.parent) {
        context.sink.out('收到的任务 · 父对话 ' + data.parent.parentThreadId);
        describe(context, data.parent);
      }
      context.sink.out('已委派 ' + data.tasks.length + ' 项');
      for (const row of data.tasks) describe(context, row);
      for (const m of data.messages ?? []) {
        const direction = m.fromThreadId === threadId ? '发出' : '收到';
        context.sink.out([direction, m.taskId, m.attemptId, receipts[m.delivery], line(m.text)].filter(Boolean).join(' · '));
      }
    });
  }),
};

const create: Leaf = {
  path: ['delegate', 'create'],
  spec: {
    summary: '在当前环境委派一项受监督的任务。',
    usage: 'delegate create <线程> <任务说明> --agent 智能体 [--model 模型] [--effort 强度] [--worktree parent|root|new]',
    positionals: [thread, { name: '任务说明', required: true }],
    flags: {
      agent: { kind: 'string', value: '智能体', help: '主机已配置的智能体标识，例如 codex' },
      model: { kind: 'string', value: '模型', help: '指定模型，省略时采用智能体默认模型' },
      effort: { kind: 'string', value: '强度', help: '指定模型支持的推理强度，例如 high。省略时使用程序默认，重试沿用原值' },
      instance: { kind: 'string', value: '账号', help: '使用该智能体已配置的账号标识' },
      title: { kind: 'string', value: '标题', help: '看板和任务列表里的标题' },
      worktree: { kind: 'string', value: '位置', help: 'parent 使用主对话目录，root 使用项目根，new 新建独立 Git 工作树' },
      'idempotency-key': key,
    },
    detail: ['默认使用主对话目录，包含在该目录内未提交的文件。回执表示请求的处理结果，使用 delegate list 查看实际进展。'],
  },
  run(context) {
    const driverId = required(context, 'agent');
    const prompt = content(context, 1, 60_000);
    const args = context.args;
    const worktree = text(args, 'worktree');
    if (worktree !== undefined && worktree !== 'parent' && worktree !== 'root' && worktree !== 'new') {
      throw usageError('--worktree 只接受 parent、root 或 new', context.command);
    }
    const id = commandId(context);
    return withThread(context, { command: read, commandId: id }, async (caller, threadId) => {
      const result = await call(caller, 'delegation.create', {
        threadId, commandId: id, driverId, prompt, worktree, title: text(args, 'title'),
        providerInstanceId: text(args, 'instance'), model: text(args, 'model'), effort: text(args, 'effort'),
      }, 'write');
      return report(context, threadId, id, result.task);
    });
  },
};

// 查询和操作使用同一条连接。保留用户核对过的尝试，即使刷新列表后已有新尝试。
async function locate(caller: Caller, threadId: string, token: string, target: string, includeParent: boolean) {
  const view = await call(caller, 'delegation.list', { threadId }, 'read');
  const rows = includeParent && view.parent ? [...view.tasks, view.parent] : view.tasks;
  try {
    const { row } = select(rows.map(row => ({ id: row.taskId, row })), token, '任务');
    const selected = row.attempts.find(a => String(a.n) === target || a.id === target);
    if (!selected) throw usageError('请填写尝试次数或完整的尝试标识', 'delegate list');
    return { taskId: row.taskId, attemptId: selected.id };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw new CliError(error.code, error.message, { usage: error.usage, hint: next(threadId) });
  }
}

const message: Leaf = {
  path: ['delegate', 'message'],
  spec: {
    summary: '给直属父对话或子对话留言，不能代替审批。',
    usage: 'delegate message <线程> <任务> <正文> --attempt 尝试',
    positionals: [thread, task, { name: '正文', required: true }], flags: change,
    detail: ['第一个参数是发信对话。任务忙时等待送达，回执未知时先核对记录。'],
  },
  run(context) {
    const body = content(context, 2, 16_000);
    const target = required(context, 'attempt');
    const id = commandId(context);
    return withThread(context, { command: read, commandId: id }, async (caller, threadId) => {
      const selection = await locate(caller, threadId, context.args.positionals[1]!, target, true);
      const result = await call(caller, 'delegation.message', {
        ...selection, threadId, commandId: id, text: body,
      }, 'write');
      return succeed(context, { threadId, commandId: id, message: result.message }, data => {
        context.sink.out(receipts[data.message.delivery] + ' · ' + data.message.id);
        context.sink.out('操作标识 ' + id);
      }, [next(threadId) + ' --messages']);
    });
  },
};

type Action = DelegationControl['action'];
const options = [
  ['stop', 'stop', '请求停止指定尝试及其子任务。'],
  ['retry', 'retry', '继续已核准安装的任务，或为失败和已复位的任务启动一次新尝试。'],
  ['reset', 'reset', '人工解除连续启动失败的熔断，保持待启动。'],
  ['confirm-running', 'confirmRunning', '人工核实状态未知的任务仍在运行。'],
  ['confirm-stopped', 'confirmStopped', '根据已核实的退出码确认任务已停止。'],
] as const satisfies ReadonlyArray<readonly [string, Action, string]>;

function control(name: string, action: Action, summary: string): Leaf {
  const needsCode = action === 'confirmStopped';
  return {
    path: ['delegate', name],
    spec: {
      summary,
      usage: 'delegate ' + name + ' <线程> <任务> --attempt 尝试' + (needsCode ? ' --exit-code 退出码' : ''),
      positionals: [thread, task],
      flags: {
        ...change,
        ...(needsCode ? { 'exit-code': { kind: 'string' as const, value: '退出码', help: '实际观察到的有符号 32 位退出码' } } : {}),
      },
      detail: [action.startsWith('confirm') ? '请先在主机上核实进程。超时或没有输出都不能证明进程已退出。'
        : '从父对话操作。请先用 delegate list 核对任务及尝试编号。'],
    },
    run(context) {
      const target = required(context, 'attempt');
      const id = commandId(context);
      let exitCode: number | undefined;
      if (needsCode) {
        const value = required(context, 'exit-code');
        exitCode = Number(value);
        if (!/^-?\d+$/.test(value) || exitCode < -2147483648 || exitCode > 2147483647) {
          throw usageError('退出码必须是有符号 32 位整数', context.command);
        }
      }
      return withThread(context, { command: read, commandId: id }, async (caller, threadId) => {
        const selection = await locate(caller, threadId, context.args.positionals[1]!, target, false);
        const result = await call(caller, 'delegation.control', {
          ...selection, threadId, commandId: id, action, ...(needsCode ? { exitCode } : {}),
        }, 'write');
        return report(context, threadId, id, result.task);
      });
    },
  };
}

export const delegationGroup: Group = {
  name: 'delegate',
  summary: '委派任务、核对尝试和收发协作消息。',
  usage: 'delegate <子命令> [参数]',
  detail: [
    '线程和任务可用唯一前缀。尝试可填序号或完整标识。在同一环境操作，使用 --json 获取脚本回执。',
    '先用 ruddan thread list 找到对话，再用 ruddan delegate list <线程> 查看一次尝试的编号。',
    '写操作支持 --idempotency-key。结果不明时先查看任务，重试同一请求应沿用原键和参数。',
  ],
  leaves: [list, create, message, ...options.map(([name, action, summary]) => control(name, action, summary))],
};
