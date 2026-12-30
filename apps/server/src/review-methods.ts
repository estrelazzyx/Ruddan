import type { RpcParams, RpcResult } from '@marina/contracts';
import type { AppContext, Connection } from './rpc.ts';

// 打开普通线程时只需公开方法名。第一次审查或操作 Git 时才装入实现，后续共用模块缓存。
const methods = [
  'git.prRead', 'git.prPrompt', 'git.prAsk', 'git.prDraft',
  'git.prPreview', 'git.prApply', 'git.autoMerge', 'git.prWatch',
  'git.previewSquash', 'git.mergePr', 'git.refreshPr', 'git.previewRepair',
  'git.sendRepair', 'git.publishPlan', 'git.cancelPublish', 'git.push',
  'git.createPr', 'change.guide', 'change.describe', 'change.verify',
  'change.previewAnnotations', 'change.annotate', 'change.resolveAnnotation', 'change.sendAnnotations',
  'change.get', 'git.preferences', 'git.savePreferences', 'git.stage', 'git.unstage', 'git.commit',
] as const;
export type ReviewMethod = (typeof methods)[number];

function defer<M extends ReviewMethod>(method: M) {
  return async (ctx: AppContext, conn: Connection, params: RpcParams<M>): Promise<RpcResult<M>> => {
    const { reviewHandlers } = await import('./review.ts');
    return reviewHandlers[method](ctx, conn, params);
  };
}

export const deferredReviews = Object.fromEntries(methods.map(m => [m, defer(m)])) as typeof import('./review.ts').reviewHandlers;
