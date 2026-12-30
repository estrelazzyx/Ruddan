/**
 * 线程详情的打桩：读取、历史、发送、引导、答复、停止、重试、切换运行模式、归档、置顶、取消排队、回滚。
 * 回合怎么跑都在 shared/engine.ts 里。纯逻辑，不依赖 React 与 DOM。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { StubMethods, StubWorld } from '../../../lib/transport.ts';
import { requireThread } from '../shared/bridge.ts';
import { createEngine, type EngineOptions } from '../shared/engine.ts';

export type ThreadDetailStubOptions = EngineOptions;

export function createThreadDetailStub(world: StubWorld, options: ThreadDetailStubOptions = {}): Partial<StubMethods> {
  const engine = createEngine(world, options);
  return {
    'thread.get': (params, ctx) => engine.get(params, ctx),
    'thread.history': (params, ctx) => engine.history(params, ctx),
    'thread.send': (params, ctx) => engine.send(params, ctx),
    'thread.steer': (params, ctx) => engine.steer(params, ctx),
    'thread.respond': (params, ctx) => engine.respond(params, ctx),
    'thread.stop': (params, ctx) => engine.stop(params, ctx),
    'thread.retry': (params, ctx) => engine.retry(params, ctx),
    'thread.setMode': (params, ctx) => engine.setMode(params, ctx),
    'thread.archive': (params, ctx) => engine.archive(params, ctx),
    'thread.pin': (params, ctx) => engine.pin(params, ctx),
    'thread.followUp.cancel': (params, ctx) => engine.cancelFollowUps(params, ctx),
    // 审查那边的打桩接上之后会在组合时覆盖 checkpoint.*；在那之前先由这里提供，回滚面板才有的用。
    'checkpoint.list': (params, ctx) => {
      requireThread(ctx.world, params.threadId);
      return { checkpoints: [...(ctx.world.checkpoints[params.threadId] ?? [])] };
    },
    'checkpoint.revert': (params, ctx) => engine.revert(params, ctx),
  };
}
