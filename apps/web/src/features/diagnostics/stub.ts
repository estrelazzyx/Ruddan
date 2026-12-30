import type { StubMethods, StubWorld } from '../../lib/transport.ts';

/**
 * 诊断页的演示打桩：智能体自检、分阶段诊断、用量（FR-OPS-04、09；FR-USE-01）。
 * 数据来自 world.diagnostics 与 world.usage；自检的搜索路径是编的，与服务端返回的形状一致。
 */
export function createDiagnosticsStub(world: StubWorld): Partial<StubMethods> {
  return {
    'provider.discover': (_params, ctx) => ({
      servicePath: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      shellPath: '/Users/dev/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
      findings: world.diagnostics.providers,
      checkedAt: ctx.now(),
    }),
    'diagnostics.run': (_params, ctx) => ({ ...world.diagnostics, generatedAt: ctx.now() }),
    'usage.summary': () => world.usage,
  };
}
