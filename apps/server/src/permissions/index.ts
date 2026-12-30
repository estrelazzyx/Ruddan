/**
 * 权限模块对外的入口（WP-6）。编排器只跟这个类打交道。
 * 模式与默认值在 modes.ts，审批请求的裁决在 engine.ts，Git hooks 的确认在 hooks.ts。
 */
import type { PermissionMode, ProviderCapabilities } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { AuditEntry } from './audit.ts';
import { PermissionEngine, type ApprovalCard, type Decision, type IncomingRequest, type RespondResult } from './engine.ts';
import { evaluatePush, hookFingerprints, listPushHooks, recordPushDecision, type PushDecision } from './hooks.ts';
import { isolationView, type IsolationView } from './isolation.ts';
import {
  confirmDefaultChange,
  label,
  modesFor,
  pendingDefaultChange,
  projectDefault,
  requestDefaultChange,
  resolveMode,
  setThreadMode,
  threadMode,
  userDefault,
  type Capabilities,
  type ConfirmResult,
  type ModeChangeResult,
  type ModeResolution,
  type PendingDefaultChange,
  type ThreadMode,
} from './modes.ts';
import { PERMISSIONS_SCHEMA } from './schema.ts';

export interface PermissionsDeps {
  now?: () => number;
}

export class Permissions {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly engine: PermissionEngine;

  constructor(db: Db, deps: PermissionsDeps = {}) {
    this.db = db;
    db.ensureSchema('permissions', PERMISSIONS_SCHEMA);
    this.now = deps.now ?? Date.now;
    this.engine = new PermissionEngine(db, { now: this.now });
  }

  // ---------- 模式（FR-PRM-01、02、06） ----------

  /** 界面上可以展示的模式：只列提供方真正支持的；一档都不支持时回落到“监督”。 */
  modesFor(capabilities: Capabilities): PermissionMode[] {
    return modesFor(capabilities);
  }

  /** 定下线程的模式。建线程时调用；结果不 ok 时不要启动，把话原样给人看。 */
  resolveMode(context: {
    requested?: PermissionMode | null;
    projectRoot?: string | null;
    capabilities: Capabilities;
  }): ModeResolution {
    return resolveMode({
      requested: context.requested,
      projectDefault: context.projectRoot == null ? null : projectDefault(this.db, context.projectRoot),
      userDefault: userDefault(this.db),
      capabilities: context.capabilities,
    });
  }

  /** 线程此刻的模式。已经定过的用它自己的；没定过的按默认规则算（结果不 ok 时为 null）。 */
  currentMode(threadId: string, context: { projectRoot?: string | null; capabilities: Capabilities }): PermissionMode | null {
    const own = threadMode(this.db, threadId);
    if (own !== null) return own.mode;
    const resolved = this.resolveMode({ projectRoot: context.projectRoot, capabilities: context.capabilities });
    return resolved.ok ? resolved.mode : null;
  }

  /** 给新线程定下模式，或切换运行中线程的模式（FR-PRM-08）。 */
  setThreadMode(threadId: string, to: PermissionMode, capabilities: Capabilities, actor: string | null = null): ModeChangeResult {
    return setThreadMode(this.db, { threadId, to, capabilities, at: this.now(), actor });
  }

  threadMode(threadId: string): ThreadMode | null {
    return threadMode(this.db, threadId);
  }

  // ---------- 默认模式与二次确认（FR-PRM-02） ----------

  userDefault(): PermissionMode | null {
    return userDefault(this.db);
  }

  projectDefault(projectRoot: string): PermissionMode | null {
    return projectDefault(this.db, projectRoot);
  }

  /** 第一步：发起修改默认模式。 */
  requestDefaultChange(input: { scope: 'env' | 'project'; projectRoot?: string | null; to: PermissionMode }): PendingDefaultChange {
    return requestDefaultChange(this.db, { ...input, at: this.now() });
  }

  pendingDefaultChange(nonce: string): PendingDefaultChange | null {
    return pendingDefaultChange(this.db, nonce);
  }

  /** 第二步：复述同一档模式才算确认。 */
  confirmDefaultChange(nonce: string, to: PermissionMode): ConfirmResult {
    return confirmDefaultChange(this.db, nonce, { to, at: this.now() });
  }

  // ---------- 审批请求（FR-PRM-01、03、04、05；FR-SEC-15） ----------

  /** 提供方发来一条权限请求。在编排器的事务里调用，返回的决定由编排器落成待办与事件。 */
  onRequest(request: IncomingRequest, context: { mode: PermissionMode }): Decision {
    return this.engine.onRequest(request, context);
  }

  /** 答复一条挂着的请求。答复原样交还给智能体。 */
  respond(input: { threadId: string; requestId: string; answer: { optionId: string } | { text: string }; actor?: string | null }): RespondResult {
    return this.engine.respond({ ...input, actor: input.actor ?? null });
  }

  openCards(threadId: string): ApprovalCard[] {
    return this.engine.openCards(threadId);
  }

  /** 审批卡上要显示的确切内容（收件箱的投影用它）。接法：`approvalOf: (threadId, requestId) => permissions.approvalDetails(threadId, requestId)`。 */
  approvalDetails(threadId: string, requestId: string): { command: string[] | null; paths: string[] | null; agentName: string | null } | null {
    return this.engine.details(threadId, requestId);
  }

  /** 会话结束、线程归档、服务重启时调用。 */
  cancelOpen(threadId: string, reason: string): number {
    return this.engine.cancelOpen(threadId, reason);
  }

  /** 提供方自己撤回了一条请求（ProviderEvent 的 request.cancelled）时调用。只作废这一条。 */
  cancelRequest(threadId: string, requestId: string, reason: string): boolean {
    return this.engine.cancel(threadId, requestId, reason);
  }

  /** 线程内的审批留痕。 */
  audit(threadId: string): AuditEntry[] {
    return this.engine.audit(threadId);
  }

  // ---------- Git hooks 的确认（FR-PRM-07） ----------

  /** 这个仓库里推送时会触发的 hook 文件。 */
  listPushHooks(repoDir: string): string[] {
    return listPushHooks(repoDir);
  }

  /** 一条推送要不要先问人。 */
  evaluatePush(input: { mode: PermissionMode; branch: string; hookFiles: readonly string[]; canPresentConfirmation: boolean }): PushDecision {
    return evaluatePush(input);
  }

  /** 人确认或拒绝了这次会触发 hook 的推送，留痕。 */
  recordPushDecision(input: {
    threadId: string;
    mode: PermissionMode;
    branch: string;
    hookFiles: readonly string[];
    confirmed: boolean;
    actor?: string | null;
  }): number {
    return recordPushDecision(this.db, { ...input, actor: input.actor ?? null, at: this.now() });
  }

  hookFingerprints(files: readonly string[]): { file: string; sha256: string | null }[] {
    return hookFingerprints(files);
  }

  /** 模式的中文名，给界面与提示用。 */
  label(mode: PermissionMode): string {
    return label(mode);
  }

  /** 线程的隔离标识（FR-PRM-13）：完全访问且没有沙箱是“未隔离”，有沙箱是“沙箱”，其余不标。 */
  isolation(threadId: string, context: { sandbox?: boolean | null } = {}): IsolationView | null {
    const own = threadMode(this.db, threadId);
    return own === null ? null : isolationView({ mode: own.mode, sandbox: context.sandbox });
  }
}

export { ISOLATION_DETAILS, ISOLATION_LABELS, isolationView, type Isolation, type IsolationInput, type IsolationView } from './isolation.ts';
