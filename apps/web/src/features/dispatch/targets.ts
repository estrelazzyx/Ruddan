import type { HostDirectory, LinkedHost } from '../inbox/linked-hosts.ts';
import type { ProjectInfo, Transport } from '../../lib/transport.ts';
import { canDispatch } from './access.ts';

export type Target = {
  id: string;
  key: string;
  name: string;
  address: string;
  client: Transport;
  primary: boolean;
  temporary: boolean;
  status: () => 'offline' | 'online' | 'unavailable';
};
export type AddressBook = Pick<HostDirectory, 'rootId' | 'primary' | 'getSnapshot'>;

export function ownerKey(directory: AddressBook, client: Transport): string | null {
  if (!canDispatch(client) || !('environmentId' in client) || client.environmentId !== directory.rootId) return null;
  return JSON.stringify([directory.rootId, client.session?.id ?? null]);
}

export function targets(directory: AddressBook, root: Transport, label: string): Target[] {
  const owner = ownerKey(directory, root);
  if (!owner) return [];
  // 页面来源掉线时仍可在本机排队。附加环境只能使用它自己的有效配对。
  const validRoot = () => ownerKey(directory, root) === owner;
  const list: Target[] = [{
    id: directory.rootId, key: owner, name: label, address: new URL(directory.primary).host,
    client: root, primary: true, temporary: false,
    status: () => !validRoot() ? 'unavailable' : root.connectionState === 'online' ? 'online' : 'offline',
  }];
  for (const host of directory.getSnapshot().hosts) {
    const { id, transport: client, dispatchSession: session, temporary } = host;
    if (!session || id === directory.rootId) continue;
    const present = (h: LinkedHost) => h.id === id && h.transport === client && h.dispatchSession === session;
    const status = (): ReturnType<Target['status']> => {
      const current = directory.getSnapshot().hosts.find(present);
      if (!validRoot() || !current || current.state === 'blocked' || current.state === 'revoked') return 'unavailable';
      // 冷启动时只允许本机排队。未重新确认设备、主机和权限，不能读取目录或发送。
      if (!client.session) return current.state === 'offline' ? 'offline' : 'unavailable';
      if (client.session.id !== session || client.environmentId !== id || !canDispatch(client)) return 'unavailable';
      return current.state === 'online' && client.connectionState === 'online' ? 'online' : 'offline';
    };
    if (status() === 'unavailable') continue;
    list.push({ id, name: host.name, address: new URL(host.url).host, client, temporary, primary: false,
      key: JSON.stringify([id, session]), status });
  }
  return list;
}

export type Agent = { driver: string; instance: string | null; label: string };
export type Catalog = { projects: ProjectInfo[]; agents: Agent[] };
export type Choice = { project: string; root: string; agent: Agent };

export function agentKey(agent: Agent) {
  return JSON.stringify([agent.driver, agent.instance, agent.label]);
}

export async function readCatalog(target: Target): Promise<Catalog> {
  if (target.status() !== 'online') throw new Error('unavailable');
  const { client } = target;
  const [projects, available, accounts] = await Promise.all([
    client.call('project.list', {}), client.call('provider.adapters', {}),
    client.supports('provider.instances') ? client.call('provider.instances', {}) : { instances: [] },
  ]);
  if (target.status() !== 'online') throw new Error('unavailable');
  const agents: Agent[] = [];
  for (const { id, capabilities: c } of available.adapters) {
    if (c.output !== 'structured' || !c.detectsTurnEnds ||
        !c.permissionModes.includes('supervised')) continue;
    if (['codex', 'claude', 'opencode'].includes(id)) agents.push({ driver: id, instance: null, label: '' });
    for (const account of accounts.instances) {
      if (account.driverId === id) agents.push({ driver: id, instance: account.id, label: account.label });
    }
  }
  return { projects: projects.projects, agents };
}

export type Selection = Partial<Choice>;
export const emptySelection: Selection = {};

// 离线保存选择时只留当时的快照。恢复后项目 ID、路径和账号必须同时一致。
export function selectionSnapshot({ project, root, agent }: Selection): Choice | null {
  return project && root && agent ? { project, root, agent } : null;
}

export function resolveChoice(catalog: Catalog, selected: Selection): Choice | null {
  const project = catalog.projects.find(p => p.id === selected.project && p.root === selected.root);
  const key = selected.agent && agentKey(selected.agent);
  const agent = catalog.agents.find(a => agentKey(a) === key);
  return project && agent ? { project: project.id, root: project.root, agent } : null;
}
