import { TransportError, type StubMethods, type StubWorld } from '../../lib/transport.ts';

/** 改动要二次确认的设置，与服务端一致（FR-PRM-02、FR-ENV-05）。 */
const SENSITIVE = ['defaultMode', 'networkAccess'] as const;

/** 演示环境的更改只保留到刷新。 */
export function createSettingsStub(world: StubWorld): Partial<StubMethods> {
  let confirmation: { token: string; fingerprint: string } | null = null;
  const remote = world.env.remote;
  return {
    'settings.get': () => ({ settings: world.settings }),
    'settings.update': ({ patch, confirmToken, expectedRule }) => {
      if (expectedRule !== undefined) throw new TransportError('unsupported', '演示环境不支持批量修改');
      if (Object.hasOwn(patch, 'telemetry')) throw new TransportError('invalid_params', '请在本机逐项选择使用数据');
      const sensitive = SENSITIVE.filter((key) => patch[key] !== undefined && JSON.stringify(patch[key]) !== JSON.stringify(world.settings[key]));
      if (sensitive.length > 0) {
        const fingerprint = JSON.stringify(sensitive.map((key) => [key, patch[key]]));
        const token = confirmation;
        confirmation = null;
        if (!token || token.token !== confirmToken || token.fingerprint !== fingerprint) {
          confirmation = { token: JSON.stringify(patch), fingerprint };
          throw new TransportError('confirmation_required', '请确认这是你本人要改的。', { confirmToken: confirmation.token, summary: '请确认这是你本人要改的。' });
        }
      }
      const current = world.settings.notifications;
      const change = patch.notifications;
      const notifications = !change ? current : {
        ...current, ...change,
        kinds: { ...current.kinds, ...change.kinds },
        quietHours: { ...current.quietHours, ...change.quietHours },
      };
      world.settings = { ...world.settings, ...patch, notifications };
      // 环境状态里的网络访问跟着设置走，与服务端一样。
      if (patch.networkAccess !== undefined) world.env = { ...world.env, networkAccess: patch.networkAccess, remote: patch.networkAccess ? remote : null };
      return { settings: world.settings };
    },
  };
}
