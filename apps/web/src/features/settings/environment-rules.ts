import { TransportError, type EnvironmentSettings, type Transport } from '../../lib/transport.ts';
import type { HostDirectory } from '../inbox/linked-hosts.ts';
import { IDLE_CHOICES } from './idle-choices.ts';

/** 只有这两项可跨主机提交。一次只构造一个键，绝不复制另一台主机的整份设置。 */
export type Rule = 'newThreadsUseWorktree' | 'idleReclaimMs';
export type Value = EnvironmentSettings[Rule];
export type Change = { key: 'newThreadsUseWorktree'; value: boolean } | { key: 'idleReclaimMs'; value: number | null };

export function ruleChange(field: string, input: string): Change | null {
  if (field === 'newThreadsUseWorktree' && (input === 'on' || input === 'off')) {
    return { key: field, value: input === 'on' };
  }
  if (field === 'idleReclaimMs') {
    if (input === 'never') return { key: field, value: null };
    const minutes = IDLE_CHOICES.find(n => String(n) === input);
    if (minutes) return { key: field, value: minutes * 60_000 };
  }
  return null;
}

function setting(settings: EnvironmentSettings, key: Rule): Value | undefined {
  const value = settings[key];
  if (key === 'newThreadsUseWorktree') return typeof value === 'boolean' ? value : undefined;
  return value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 60_000 ? value : undefined;
}

/** 单独查看仅保留两项公开的规则。即使没有写权限，也能在有读取权限时自主核对。 */
export async function readRules(target: Target) {
  const readable = () => target.availability() !== 'unavailable' && target.client.supports('settings.get');
  if (!readable()) return null;
  const { settings } = await target.client.call('settings.get', {});
  if (!readable()) return null;
  const worktree = setting(settings, 'newThreadsUseWorktree');
  const idle = setting(settings, 'idleReclaimMs');
  return worktree === undefined || idle === undefined ? null : { worktree, idle };
}

type Directory = Pick<HostDirectory, 'getSnapshot' | 'rootId' | 'primary' | 'subscribe'>;

export interface Target {
  id: string;
  name: string | null;
  address: string;
  client: Transport;
  availability: () => 'unavailable' | 'readOnly' | null;
}

/** 配对记录、连接、环境和登录会话必须仍是原来那一份。来源不明时不给出候选项。 */
export function ruleTargets(directory: Directory, root: Transport, env: string): Target[] {
  if (!env) return [];
  const result: Target[] = [];
  const add = (id: string, name: string | null, url: string, client: Transport, valid: () => boolean) => {
    if (env !== 'all' && env !== id) return;
    const session = client.session?.id;
    result.push({ id, name, address: new URL(url).host, client, availability: () => {
      if (!valid() || client.kind !== 'live' || client.connectionState !== 'online' || client.session === undefined ||
          client.session?.kind === 'guest' || client.session?.revokedAt != null ||
          !('environmentId' in client) || client.environmentId !== id || client.session?.id !== session) return 'unavailable';
      return client.supports('settings.get') && client.supports('settings.update') ? null : 'readOnly';
    } });
  };
  add(directory.rootId, null, directory.primary, root, () => true);
  for (const host of directory.getSnapshot().hosts) {
    if (host.id === directory.rootId) continue;
    add(host.id, host.name, host.url, host.transport, () =>
      host.state === 'online' && !!host.transport.session && directory.getSnapshot().hosts.includes(host));
  }
  return result;
}

export type Outcome = 'reading' | 'ready' | 'saving' | 'applied' | 'unchanged' | 'unavailable' | 'readOnly' |
  'unsupported' | 'changed' | 'readFailed' | 'rejected' | 'different' | 'unconfirmed';

export interface RuleRow {
  target: Target;
  status: Outcome;
  value?: Value;
}

/**
 * 一次核对只接受一次确认。离线、重新配对、取消或离开页面都使未发出的变更失效。
 * 写请求已经发出时只等待原回执，断线不能被当作已拒绝，也不能重新发送。
 */
export function reviewRules(directory: Directory, selection: readonly Target[], change: Change, publish: (rows: RuleRow[]) => void) {
  const targets = [...new Map(selection.map(target => [target.id, target])).values()];
  const rows: RuleRow[] = targets.map(target => ({ target, status: 'reading' }));
  let active = true;
  let confirmed = false;

  function update(row: RuleRow, status: Outcome, value?: Value) {
    if (!active) return;
    row.status = status;
    row.value = value;
    publish(rows.map(item => ({ ...item })));
  }

  function pending(row: RuleRow) {
    return active && (['reading', 'ready', 'saving'].includes(row.status) || (!confirmed && row.status === 'unchanged'));
  }

  function canRead(row: RuleRow) {
    if (!pending(row)) return false;
    const issue = row.target.availability();
    if (issue) update(row, issue);
    return !issue;
  }

  const sent = new Set<RuleRow>();
  const stops = targets.map((target, i) => target.client.subscribe(event => {
    const row = rows[i]!;
    if (event.type === 'connection.health' && event.state !== 'online' && !sent.has(row) && pending(row)) update(row, 'unavailable');
  }));
  stops.push(directory.subscribe(() => {
    for (const row of rows) if (!sent.has(row)) canRead(row);
  }));

  function close() {
    active = false;
    for (const stop of stops.splice(0)) stop();
  }

  async function check(row: RuleRow, submit: boolean) {
    const { client } = row.target;
    const before = row.value;
    if (submit) update(row, 'saving', before);
    if (!canRead(row)) return;
    let current: Value | undefined;
    let supported = false;
    try {
      const reply = await client.call('settings.get', {});
      current = setting(reply.settings, change.key);
      supported = reply.canCheckRule === true;
    }
    catch { if (canRead(row)) update(row, 'readFailed'); return; }
    if (!canRead(row)) return;
    if (current === undefined) return update(row, 'readFailed');
    if (current === change.value) return update(row, 'unchanged', current);
    if (!supported) return update(row, 'unsupported', current);
    if (!submit) return update(row, 'ready', current);
    // 预览时已经相同的目标只核对生效值，不能因为别的设备刚刚改过就追加写入。
    if (before === change.value || current !== before) return update(row, 'changed', current);

    const params = change.key === 'newThreadsUseWorktree' && typeof current === 'boolean'
      ? { patch: { newThreadsUseWorktree: change.value }, expectedRule: { newThreadsUseWorktree: current } }
      : change.key === 'idleReclaimMs' && typeof current !== 'boolean'
        ? { patch: { idleReclaimMs: change.value }, expectedRule: { idleReclaimMs: current } } : null;
    if (!params) return update(row, 'readFailed');
    sent.add(row);
    try {
      const reply = await client.call('settings.update', params);
      const value = setting(reply.settings, change.key);
      update(row, value === undefined ? 'unconfirmed' : value === change.value ? 'applied' : 'different', value);
    } catch (error) {
      if (!(error instanceof TransportError) || error.code === 'outcome_unknown' || error.code === 'unknown') {
        update(row, 'unconfirmed');
        return;
      }
      if (error.code === 'offline') return update(row, 'unavailable');
      // 主机明确拒绝时，只补读原目标的值，绝不把旧条件换成新条件重试。
      const status = error.code === 'conflict' ? 'changed' : 'rejected';
      let value: Value | undefined;
      if (active && !row.target.availability()) {
        try { value = setting((await client.call('settings.get', {})).settings, change.key); }
        catch { /* 拒绝已确定，不推断生效值。 */ }
      }
      update(row, status, row.target.availability() ? undefined : value);
    }
  }

  publish(rows.map(item => ({ ...item })));
  const preview = Promise.all(rows.map(row => check(row, false)));
  return {
    preview,
    async confirm() {
      if (!active || confirmed || rows.some(row => row.status === 'reading') || !rows.some(row => row.status === 'ready')) return;
      confirmed = true;
      await Promise.all(rows.filter(row => row.status === 'ready' || row.status === 'unchanged').map(row => check(row, true)));
      close();
    },
    close,
  };
}
