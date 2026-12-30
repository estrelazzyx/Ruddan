import { realpath } from 'node:fs/promises';
import type { Orchestrator } from '../orchestrator/index.ts';
import type { VerificationService } from '../verification.ts';
import { holdWorkspace } from '../workspace/usage.ts';
import { digest } from './repository.ts';
import type { Evidence } from './flow.ts';

/** 与本机变更页复核同一份证据。这里既不执行命令，也不能替人核准项目的 verify。 */
export function workflowEvidence(core: Orchestrator, verification: VerificationService): Evidence {
  return async id => {
    const thread = core.store.getThread(id);
    if (!thread || thread.isArchived || thread.workspace !== 'root' || !thread.projectId ||
        thread.projectId !== thread.cwd || core.hasBackground(id)) return 'waiting';
    // 等待首份证据时无需唤醒 Git。存在记录时仍须按当前差异及命令做完整核对。
    if (!core.store.db.raw.prepare('SELECT 1 FROM verification_results WHERE thread_id=?').get(id)) return 'waiting';
    const release = holdWorkspace(core, id);
    try {
      const { Repo } = await import('@marina/git-core');
      const { review } = await import('../review.ts');
      const repo = await Repo.open(thread.cwd);
      if (await realpath(repo.root) !== thread.projectId) return 'waiting';
      const snapshot = await review(repo, id, 'uncommitted');
      await verification.decorate(repo, snapshot, 'uncommitted', true);
      const { evidence, verification: config } = snapshot.pkg;
      const current = core.store.getThread(id);
      if (!current || current.isArchived || current.lastSeq !== thread.lastSeq ||
          !config?.approved || config.running || config.problem || !config.command || !config.canRun ||
          evidence.expiredAt !== null) return 'waiting';
      if (evidence.status === 'failed') return 'failed';
      if (evidence.status !== 'passed') return 'waiting';
      return { passed: digest(JSON.stringify([id, snapshot.hash, config.command, evidence.generatedAt, evidence.boundCheckpointId])) };
    } catch { return 'waiting'; }
    finally { release(); }
  };
}
