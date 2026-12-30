import { createRequire } from 'node:module';
import { RpcError } from '@marina/contracts';
import type { Orchestrator } from './orchestrator/index.ts';
import type { VerificationService } from './verification.ts';
import type { ChatBots } from './im/service.ts';
import type { TriggerClock, TriggerService } from './triggers/service.ts';
import { prepareBots } from './im/schema.ts';
import { prepareTriggers } from './triggers/schema.ts';

const load = createRequire(import.meta.url);
type Change = 'im.changed' | 'trigger.changed';
type Listener = (type: Change) => void;

/** 空库只迁移表结构。含配置或旧任务的主机仍在监听请求前恢复，重启不依赖有人打开设置页。 */
export function localServices(core: Orchestrator, dataDir: string, verification: VerificationService,
  options: { imFetch?: typeof fetch; triggerClock?: TriggerClock }) {
  const db = core.store.db;
  const hasBots = prepareBots(db);
  const hasTriggers = prepareTriggers(db);
  let bots: ChatBots | undefined;
  let triggers: TriggerService | undefined;
  let closing = false;
  const listeners = new Set<Listener>();
  const noAccounts = new Set<string>();
  const changed = (type: Change) => {
    for (const listener of listeners) {
      try { listener(type); } catch { /* 一个已断开的窗口不影响其他窗口。 */ }
    }
  };
  const ensureOpen = () => {
    if (closing) throw new RpcError('conflict', '主机正在停止。');
  };
  function botService() {
    ensureOpen();
    if (bots) return bots;
    const { ChatBots } = load('./im/service.ts') as typeof import('./im/service.ts');
    bots = new ChatBots(core, dataDir, options.imFetch ?? fetch);
    bots.repo.subscribe(() => changed('im.changed'));
    return bots;
  }
  function triggerService() {
    ensureOpen();
    if (triggers) return triggers;
    const { TriggerService } = load('./triggers/service.ts') as typeof import('./triggers/service.ts');
    const { workflowEvidence } = load('./triggers/evidence.ts') as typeof import('./triggers/evidence.ts');
    triggers = new TriggerService(core, dataDir, options.triggerClock, workflowEvidence(core, verification));
    triggers.subscribe(() => changed('trigger.changed'));
    return triggers;
  }
  return {
    botService, triggerService,
    // 仍在各窗口建立本机连接时订阅，包括首个服务实例产生之前就已连接的窗口。
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    botAccounts: () => bots?.repo.activeAccounts() ?? noAccounts,
    triggerAccounts: () => triggers?.repo.activeAccounts() ?? noAccounts,
    settingsChanged() { bots?.settingsChanged(); },
    recover() {
      if (hasBots) botService().recover();
      if (hasTriggers) triggerService().recover();
    },
    close() {
      closing = true;
      listeners.clear();
      return Promise.all([bots?.close(), triggers?.close()]);
    },
  };
}
