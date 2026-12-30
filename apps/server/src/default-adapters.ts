import { createRequire } from 'node:module';
import type { ProviderAdapter } from '@marina/provider-core';

// 驱动接口必须同步裁决启动参数。只加载固定的内置入口，不接受外部传入的模块名。
const load = createRequire(import.meta.url);
function adapter(id: string, factory: () => ProviderAdapter): [string, ProviderAdapter] {
  let instance: ProviderAdapter | undefined;
  const get = () => instance ??= factory();
  return [id, {
    id,
    get capabilities() { return get().capabilities; },
    get forkForRollback() { const driver = get(); return driver.forkForRollback?.bind(driver); },
    validateLaunch: (command, env) => get().validateLaunch?.(command, env) ?? null,
    startSession: (input, emit) => get().startSession(input, emit),
  }];
}

export function defaultAdapters(): ReadonlyMap<string, ProviderAdapter> {
  const options = { envIsComplete: true };
  return new Map([
    adapter('pty', () => (load('@marina/provider-pty') as typeof import('@marina/provider-pty')).ptyAdapter),
    adapter('claude', () => (load('@marina/provider-claude') as typeof import('@marina/provider-claude')).createClaudeAdapter(options)),
    adapter('codex', () => (load('@marina/provider-codex') as typeof import('@marina/provider-codex')).createCodexAdapter(options)),
    adapter('opencode', () => (load('./providers/opencode.ts') as typeof import('./providers/opencode.ts')).openCodeAdapter),
    adapter('acp', () => (load('@marina/provider-acp') as typeof import('@marina/provider-acp')).createAcpAdapter(options)),
  ]);
}
