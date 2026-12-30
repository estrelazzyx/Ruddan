/** 占位打桩：由对应功能的子智能体实现。 */
import type { StubMethods, StubWorld } from '../../lib/transport.ts';

export function createReviewStub(_world: StubWorld): Partial<StubMethods> {
  return {};
}
