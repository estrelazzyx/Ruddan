import { createHash } from 'node:crypto';
import { RpcError, type DelegateTaskInput, type DelegationMessage, type DelegationTask } from '@marina/contracts';
import { TaskLedger, type Task } from '@marina/delegation-core/task';
import type { Orchestrator } from '../orchestrator/index.ts';
import { backgroundReason, restartWhenFree } from '../orchestrator/background.ts';
import type { Sink } from '../orchestrator/core.ts';

interface RaceTurn {
  turn: number;
  start_head: string;
  start_tree: string;
  end_head: string;
  end_tree: string;
}

export interface RecordTask {
  task: Task;
  taskNumber?: number;
  input: DelegateTaskInput;
  /** 绑定最初的工作树登记，失败重试不能换到同名新目录。 */
  sharedTreeId?: string;
  /** 只由服务端在竞速事务中绑定。重试时沿用最初的共同起点。 */
  race?: { id: string; commit: string; ref: string; turn?: number; delivered?: RaceTurn };
  child: string | null;
  result: string | null;
  created: number;
  updated: number;
  cursor: number;
  first: number;
  /** 本次尝试已收到结束信号，在补存检查点后才回填结果。 */
  saving?: boolean;
  /** 即使一次尝试失败，也保留各次尝试对应的线程。 */
  workers: string[];
}

export function ledgerFor(row: RecordTask, now: number) {
  const ledger = new TaskLedger({ now: () => now });
  ledger.restore({ tasks: [row.task], unacked: [] });
  return ledger;
}

export function view(row: RecordTask): DelegationTask {
  const { task, input } = row;
  return {
    taskId: task.id, ...(row.taskNumber && { taskNumber: row.taskNumber }), parentTaskId: task.parentTaskId, parentThreadId: input.threadId,
    childThreadId: row.child, driverId: input.driverId, instanceId: input.providerInstanceId ?? null,
    model: input.model ?? null, effort: input.effort ?? null, worktree: input.worktree ?? 'root',
    title: task.title, state: task.state, reason: task.reason, result: row.result,
    ...(awaitingInstall(task) ? { waitingForInstall: true } : {}),
    ...(task.state === 'waiting' && row.saving ? { waitingForCheckpoint: true } : {}),
    consecutiveStartFailures: task.consecutiveStartFailures, createdAt: row.created, updatedAt: row.updated,
    // 旧记录中等待状态只写在任务上，历史尝试不受影响。
    attempts: task.attempts.map(({ id, n, state, startedAt, endedAt, unproven }, index) => ({
      id, n, startedAt, endedAt, unproven,
      state: task.state === 'waiting' && index === task.attempts.length - 1 && (state === 'running' || state === 'starting') ? 'waiting' : state,
    })),
  };
}

// 安装确认发生在首条消息入队之前，普通审批的尝试已经进入 running 或 waiting。
export const awaitingInstall = (task: Task) => task.state === 'waiting' && task.attempts.at(-1)?.state === 'starting';
export const holding = (task: Task) => ['starting','running','waiting','stopping','unknown'].includes(task.state);
export const latest = (record: RecordTask) => record.task.attempts.at(-1)!;

const describe = {
  pending: '已复位，等待重试', starting: '启动中', running: '执行中', waiting: '等待处理',
  stopping: '正在停止', stopped: '已停止', completed: '已完成', failed: '失败', circuitOpen: '启动已熔断', unknown: '状态未知',
} as const;

export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class TaskJournal {
  readonly core: Orchestrator;
  readonly db;
  readonly receiptNotices = new Map<string, { sent: number; stored: number }>();
  constructor(core: Orchestrator) {
    this.core = core;
    this.db = core.store.db.raw;
    core.store.db.ensureSchema('delegation', [`
      CREATE TABLE delegated_tasks (
        id TEXT PRIMARY KEY, parent TEXT NOT NULL REFERENCES threads(id),
        child TEXT UNIQUE REFERENCES threads(id), data TEXT NOT NULL, updated INTEGER NOT NULL
      );
      CREATE INDEX delegated_parent ON delegated_tasks(parent,updated);
      CREATE TABLE managed_agents (
        thread TEXT PRIMARY KEY REFERENCES threads(id), source TEXT NOT NULL, owner TEXT NOT NULL
      );
      CREATE TABLE delegation_actions (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE TABLE delegation_mail (
        id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES delegated_tasks(id),
        sender TEXT NOT NULL REFERENCES threads(id), recipient TEXT NOT NULL REFERENCES threads(id),
        text TEXT NOT NULL, created INTEGER NOT NULL, delivery TEXT NOT NULL
      );
      CREATE INDEX delegation_mail_recipient ON delegation_mail(recipient,created);
      CREATE INDEX delegation_mail_sender ON delegation_mail(sender,created);
      CREATE TABLE delegation_completions (
        task TEXT NOT NULL, attempt TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(task,attempt)
      );
    `, `
      CREATE TABLE delegation_mail_attempts (
        letter TEXT PRIMARY KEY REFERENCES delegation_mail(id) ON DELETE CASCADE, attempt TEXT NOT NULL
      );
    `]);
  }

  byId(id: string): RecordTask {
    const row = this.db.prepare('SELECT data FROM delegated_tasks WHERE id=?').get(id);
    if (!row) throw new RpcError('not_found', '未找到委派任务。');
    return JSON.parse(String(row.data)) as RecordTask;
  }

  byChild(threadId: string): RecordTask | null {
    const data = this.db.prepare('SELECT data FROM delegated_tasks WHERE child=?').get(threadId);
    return data ? JSON.parse(String(data.data)) as RecordTask : null;
  }

  children(threadId: string): RecordTask[] {
    return this.db.prepare('SELECT data FROM delegated_tasks WHERE parent=? ORDER BY updated DESC,rowid DESC')
      .all(threadId).map(r => JSON.parse(String(r.data)) as RecordTask);
  }

  mail(threadId: string): DelegationMessage[] {
    return this.db.prepare('SELECT id, task AS taskId, sender AS fromThreadId, recipient AS toThreadId, text, ' +
      'created AS createdAt, delivery, attempt AS attemptId FROM delegation_mail LEFT JOIN delegation_mail_attempts ON letter=id ' +
      'WHERE sender=? OR recipient=? ORDER BY created DESC,delegation_mail.rowid DESC LIMIT 100')
      .all(threadId, threadId).reverse() as unknown as DelegationMessage[];
  }

  replay(id: string, data: unknown): string | undefined {
    const entry = this.db.prepare('SELECT fingerprint,result FROM delegation_actions WHERE id=?').get(id);
    if (!entry) return;
    if (entry.fingerprint !== fingerprint(data)) throw new RpcError('conflict', '同一个操作标识不能用于不同任务。');
    return String(entry.result);
  }

  remember(id: string, data: unknown, result: string) {
    this.db.prepare('INSERT INTO delegation_actions VALUES(?,?,?)').run(id, fingerprint(data), result);
  }

  write(row: RecordTask) {
    this.db.prepare('INSERT INTO delegated_tasks(id,parent,child,data,updated) VALUES(?,?,?,?,?) ' +
      'ON CONFLICT(id) DO UPDATE SET child=excluded.child, data=excluded.data, updated=excluded.updated')
      .run(row.task.id, row.input.threadId, row.child, JSON.stringify(row), row.updated);
  }

  /** 只取此次尝试绑定的完整回合。子对话继续聊天会替换 review_turn。 */
  raceTurn(row: RecordTask): RaceTurn | undefined {
    if (!row.race?.turn || !row.child) return;
    return this.db.prepare(
      'SELECT r.turn,r.start_head,r.start_tree,r.end_head,r.end_tree FROM review_turn r ' +
      'JOIN threads t ON t.id=r.thread_id AND t.turn_count=r.turn WHERE r.thread_id=? AND r.turn=? ' +
      'AND r.start_head IS NOT NULL AND r.end_head IS NOT NULL AND r.end_tree IS NOT NULL ' +
      'AND NOT EXISTS (SELECT 1 FROM pending_checkpoints WHERE thread_id=r.thread_id)'
    ).get(row.child, row.race.turn) as RaceTurn | undefined;
  }

  /** 状态、父子提示、父线程忙闲和完成去重在同一 SQLite 事务里交付。 */
  transition(row: RecordTask, ledger: TaskLedger, sink: Sink) {
    const old = row.task;
    const task = ledger.get(old.id)!;
    const parent = row.input.threadId;
    // 首次派发和写入在同一事务中，批量竞速也逐项占号。归档仍保留任务。
    // 不为旧任务或重试重新分号，也不使用按最近活动排序的列表下标。
    if (!old.attempts.length && !row.taskNumber) {
      const count = this.db.prepare('SELECT count(*) AS n FROM delegated_tasks WHERE parent=?').get(parent)!;
      row.taskNumber = Number(count.n) + 1;
    }
    row.task = task;
    row.updated = sink.at;
    const thread = this.core.store.getThread(parent)!;
    const attempt = latest(row);
    if (!holding(old) && holding(task)) {
      const event = sink.add(parent, { type: 'background.started', name: task.title,
        delegation: { taskId: task.id, attemptId: attempt.id } });
      this.db.prepare('INSERT INTO delegation_holds(task,parent,seq) VALUES(?,?,?)').run(task.id, parent, event.seq);
      // 重试只清除此任务的失败。其他子任务与提供方自己的后台任务独立结算。
      this.db.prepare('DELETE FROM delegation_issues WHERE task=?').run(task.id);
      if (thread.statusReason === 'turn:completed' || thread.statusReason === 'background:incomplete' ||
          thread.statusReason?.startsWith('verify:')) {
        sink.setState(parent, 'idle', 'background:running');
      }
    } else if (holding(old) && !holding(task)) {
      const hold = this.db.prepare('DELETE FROM delegation_holds WHERE task=? RETURNING seq').get(task.id);
      if (hold) {
        sink.add(parent, { type: 'background.ended', startedSeq: Number(hold.seq),
          outcome: task.state === 'completed' ? 'ended' : task.state === 'stopped' ? 'interrupted' : 'failed' });
        if (task.state !== 'completed') {
          this.db.prepare('INSERT OR REPLACE INTO delegation_issues(task,parent,turn) SELECT ?,id,turn_count FROM threads WHERE id=?')
            .run(task.id, parent);
        }
        if (thread.statusReason === 'background:running') {
          const reason = backgroundReason(this.core.store.db, parent);
          if (reason !== 'background:running') sink.setState(parent, 'idle', reason);
        }
        restartWhenFree(this.core, parent, sink);
      }
    }
    const finished = ledger.unackedCompletions()[0];
    const label = row.taskNumber ? '#' + row.taskNumber + ' · ' : '';
    const phase = awaitingInstall(task) ? '等待安装确认' : describe[task.state];
    const text = '[Ruddan] ' + label + task.title + ' · ' + phase + ' · 第 ' + attempt.n + ' 次尝试';
    if (finished) {
      if (row.race && task.state === 'completed') {
        // 与任务回执一起留存 Git 对象号，不复制正文，不把后续对话当作这次交付。
        const turn = this.raceTurn(row);
        if (turn) row.race.delivered = turn;
      }
      const exists = this.db.prepare('SELECT 1 FROM delegation_completions WHERE task=? AND attempt=?')
        .get(finished.taskId, finished.attemptId);
      if (!exists) {
        const event = sink.add(parent, { type: 'notice', message: text,
          completedTask: { taskId: finished.taskId, attemptId: finished.attemptId } });
        this.db.prepare('INSERT INTO delegation_completions VALUES(?,?,?)').run(finished.taskId, finished.attemptId, event.seq);
      }
      ledger.ackCompletion(task.id);
    } else sink.add(parent, { type: 'notice', message: text,
      taskProgress: { taskId:task.id, ...(row.taskNumber && { taskNumber: row.taskNumber }),
        ...(task.state === 'waiting' && row.saving ? { waitingForCheckpoint: true as const } : {}),
        ...(awaitingInstall(task) ? { waitingForInstall: true as const } : {}),
        attemptId:attempt.id, state:task.state, attempt:attempt.n } });
    if (row.child) sink.add(row.child, { type: 'notice', message: '[Ruddan] 子任务 · ' + phase });
    this.write(row);
  }
}
