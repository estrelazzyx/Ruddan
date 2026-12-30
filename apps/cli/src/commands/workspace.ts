/** DP-11 FR-OPS-08。检查点操作与工作树的安装许可复用界面的服务端方法。 */
import type { WorktreeInstallation } from '@marina/contracts';
import { text } from '../args.ts';
import { call, required, withThread } from './thread-context.ts';
import type { CommandContext, Leaf } from '../context.ts';
import { CliError, usageError } from '../errors.ts';
import { formatTime, succeed } from '../output.ts';
import type { Group } from './index.ts';

const positionals = [{ name: '线程', required: true, help: '完整的线程标识或唯一前缀' }];

function localOnly(context: CommandContext) {
  if (context.target.kind !== 'local') {
    throw new CliError('permission_denied', '请在运行服务的主机上查看或管理项目安装许可');
  }
}

const list: Leaf = {
  path: ['checkpoint', 'list'],
  spec: { summary: '列出检查点和待补存回合。', usage: 'checkpoint list <线程>', flags: {}, positionals },
  run: context => withThread(context, 'checkpoint list', async (caller, threadId) => {
    const data = await call(caller, 'checkpoint.list', { threadId }, 'read');
    const next = [];
    if (data.pending) next.push('排除写入问题后，在同一环境执行 ruddan checkpoint retry ' + threadId + ' --turn ' + data.pending.turnId);
    if (data.interrupted) next.push('上次回滚被中断，请在本机线程页核对备份和当前工作树。');
    return succeed(context, { threadId, ...data }, result => {
      context.sink.out('线程 ' + threadId);
      if (!result.checkpoints.length) context.sink.out('还没有已保存的检查点。');
      for (const point of result.checkpoints) {
        const files = point.filesChanged === undefined ? '' : ' · ' + point.filesChanged + ' 个文件';
        context.sink.out('#' + point.seq + ' · ' + formatTime(point.createdAt) + ' · 回合 ' + (point.turnId ?? '—') +
          files + ' · ' + JSON.stringify(point.label));
      }
      if (result.pending) context.sink.out('待补存回合 ' + result.pending.turnId + ' · ' + formatTime(result.pending.since));
      if (result.interrupted) context.sink.out('回滚中断，备份编号 ' + result.interrupted.backupId);
    }, next);
  }),
};

const retry: Leaf = {
  path: ['checkpoint', 'retry'],
  spec: {
    summary: '补存指定回合的更改。成功后队列可继续，原任务不会重发。',
    usage: 'checkpoint retry <线程> --turn 回合编号 [--idempotency-key 键]',
    flags: {
      turn: { kind: 'string', value: '回合编号', help: '使用 checkpoint list 列出的待补存回合编号' },
      'idempotency-key': { kind: 'string', value: '键', help: '同一次操作的重试使用相同的键' },
    },
    positionals,
  },
  async run(context) {
    const turnId = required(context, 'turn');
    const key = text(context.args, 'idempotency-key');
    if (key !== undefined && !key.trim()) throw usageError('幂等键不能为空', context.command);
    return withThread(context, 'checkpoint list', async (caller, threadId) => {
      const receipt = await call(caller, 'checkpoint.retry', { threadId, turnId, ...(key ? { commandId: key } : {}) }, 'write');
      return succeed(context, { threadId, turnId, ...receipt }, data => {
        context.sink.out('回合 ' + turnId + ' 已完成补存。回执 ' + data.commandId);
        if (data.warning) context.sink.out(data.warning);
      }, ['在同一环境核对 ruddan checkpoint list ' + threadId]);
    });
  },
};

const states: Record<WorktreeInstallation['state'], string> = {
  'not-needed': '无需安装', 'pending-approval': '等待批准', pending: '等待安装',
  running: '正在安装', done: '已完成', failed: '安装失败', unavailable: '无法核对',
};

const info: Leaf = {
  path: ['workspace', 'install-info'],
  spec: { summary: '在本机核对工作树、安装参数和当前批准。', usage: 'workspace install-info <线程>', flags: {}, positionals },
  async run(context) {
    localOnly(context);
    return withThread(context, 'workspace install-info', async (caller, threadId) => {
      const data = await call(caller, 'workspace.installInfo', { threadId }, 'read');
      const next = [];
      if (data.command && data.version && (data.approved || data.state === 'pending-approval')) {
        next.push('核对项目和全部参数后，如需' + (data.approved ? '撤销' : '批准') + '，使用 ruddan workspace ' +
          (data.approved ? 'revoke-install ' : 'approve-install ') + threadId + ' --expected-version ' + data.version);
      }
      return succeed(context, data, row => {
        context.sink.out('项目 ' + row.projectRoot);
        context.sink.out('工作树 ' + row.cwd);
        context.sink.out('状态 ' + states[row.state] + (row.approved ? ' · 已批准' : ''));
        if (row.problem) context.sink.out('需核对 ' + ({ directory: '工作树目录', config: '项目配置', interrupted: '中断的安装' })[row.problem]);
        if (row.command) context.sink.out('安装参数 ' + JSON.stringify(row.command));
        if (row.version) context.sink.out('版本 ' + row.version);
      }, next);
    });
  },
};

function permission(approve: boolean): Leaf {
  const name = approve ? 'approve-install' : 'revoke-install';
  const label = approve ? '批准' : '撤销';
  return {
    path: ['workspace', name],
    spec: {
      summary: label + '所见项目的这组安装参数。只修改许可，不启动或终止安装。',
      usage: 'workspace ' + name + ' <线程> --expected-version 版本',
      flags: { 'expected-version': { kind: 'string', value: '版本', help: '以本机 install-info 核对过的版本为准' } },
      positionals,
    },
    async run(context) {
      localOnly(context);
      const expectedVersion = required(context, 'expected-version');
      return withThread(context, 'workspace install-info', async (caller, threadId) => {
        const current = await call(caller, 'workspace.installInfo', { threadId }, 'read');
        const review = '重新核对 ruddan workspace install-info ' + threadId;
        if (current.version !== expectedVersion || !current.command || current.approved === approve) {
          throw new CliError('conflict', '安装配置、工作树或批准状态已更改');
        }
        const seen = { threadId, command: current.command, expectedVersion };
        const result = approve
          ? await call(caller, 'project.approveCommand', { ...seen, projectRoot: current.projectRoot, kind: 'install' }, 'write')
          : await call(caller, 'workspace.revokeInstall', seen, 'write');
        return succeed(context, { ...result, threadId, approved: approve },
          () => context.sink.out('已' + label + '该项目的安装许可。'), [review]);
      });
    },
  };
}

export const checkpointGroup: Group = {
  name: 'checkpoint', summary: '列出检查点，补存指定的失败回合。', usage: 'checkpoint <list|retry> …',
  detail: ['用 ruddan checkpoint list <线程> 核对当前回合。'], leaves: [list, retry],
};
export const workspaceGroup: Group = {
  name: 'workspace', summary: '在本机核对和管理项目安装许可。',
  usage: 'workspace <install-info|approve-install|revoke-install> …',
  detail: ['许可适用于项目中完全相同的安装参数。请先核对项目目录、工作树与完整参数。'],
  leaves: [info, permission(true), permission(false)],
};
