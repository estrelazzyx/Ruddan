import { createFirstRun, nextStep, reduceFirstRun, type FirstRunIntent } from '@marina/onboarding-core';
import { RpcError, type FirstRunState, type OnboardingView } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { AppContext } from '../rpc.ts';
import { disclosure } from './welcome.ts';

export interface Attempt {
  key: string;
  driver: string;
  signature: string;
}

export interface Progress {
  state: FirstRunState | null;
  dismissed: boolean;
  revision: number;
  attempt: Attempt | null;
}

function advance(current: Progress, intent: FirstRunIntent) {
  const now = Date.now();
  return reduceFirstRun(current.state ?? createFirstRun(now), { ...intent, now });
}

/** 进度只属于当前环境。读首页不建立向导记录，旧环境也不自动跳转。 */
export class FirstRunStore {
  private readonly db: Db;
  private locked = false;

  constructor(db: Db) {
    this.db = db;
    db.ensureSchema('onboarding', [`CREATE TABLE onboarding_progress (
      id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL,
      state TEXT, dismissed INTEGER NOT NULL DEFAULT 0, attempt TEXT
    );
    INSERT INTO onboarding_progress(id,revision) VALUES (1,0);`]);
  }

  async change<T>(action: () => Promise<T>): Promise<T> {
    if (this.locked) throw new RpcError('conflict', '向导正在处理另一项操作，请稍后刷新');
    this.locked = true;
    try { return await action(); } finally { this.locked = false; }
  }

  read(): Progress {
    const row = this.db.raw.prepare('SELECT * FROM onboarding_progress WHERE id=1').get()!;
    return {
      state: row.state ? JSON.parse(String(row.state)) : null,
      dismissed: row.dismissed === 1,
      revision: Number(row.revision),
      attempt: row.attempt ? JSON.parse(String(row.attempt)) : null,
    };
  }

  /** 在主机启动时对账。单纯读取进度不会改变时间戳，也不会自动重试消息。 */
  recover(ctx: AppContext) {
    const progress = this.read();
    if (!progress.attempt || progress.state?.finishedAt != null) return;
    const { key, driver } = progress.attempt;
    const created = ctx.orchestrator.store.getReceipt(key + ':create');
    if (!created?.ok) {
      this.write(progress, { attempt: null });
    } else if (created.threadId && ctx.orchestrator.store.getReceipt(key + ':send')?.ok) {
      const spec = ctx.orchestrator.store.getThreadSpec(created.threadId);
      const profile = spec?.providerInstanceId ? { id: spec.providerInstanceId, driverId: spec.driverId } : undefined;
      this.step(progress, { type: 'firstMessage.sent', threadId: created.threadId, driver, profile });
    }
  }

  write(current: Progress, patch: Partial<Omit<Progress, 'revision'>>): Progress {
    const next = { ...current, ...patch, revision: current.revision + 1 };
    const result = this.db.raw.prepare(`UPDATE onboarding_progress SET revision=?,state=?,dismissed=?,attempt=?
      WHERE id=1 AND revision=?`).run(next.revision, next.state ? JSON.stringify(next.state) : null,
      Number(next.dismissed), next.attempt ? JSON.stringify(next.attempt) : null, current.revision);
    if (result.changes !== 1) throw new RpcError('conflict', '向导进度已变化，请重新读取');
    return next;
  }

  step(current: Progress, intent: FirstRunIntent) {
    return this.write(current, { state: advance(current, intent) });
  }

  pending(ctx: AppContext, progress: Progress): string | null {
    if (!progress.attempt || progress.state?.finishedAt != null) return null;
    const created = ctx.orchestrator.store.getReceipt(progress.attempt.key + ':create');
    return created?.ok ? created.threadId ?? null : null;
  }

  view(ctx: AppContext, progress: Progress): OnboardingView {
    const { state, revision, dismissed } = progress;
    const env = ctx.getStatus();
    const next = state ? nextStep(state) : 'disclose';
    const automatic = !dismissed && !!next && (!!state ||
      !this.db.raw.prepare('SELECT 1 FROM threads UNION ALL SELECT 1 FROM projects LIMIT 1').get());
    return {
      state, revision, next, automatic,
      disclosure: disclosure(ctx, env.dataDir),
      terminal: ctx.adapters().some(adapter => adapter.id === 'pty'),
      pendingThreadId: this.pending(ctx, progress),
      workingDirectory: env.workingDirectory ?? process.cwd(),
    };
  }
}
