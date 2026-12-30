/**
 * 把各功能目录里的打桩组合成一个完整的内存后端。只给开发入口与测试使用；
 * 界面组件只能通过 transport.call 与 subscribe 读写数据。
 *
 * 相对路径 import 一律带扩展名。
 */
import { composeStubs, type StubMethods, type StubWorld } from '../transport.ts';
import { createThreadListStub } from '../../features/threads/list/stub.ts';
import { createThreadDetailStub } from '../../features/threads/detail/stub.ts';
import { createTerminalStub } from '../../features/threads/detail/terminalStub.ts';
import { createInboxStub } from '../../features/inbox/stub.ts';
import { createSettingsStub } from '../../features/settings/stub.ts';
import { createPairingStub } from '../../features/pairing/stub.ts';
import { createDiagnosticsStub } from '../../features/diagnostics/stub.ts';
import { createReviewStub } from '../../features/review/stub.ts';
import { createWorktreeStub } from '../../features/git/stub.ts';

export { createSeedWorld } from './world.ts';
export type { StubWorld } from './world.ts';

/** 八个打桩合在一起。多出的打桩工厂在这里登记一行即可。 */
export function createStub(world: StubWorld): Partial<StubMethods> {
  return composeStubs(
    createThreadListStub(world),
    createThreadDetailStub(world),
    createTerminalStub(world),
    createInboxStub(world),
    createSettingsStub(world),
    createPairingStub(world),
    createDiagnosticsStub(world),
    createReviewStub(world),
    createWorktreeStub(world),
  );
}
