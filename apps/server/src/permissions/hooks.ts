/**
 * Git hooks 的确认（FR-PRM-07）。
 * 智能体在非完全访问模式下开 PR 并推送时，会触发本地 Git hook：每次都必须向人确认，写明分支与 hook 文件。
 * 提供方没办法把这次确认呈现给人时，拒绝这次推送，绝不跳过钩子。
 * 这里没有“以后都不问”：每一颗推送单独确认。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PermissionMode } from '@marina/contracts';
import type { Db } from '../db.ts';
import { listActiveHooks } from '../workspace/git.ts';
import { appendAudit } from './audit.ts';

export type PushDecision =
  | { type: 'allow'; reason: 'full-access' | 'no-hooks' }
  | { type: 'confirm'; branch: string; hookFiles: string[] }
  | { type: 'reject'; code: 'provider-cannot-confirm'; message: string };

/** 推送时会触发的本地 hook。 */
export const PUSH_HOOKS: readonly string[] = ['pre-push'];

/** 这个仓库里推送时会触发的 hook 文件。 */
export function listPushHooks(repoDir: string): string[] {
  return listActiveHooks(repoDir, PUSH_HOOKS);
}

/** 一条推送要不要先问人。纯函数。 */
export function evaluatePush(input: {
  mode: PermissionMode;
  branch: string;
  hookFiles: readonly string[];
  /** 提供方能不能把这次确认呈现给人（结构化请求的驱动才行）。 */
  canPresentConfirmation: boolean;
}): PushDecision {
  if (input.mode === 'fullAccess') return { type: 'allow', reason: 'full-access' };
  if (input.hookFiles.length === 0) return { type: 'allow', reason: 'no-hooks' };
  if (!input.canPresentConfirmation) {
    return {
      type: 'reject',
      code: 'provider-cannot-confirm',
      message: `推送分支“${input.branch}”会触发本地 Git hook（${input.hookFiles.join('、')}），而这个提供方没办法把这次确认呈现给你。已拒绝这次推送，不会跳过钩子。`,
    };
  }
  return { type: 'confirm', branch: input.branch, hookFiles: [...input.hookFiles] };
}

export interface HookFingerprint {
  file: string;
  /** 文件内容的哈希，给人确认时核对用。读不了内容时为 null。 */
  sha256: string | null;
}

export function hookFingerprints(files: readonly string[]): HookFingerprint[] {
  return files.map((file) => {
    try {
      return { file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
    } catch {
      return { file, sha256: null };
    }
  });
}

/** 人对这次推送的确认或拒绝，留痕（FR-SEC-15）。 */
export function recordPushDecision(
  db: Db,
  input: {
    threadId: string;
    mode: PermissionMode;
    branch: string;
    hookFiles: readonly string[];
    confirmed: boolean;
    actor: string | null;
    at: number;
  },
): number {
  return appendAudit(db, {
    threadId: input.threadId,
    action: input.confirmed ? 'push-confirmed' : 'push-rejected',
    actorKind: 'user',
    actor: input.actor,
    mode: input.mode,
    detail: JSON.stringify({ branch: input.branch, hooks: hookFingerprints(input.hookFiles) }),
    at: input.at,
  });
}
