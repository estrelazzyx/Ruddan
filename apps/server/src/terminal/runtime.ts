import type { ProviderAdapter } from '@marina/provider-core';
import { buildChildEnv } from '../providers/policy.ts';
import type { TerminalHostClient } from '@marina/terminal-host';
import { hasHostMarker, terminalHostPaths } from '@marina/terminal-host/paths';
import type { Db } from '../db.ts';

/** 首次访问时接回独立宿主。主进程关闭只释放连接，不结束已有 Shell。 */
export function terminalRuntime(db: Db, dataDir: string, programs: readonly string[]) {
  const paths = terminalHostPaths(dataDir);
  let pending: ReturnType<typeof connect> | undefined;
  let client: TerminalHostClient | undefined;
  let closed = false;
  async function connect() {
    const [{ agentSessionId, createHostPtyAdapter, ensureTerminalHost }, { TerminalService }] = await Promise.all([
      import('@marina/terminal-host'), import('./service.ts'),
    ]);
    const host = await ensureTerminalHost({ paths });
    client = host;
    const service = new TerminalService({ db, host, agentPrograms: () => programs });
    host.onClose(() => {
      if (client === host) { pending = undefined; client = undefined; }
      service.close();
    });
    try {
      const { live } = await service.sync();
      const adapter = createHostPtyAdapter({
        host, env: buildChildEnv(process.env, {}),
        onSession: info => {
          void service.track(info).catch(error => console.error('[marina] 终端登记失败', error));
        },
      });
      const agents = live.filter(r => r.kind === 'agent' && r.id === agentSessionId(r.threadId));
      return { service, adapter, agents, host, createHostPtyAdapter };
    } catch (error) {
      service.close();
      host.close();
      throw error;
    }
  }
  function ready() {
    if (closed) throw new Error('终端服务已停止');
    return pending ??= connect().catch(error => { pending = undefined; throw error; });
  }
  return {
    async get() { return (await ready()).service; },
    async agentAdapter() { return (await ready()).adapter; },
    async restoreAgents(restore: (id: string, adapter: ProviderAdapter) => Promise<void>) {
      if (!hasHostMarker(paths)) return;
      const { host, agents, createHostPtyAdapter } = await ready();
      const adapter = createHostPtyAdapter({ host, attachOnly: true, env: {} });
      await Promise.all(agents.map(record => restore(record.threadId, adapter)));
    },
    async close() {
      closed = true;
      const runtime = await pending?.catch(() => undefined);
      runtime?.service.close();
      client?.close();
    },
  };
}
