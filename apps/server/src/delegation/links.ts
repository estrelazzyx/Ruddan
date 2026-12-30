import { createHash } from 'node:crypto';
import { RpcError, type DelegationLink, type LinkLookup, type LinkRequest, type RpcParams } from '@marina/contracts';
import { requireLiveThread } from '../managed.ts';
import { backgroundReason, restartWhenFree } from '../orchestrator/background.ts';
import { view, type TaskJournal } from './journal.ts';
import { linkPrefix } from './link-params.ts';

// 此处没有到目标主机的连接。保留父对话，直到控制者在已配对环境核对原尝试。
// 不在目标失联时宣称任务已停止，也不在启动时重发。目标自己的 ledger 是执行状态的唯一来源。
const key = (id: string) => linkPrefix + id;
// 两端只凭本次关联和目标标识就能区分同名任务。核对仍由人确认，不把编号作为送达凭据。
export function linkedTaskId(id: string, environmentId: string, targetThreadId: string) {
  const key = JSON.stringify([id, environmentId, targetThreadId]);
  return 'task-' + createHash('sha256').update(key).digest('hex').slice(0, 16);
}

const pending = (row: DelegationLink) => row.state === 'unverified' || row.state === 'stopRequested';
const label = { withdrawn: '已撤回未送达的委派', stopped: '已停止', completed: '已完成', failed: '失败' };

export class LinkedTasks {
  private readonly journal: TaskJournal;
  constructor(journal: TaskJournal) {
    this.journal = journal;
    journal.core.store.db.ensureSchema('linked-delegation', [`
      CREATE TABLE delegation_links (
        id TEXT PRIMARY KEY, parent TEXT NOT NULL REFERENCES threads(id), data TEXT NOT NULL
      );
      CREATE INDEX links_by_parent ON delegation_links(parent);
    `]);
  }

  eligible(id: string) {
    const { db, core } = this.journal;
    const thread = core.store.getThread(id);
    if (!thread || (core.capabilities(thread.driverId) ?? thread.provider.capabilities).output !== 'structured') return false;
    return !db.prepare('SELECT 1 FROM managed_agents WHERE thread=? UNION ALL SELECT 1 FROM side_chats WHERE id=? LIMIT 1').get(id, id);
  }

  assertProject(id: string, projectId: string) {
    const { core } = this.journal;
    const target = requireLiveThread(core, id);
    if (!this.eligible(id)) throw new RpcError('permission_denied', '请选择普通项目对话。');
    const projects = core.modules.projects;
    const root = target.projectId && projects.byRoot(target.projectId)?.root;
    if (!root || target.projectId !== projectId || projects.realPath(root) !== root ||
        (target.workspace === 'root' && target.cwd !== root)) {
      throw new RpcError('conflict', '请重新核对目标项目及对话。');
    }
  }

  list(parent: string) {
    return this.journal.db.prepare('SELECT data FROM delegation_links WHERE parent=? ORDER BY rowid DESC')
      .all(parent).map(row => JSON.parse(String(row.data)) as DelegationLink);
  }

  private write(link: DelegationLink) {
    this.journal.db.prepare('INSERT INTO delegation_links(id,parent,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(link.id, link.threadId, JSON.stringify(link));
  }

  // 按用户确认的单一关联登记。相同操作的第二份回执不能再次触发提交。
  update(input: LinkRequest, checkParent: () => void) {
    const { db, core } = this.journal;
    const { id, threadId } = input;
    const raw = db.prepare('SELECT data FROM delegation_links WHERE id=?').get(id);
    const current = raw && JSON.parse(String(raw.data)) as DelegationLink;
    if (current && current.threadId !== threadId) throw new RpcError('conflict', '关联不属于该对话。');
    if (input.action === 'reserve') {
      if (current) {
        if (current.environmentId !== input.environmentId || current.targetThreadId !== input.targetThreadId) {
          throw new RpcError('conflict', '同一关联不能改派给其他目标。');
        }
        return { link: current, fresh: false };
      }
      checkParent();
      if (!this.eligible(threadId)) throw new RpcError('permission_denied', '只有普通对话可以发起跨环境委派。');
      const parent = requireLiveThread(core, threadId);
      const at = core.now();
      const link: DelegationLink = { id, threadId, environmentId: input.environmentId, targetThreadId: input.targetThreadId,
        state: 'unverified', createdAt: at, updatedAt: at };
      core.jobUpdate(sink => {
        this.write(link);
        const event = sink.add(threadId, { type: 'background.started', name: '跨环境委派 · 等待核对' });
        db.prepare('INSERT INTO delegation_holds(task,parent,seq) VALUES(?,?,?)').run(key(id), threadId, event.seq);
        if (parent.statusReason === 'turn:completed' || parent.statusReason === 'background:incomplete' ||
            parent.statusReason?.startsWith('verify:')) sink.setState(threadId, 'idle', 'background:running');
        sink.add(threadId, { type: 'notice', message: '[Ruddan] 已登记跨环境委派。请在任务面板核对送达和结果。' });
      });
      return { link, fresh: true };
    }
    if (!current) throw new RpcError('not_found', '找不到此次跨环境委派。');
    if (input.action === 'stop') {
      const [changed] = this.stop(threadId, [current]);
      return { link: changed ?? current, fresh: !!changed };
    }
    const result = input.conclusion;
    if (result.state !== 'withdrawn' && result.taskId !== linkedTaskId(id, current.environmentId, current.targetThreadId)) {
      throw new RpcError('conflict', '核对结果属于另一项委派。');
    }
    if (current.state === result.state && (result.state === 'withdrawn' ||
        ('attemptId' in current && current.attemptId === result.attemptId))) return { link: current, fresh: false };
    if (!pending(current) || current.state !== input.expected) {
      throw new RpcError('conflict', '委派状态已变化，请重新核对当前尝试。');
    }
    const link: DelegationLink = { ...current, ...result, updatedAt: core.now() };
    core.jobUpdate(sink => {
      this.write(link);
      const hold = db.prepare('DELETE FROM delegation_holds WHERE task=? AND parent=? RETURNING seq').get(key(id), threadId);
      if (!hold) throw new RpcError('conflict', '找不到原关联，请重新核对。');
      sink.add(threadId, { type: 'background.ended', startedSeq: Number(hold.seq),
        outcome: result.state === 'completed' ? 'ended' : result.state === 'failed' ? 'failed' : 'interrupted' });
      if (result.state !== 'completed') db.prepare('INSERT OR REPLACE INTO delegation_issues(task,parent,turn) ' +
        'SELECT ?,id,turn_count FROM threads WHERE id=?').run(key(id), threadId);
      if (core.store.getThread(threadId)?.statusReason === 'background:running') {
        const reason = backgroundReason(core.store.db, threadId);
        if (reason !== 'background:running') sink.setState(threadId, 'idle', reason);
      }
      // 更新、结束占用和这条回执在同一事务中。只记录成功尝试的定位标识，不复制远端结果。
      sink.add(threadId, { type: 'notice', message: '[Ruddan] 跨环境委派经人工核对 · ' + label[result.state],
        ...(result.state === 'completed' && { completedTask: { taskId: result.taskId, attemptId: result.attemptId } }) });
      restartWhenFree(core, threadId, sink);
    });
    return { link, fresh: true };
  }

  // 先在源主机落盘。界面关闭、目标断网或权限收回时仍保留请求。
  stop(parent: string, links?: DelegationLink[]) {
    const { core, db } = this.journal;
    const candidates = links ?? db.prepare("SELECT data FROM delegation_links WHERE parent=? AND json_extract(data,'$.state')='unverified'")
      .all(parent).map(row => JSON.parse(String(row.data)) as DelegationLink);
    const changed = candidates.filter(l => l.state === 'unverified')
      .map(l => ({ ...l, state: 'stopRequested' as const, updatedAt: core.now() }));
    if (changed.length) core.jobUpdate(sink => {
      for (const row of changed) this.write(row);
      sink.add(parent, { type: 'notice', message: '[Ruddan] 已记录跨环境停止请求。请在任务面板确认目标已停止。' });
    });
    return changed;
  }

  // 仅在接收方执行。撤回未送达的任务时占用原操作标识，迟到的 create 无法再启动。
  lookup(request: RpcParams<'delegation.lookupLink'>): LinkLookup {
    const { threadId, id, action } = request;
    const { db } = this.journal;
    const operation = key(id);
    const withdrawn = 'withdrawn-' + threadId;
    const entry = db.prepare('SELECT result FROM delegation_actions WHERE id=?').get(operation);
    if (!entry) {
      if (action === 'check') return { state: 'missing' };
      // 目标选完后可能已归档或被清理。撤回只占用操作号，不读取项目、更不执行任务。
      if (!this.journal.core.store.getThread(threadId)) throw new RpcError('not_found', '找不到目标对话。');
      this.journal.remember(operation, request, withdrawn);
      return { state: 'withdrawn' };
    }
    if (entry.result === withdrawn) return { state: 'withdrawn' };
    if (entry.result !== linkedTaskId(id, request.environmentId, threadId)) {
      throw new RpcError('conflict', '关联与目标对话不一致。');
    }
    const task = this.journal.byId(entry.result);
    if (task.input.threadId !== threadId || task.input.commandId !== operation || !task.input.linked) {
      throw new RpcError('conflict', '关联与目标对话不一致。');
    }
    return { state: 'found', task: view(task) };
  }
}
