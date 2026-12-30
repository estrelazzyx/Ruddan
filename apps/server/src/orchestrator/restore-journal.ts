import type { CommandReceipt, EventEnvelope } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { Checkpoint } from '../workspace/checkpoints.ts';
import { checkoutVersion, restoreIdentity } from '../workspace/restore-git.ts';
import { Sink, type Core } from './core.ts';
import { positions, putPosition, type Position } from './positions.ts';

interface Intent {
  thread_id: string;
  command_id: string;
  target: number;
  backup: number;
  session_id: string;
  previous_id: string | null;
  before_state: string;
  after_state: string | null;
}

export function pendingRestore(db: Db, threadId: string): Intent | undefined {
  return db.raw.prepare('SELECT * FROM checkpoint_restores WHERE thread_id=?').get(threadId) as Intent | undefined;
}

/** Git 与数据库不能原子提交。启动时只核对目录并补记确认过的结果，绝不重放 Git 或再次申请分支。 */
export class RestoreJournal {
  private readonly core: Core;
  private readonly publish: (events: EventEnvelope[]) => void;

  constructor(core: Core, publish: (events: EventEnvelope[]) => void) {
    this.core = core;
    this.publish = publish;
  }

  write(id: string, commandId: string, target: number, branch: string, backup: Checkpoint,
    current: Position | undefined, expected: string) {
    const { store } = this.core;
    const { db } = store;
    const spec = store.getThreadSpec(id)!;
    const before = checkoutVersion(spec.cwd);
    if (before !== expected) throw new Error('备份期间工作树或暂存区已变更，请重新确认');
    db.transaction(() => {
      const previous = pendingRestore(db, id);
      if (current && !previous) putPosition(db, id, 'backup:' + backup.seq, current);
      db.raw.prepare(
        'INSERT INTO checkpoint_restores(thread_id,command_id,target,backup,session_id,previous_id,before_state) ' +
        'VALUES (?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET command_id=excluded.command_id,target=excluded.target,' +
        'backup=excluded.backup,session_id=excluded.session_id,previous_id=excluded.previous_id,before_state=excluded.before_state,after_state=NULL'
      ).run(id, commandId, target, backup.seq, branch, spec.resumeSessionId, before);
    });
  }

  verified(id: string, commandId: string) {
    const { store } = this.core;
    const applied = checkoutVersion(store.getThreadSpec(id)!.cwd);
    const result = store.db.raw.prepare('UPDATE checkpoint_restores SET after_state=? WHERE thread_id=? AND command_id=?')
      .run(applied, id, commandId);
    if (result.changes !== 1) throw new Error('无法登记恢复结果');
  }

  finish(id: string): CommandReceipt {
    const { store, modules } = this.core;
    const { db } = store;
    const job = pendingRestore(db, id);
    const spec = store.getThreadSpec(id);
    if (!job?.after_state || !spec || job.previous_id !== spec.resumeSessionId ||
        job.after_state !== checkoutVersion(spec.cwd)) throw new Error('恢复后的工作区已变化');
    const target = modules.workspace.checkpoints.get(id, job.target);
    const history = positions(db, spec);
    const position = target && history.at(target);
    if (!target || !position || position.checkout !== restoreIdentity(spec.cwd)) throw new Error('目标回合无法核实');
    const receipt: CommandReceipt = { commandId: job.command_id, ok: true, warning: null };
    const committed = store.transaction(tx => {
      const sink = new Sink(tx, this.core.now());
      const fork = { ...position, session_id: job.session_id, turn: history.turn };
      putPosition(db, id, 'current', fork);
      putPosition(db, id, 'fork', fork);
      tx.setResumeSession(id, job.session_id);
      db.raw.prepare('DELETE FROM review_turn WHERE thread_id=?').run(id);
      db.raw.prepare('DELETE FROM checkpoint_restores WHERE thread_id=?').run(id);
      sink.add(id, { type: 'checkpoint.reverted', checkpointId: String(job.target), backupId: String(job.backup),
        turnId: target.turnId ?? null });
      sink.setState(id, 'idle', 'checkpoint:restored');
      tx.putReceipt(job.command_id, receipt);
      return sink.committed;
    });
    this.publish(committed);
    return receipt;
  }

  interrupted(id: string) {
    const { store } = this.core;
    if (!pendingRestore(store.db, id) || store.getThread(id)?.statusReason === 'checkpoint:interrupted') return;
    this.publish(store.transaction(tx => {
      const sink = new Sink(tx, this.core.now());
      sink.setState(id, 'failed', 'checkpoint:interrupted');
      return sink.committed;
    }));
  }

  recover() {
    const { store } = this.core;
    const { db } = store;
    const jobs = db.raw.prepare('SELECT * FROM checkpoint_restores').all() as unknown as Intent[];
    for (const job of jobs) {
      const id = job.thread_id;
      const spec = store.getThreadSpec(id);
      if (!spec) continue;
      try {
        if (job.after_state) {
          this.finish(id);
          continue;
        }
        // 上次尚未开始切换，文件与原确认的一致。保留原身份和备份，不发送任何消息。
        if (job.previous_id === spec.resumeSessionId && job.before_state === checkoutVersion(spec.cwd) &&
            store.getThread(id)?.statusReason !== 'checkpoint:interrupted') {
          db.raw.prepare('DELETE FROM checkpoint_restores WHERE thread_id=?').run(id);
          continue;
        }
      } catch { /* 不能核实的工作树留给用户选择。 */ }
      this.interrupted(id);
    }
  }
}
