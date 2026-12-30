import { issueRef } from './issues.ts';
import type { ProviderInstance } from './providers/types.ts';
import { isAbsolute } from 'node:path';
import { claudeEffortLevels, codexEffortLevels, PERMISSION_MODES, type ClientCommand, type CommandErrorCode, type ProviderTarget } from '@marina/contracts';

export type ValidatedCommand =
  | { ok: true; command: KernelCommand }
  | { ok: false; code: CommandErrorCode; message: string };

/** 实例版本只能来自本机配置。建工作树等异步步骤结束后用它再核对一次。 */
type CreateInput = Extract<ClientCommand, { type: 'thread.create' }> & { instanceRevision?: number };
export type CreateCommand =
  | (CreateInput & { driverId: string; command: string[]; projectRoot: string })
  | (CreateInput & { driverId: string; command: string[]; projectRoot?: undefined; cwd: string });
export type KernelCommand = Exclude<ClientCommand, { type: 'thread.create' }> | CreateCommand;

type Params = Record<string, unknown>;

const isRecord = (value: unknown): value is Params =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const LIMITS = {
  commandId: 128,
  threadId: 128,
  itemId: 128,
  requestId: 512,
  driverId: 64,
  title: 200,
  model: 200,
  arg: 4096,
  args: 32,
  cwd: 4096,
  envEntries: 64,
  envKey: 256,
  envValue: 16384,
  text: 64 * 1024,
  optionId: 256,
  cols: 1000,
  rows: 500,
} as const;

const bad = (message: string): ValidatedCommand => ({ ok: false, code: 'invalid_params', message });

/** 非空、不超长、不含 NUL 的字符串；不合法时返回 null。 */
function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return null;
  return value.includes('\0') ? null : value;
}

/** 允许为空的字符串（空输入等同按下回车）。 */
function freeText(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length > max) return null;
  return value.includes('\0') ? null : value;
}

/** 绝对路径；不合法时返回 null。 */
function path(value: unknown, max: number): string | null {
  const candidate = text(value, max);
  return candidate !== null && isAbsolute(candidate) ? candidate : null;
}

function integer(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function threadIdOf(input: Params): string | null {
  return text(input.threadId, LIMITS.threadId);
}

const validEffort = (value: unknown): value is string => typeof value === 'string' &&
  ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].includes(value);

export function providerTarget(value: unknown): ProviderTarget | null {
  if (!isRecord(value) || Object.keys(value).some(k =>
    !['driverId', 'instanceId', 'model', 'effort', 'history', 'maxChars'].includes(k))) return null;
  const { driverId, instanceId, model, effort, history, maxChars } = value;
  if (effort !== undefined && !validEffort(effort)) return null;
  if (typeof driverId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(driverId)) return null;
  if (instanceId !== null && (typeof instanceId !== 'string' || !text(instanceId, LIMITS.itemId))) return null;
  if (model !== null && (typeof model !== 'string' || !text(model, LIMITS.model) || model.trim() !== model ||
      /^-|[\x00-\x1f\x7f]/.test(model))) return null;
  if (history !== 'auto' && history !== 'transfer' && history !== 'fresh') return null;
  if (typeof maxChars !== 'number' || !integer(maxChars, 512, 32768)) return null;
  return { driverId, instanceId, model, history, maxChars, ...(effort ? { effort } : {}) };
}

/** 答复：{ optionId } 或 { text }。 */
function responseOf(input: Params): { optionId: string } | { text: string } | null {
  if (!isRecord(input.response)) return null;
  if ('optionId' in input.response) {
    const optionId = text(input.response.optionId, LIMITS.optionId);
    return optionId === null ? null : { optionId };
  }
  const reply = freeText(input.response.text, LIMITS.text);
  return reply === null ? null : { text: reply };
}

/**
 * 命令来自客户端，一律当作不可信输入。校验通过后返回一份逐字段重新构造的命令，
 * 后面只用这份干净的对象，不再碰原始输入。
 * 还没接进内核的能力明确拒绝，不悄悄接受。
 */
export function validateCommand(input: unknown, findInstance?: (id: string) => ProviderInstance | null): ValidatedCommand {
  if (!isRecord(input)) return bad('命令必须是一个对象');
  const commandId = text(input.commandId, LIMITS.commandId);
  if (commandId === null) return bad('commandId 必须是 1 到 128 个字符的字符串');

  switch (input.type) {
    case 'thread.create': {
      // 空串与 null 是旧客户端表示未选择实例的写法。
      const id = input.providerInstanceId;
      let instance: ProviderInstance | null = null;
      if (id !== undefined && id !== null && id !== '') {
        if (typeof id !== 'string' || !text(id, LIMITS.itemId)) return bad('providerInstanceId 不合法');
        if (input.driverId !== undefined || input.command !== undefined || input.env !== undefined) {
          return bad('选择实例后不能覆盖驱动、启动命令或环境变量');
        }
        if (!findInstance) return { ok: false, code: 'unsupported', message: '当前环境未提供实例配置' };
        instance = findInstance(id);
        if (!instance?.program) return { ok: false, code: 'not_found', message: '实例不可用，请重新选择' };
      }
      const driverId = text(instance?.driverId ?? input.driverId, LIMITS.driverId);
      if (driverId === null) return bad('driverId 不合法');
      const command = instance ? [instance.program, ...instance.args] : input.command;
      if (!Array.isArray(command) || command.length === 0 || command.length > LIMITS.args) {
        return bad(`command 必须是 1 到 ${LIMITS.args} 个字符串的数组`);
      }
      const args: string[] = [];
      for (const item of command) {
        const arg = text(item, LIMITS.arg);
        if (arg === null) return bad('command 的每一项都必须是非空字符串');
        args.push(arg);
      }
      const projectRoot = input.projectRoot === undefined ? undefined : path(input.projectRoot, LIMITS.cwd);
      if (projectRoot === null) return bad('projectRoot 必须是绝对路径');
      const cwd = input.cwd === undefined ? undefined : path(input.cwd, LIMITS.cwd);
      if (cwd === null) return bad('cwd 必须是绝对路径');
      if (projectRoot === undefined && cwd === undefined) return bad('临时线程必须给出工作目录 cwd');
      const mode = input.mode === undefined ? undefined : input.mode;
      if (mode !== undefined && !PERMISSION_MODES.includes(mode as (typeof PERMISSION_MODES)[number])) return bad('mode 不是受支持的运行模式');
      if (input.worktree !== undefined && input.worktree !== 'root' && input.worktree !== 'new') return bad('worktree 不合法');
      // 新旧两种写法都认：契约 v1 用 worktree: 'root' | 'new'；Web 界面还在发 workspace: 'root' | 'worktree'。
      const worktree: 'root' | 'new' | undefined =
        input.worktree === 'root' || input.worktree === 'new'
          ? input.worktree
          : input.worktree === undefined && input.workspace === 'worktree'
            ? 'new'
            : undefined;
      if (input.worktree === 'new' && projectRoot === undefined) return bad('新建工作树需要一个项目：请给出 projectRoot');
      if (input.allowHooks !== undefined && typeof input.allowHooks !== 'boolean') return bad('allowHooks 必须是布尔值');
      if (input.effort !== undefined && !validEffort(input.effort)) return bad('推理强度不合法');
      const model = input.model === undefined ? undefined : text(input.model, LIMITS.model);
      if (model === null) return bad('model 不合法');
      let env: Record<string, string> | undefined = instance ? { ...instance.env } : undefined;
      if (input.env !== undefined) {
        if (!isRecord(input.env)) return bad('env 必须是对象');
        env = {};
        for (const [key, value] of Object.entries(input.env)) {
          if (
            Object.keys(env).length >= LIMITS.envEntries ||
            key.length === 0 ||
            key === '__proto__' ||
            key.length > LIMITS.envKey ||
            key.includes('=') ||
            key.includes('\0') ||
            typeof value !== 'string' ||
            value.length > LIMITS.envValue ||
            value.includes('\0')
          ) {
            return bad('env 不合法');
          }
          env[key] = value;
        }
      }
      const issue = input.issue === undefined ? null : issueRef(input.issue);
      if (input.issue !== undefined && !issue) return bad('请填写有效的 GitHub、GitLab、Jira 或 Linear 工单链接');
      const title = input.title === undefined ? undefined : text(input.title, LIMITS.title);
      if (title === null) return bad('title 不合法');
      const rest = {
        type: 'thread.create' as const,
        commandId,
        driverId,
        command: args,
        ...(instance ? { providerInstanceId: instance.id, instanceRevision: instance.updatedAt } : {}),
        ...(issue ? { issue: issue.url } : {}),
        ...(title === undefined ? {} : { title }),
        ...(env === undefined ? {} : { env }),
        ...(mode === undefined ? {} : { mode: mode as (typeof PERMISSION_MODES)[number] }),
        ...(worktree === undefined ? {} : { worktree }),
        ...(input.allowHooks === undefined ? {} : { allowHooks: input.allowHooks }),
        ...(model === undefined ? {} : { model }),
        ...(input.effort ? { effort: input.effort } : {}),
      };
      return projectRoot === undefined
        ? { ok: true, command: { ...rest, cwd: cwd as string } }
        : { ok: true, command: { ...rest, projectRoot, ...(cwd === undefined ? {} : { cwd }) } };
    }
    case 'thread.switchProvider': {
      if (Object.keys(input).some(k => !['type', 'commandId', 'clientMessageId', 'threadId', 'target', 'expectedVersion',
        'text', 'files', 'mentions', 'workMode'].includes(k))) return bad('不支持的切换参数');
      const target = providerTarget(input.target);
      const expectedVersion = input.expectedVersion;
      if (!target || typeof expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedVersion)) {
        return bad('请选择智能体并核对最新的切换预览');
      }
      const parsed = validateCommand({ type: 'thread.send', threadId: input.threadId, commandId,
        text: input.text, files: input.files, mentions: input.mentions, workMode: input.workMode });
      if (!parsed.ok) return parsed;
      if (parsed.command.type !== 'thread.send' || !parsed.command.text.trim()) return bad('切换时消息不能为空');
      const { threadId, text: message, files, mentions } = parsed.command;
      return { ok: true, command: { type: 'thread.switchProvider', commandId, threadId, target, expectedVersion,
        text: message, ...(parsed.command.workMode ? {workMode:parsed.command.workMode}:{}), ...(files ? { files } : {}), ...(mentions ? { mentions } : {}) } };
    }
    case 'thread.send':
    case 'thread.steer': {
      if (input.target !== undefined) return bad('切换智能体需要先核对预览');
      const threadId = threadIdOf(input);
      if (threadId === null) return bad('threadId 不合法');
      const workMode=input.workMode;
      if (workMode !== undefined && workMode !== 'chat' && workMode !== 'goal' && workMode !== 'plan') return bad('工作方式不支持');
      if (input.approvedPlan !== undefined && (!text(input.approvedPlan,128) || workMode !== undefined)) return bad('请确认有效的计划');
      if ((workMode || input.approvedPlan) && (input.type !== 'thread.send' || input.followUp || input.startOnly)) {
        return bad('只能在新回合使用目标或计划');
      }
      const sendText = freeText(input.text, LIMITS.text);
      if (sendText === null) return bad(`text 必须是不超过 ${LIMITS.text} 个字符的字符串`);
      if (input.startOnly !== undefined) {
        if (input.type !== 'thread.send' || input.startOnly !== true || sendText !== '' ||
          ['model', 'effort', 'files', 'attachments', 'mentions', 'followUp'].some(key => input[key] !== undefined)) {
          return bad('只启动通用终端时不能同时发送内容');
        }
        return { ok: true, command: { type: 'thread.send', commandId, threadId, text: '', startOnly: true } };
      }
      if ((input.model !== undefined || input.effort !== undefined || input.files !== undefined || input.mentions !== undefined) && (input.type === 'thread.steer' || input.followUp === 'steer')) return bad('引导当前回合时不能附加文件或引用');
      if (input.effort !== undefined && input.effort !== null && !validEffort(input.effort)) return bad('推理强度不合法');
      const model = input.model === undefined ? undefined : text(input.model, LIMITS.model);
      if (model === null || (model !== undefined && (model.trim() !== model || /^-|[\x00-\x1f\x7f]/.test(model)))) return bad('模型名不合法');
      const files: { name: string; base64: string }[] = [];
      if (input.files !== undefined) {
        if (!Array.isArray(input.files) || input.files.length > 20) return bad('最多附加 20 个文件');
        let total = 0;
        for (const f of input.files) {
          if (!isRecord(f) || typeof f.name !== 'string' || !f.name.trim() || f.name.length > 200 || typeof f.base64 !== 'string') return bad('文件信息不合法');
          total += f.base64.length;
          if (total > 699052 || Buffer.byteLength(f.base64, 'base64') > 524288 || Buffer.from(f.base64, 'base64').toString('base64') !== f.base64) return bad('文件编码错误或合计超过 512 KiB');
          files.push({ name: f.name, base64: f.base64 });
        }
      }
      if (input.mentions !== undefined && (!Array.isArray(input.mentions) || input.mentions.length > 5 || !input.mentions.every(id => typeof id === 'string'))) return bad('最多引用 5 个线程');
      // 旧版附件 ID 尚无存储服务。
      if (input.attachments !== undefined) {
        if (!Array.isArray(input.attachments)) return bad('attachments 必须是数组');
        if (input.attachments.length > 0) return { ok: false, code: 'unsupported', message: '不支持附件 ID，请使用 files 传入文件内容' };
      }
      if (input.type === 'thread.steer') return { ok: true, command: { type: 'thread.steer', commandId, threadId, text: sendText } };
      if (input.followUp !== undefined && input.followUp !== 'steer' && input.followUp !== 'queue') return bad('followUp 只能是 steer 或 queue');
      return {
        ok: true,
        command: {
          type: 'thread.send',
          commandId,
          threadId,
          text: sendText,
          ...(workMode ? {workMode}:{}),
          ...(input.approvedPlan ? {approvedPlan:input.approvedPlan as string}:{}),
          ...(model ? { model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          ...(files.length ? { files } : {}),
          ...(input.mentions?.length ? { mentions: input.mentions as string[] } : {}),
          ...(input.followUp === undefined ? {} : { followUp: input.followUp }),
        },
      };
    }
    case 'thread.respond': {
      const threadId = threadIdOf(input);
      if (threadId === null) return bad('threadId 不合法');
      const requestId = text(input.requestId, LIMITS.requestId);
      if (requestId === null) return bad('requestId 不合法');
      const response = responseOf(input);
      if (response === null) return bad('答复必须是 optionId 或 text');
      return { ok: true, command: { type: 'thread.respond', commandId, threadId, requestId, response } };
    }
    case 'thread.interrupt': {
      const threadId = threadIdOf(input);
      if (threadId === null) return bad('threadId 不合法');
      return { ok: true, command: { type: 'thread.interrupt', commandId, threadId } };
    }
    case 'thread.resize': {
      const threadId = threadIdOf(input);
      const cols = integer(input.cols, 1, LIMITS.cols);
      const rows = integer(input.rows, 1, LIMITS.rows);
      if (threadId === null) return bad('threadId 不合法');
      if (cols === null || rows === null) return bad('cols 和 rows 必须是范围内的整数');
      return { ok: true, command: { type: 'thread.resize', commandId, threadId, cols, rows } };
    }
    case 'thread.goal': {
      const threadId = threadIdOf(input);
      const action = input.action;
      const expectedVersion = text(input.expectedVersion,128);
      if (!threadId || !expectedVersion || (action!=='pause' && action!=='resume' && action!=='finish' && action!=='clear')) {
        return bad('请指定当前目标与操作');
      }
      return {ok:true,command:{type:'thread.goal',commandId,threadId,action,expectedVersion}};
    }
    case 'thread.setMode': {
      const threadId = threadIdOf(input);
      if (threadId === null) return bad('threadId 不合法');
      if (!PERMISSION_MODES.includes(input.mode as (typeof PERMISSION_MODES)[number])) return bad('mode 不是受支持的运行模式');
      return { ok: true, command: { type: 'thread.setMode', commandId, threadId, mode: input.mode as (typeof PERMISSION_MODES)[number] } };
    }
    case 'thread.archive': {
      const threadId = threadIdOf(input);
      if (threadId === null) return bad('threadId 不合法');
      if (input.archived !== undefined && typeof input.archived !== 'boolean') return bad('archived 必须是布尔值');
      if (input.keepWorktree !== undefined && typeof input.keepWorktree !== 'boolean') return bad('keepWorktree 必须是布尔值');
      if (input.expectedCleanup !== undefined && (typeof input.expectedCleanup !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.expectedCleanup) || input.keepWorktree === true || input.archived === false)) {
        return bad('归档清理策略版本无效或与操作冲突');
      }
      // 没给就是归档；给了才带上，免得“没给”被当成“取消归档”。
      return {
        ok: true,
        command: { type: 'thread.archive', commandId, threadId, ...(input.archived === undefined ? {} : { archived: input.archived }),
          ...(typeof input.expectedCleanup === 'string' ? { expectedCleanup: input.expectedCleanup } : {}),
          ...(input.keepWorktree === true ? { keepWorktree: true } : {}) },
      };
    }
    case 'thread.wait': {
      const threadId = threadIdOf(input);
      const expectedLastSeq = integer(input.expectedLastSeq, 0, Number.MAX_SAFE_INTEGER);
      if (threadId === null || expectedLastSeq === null) return bad('请核对线程与最后一条消息');
      const common = { type: 'thread.wait' as const, threadId, commandId, expectedLastSeq };
      const source = input.source;
      if (source === null) return { ok: true, command: { ...common, source } };
      if (!isRecord(source) || Object.keys(source).length !== 2) return bad('请选择提醒时间或另一条线程');
      if (source.kind === 'timer') {
        const dueAt = integer(source.dueAt, 1, 8640000000000000);
        if (dueAt !== null) return { ok: true, command: { ...common, source: { kind: 'timer', dueAt } } };
      }
      if (source.kind === 'thread') {
        const target = threadIdOf(source);
        if (target !== null) return { ok: true, command: { ...common, source: { kind: 'thread', threadId: target } } };
      }
      return bad('提醒时间或要等待的线程无效');
    }
    case 'thread.pin': {
      const threadId = threadIdOf(input);
      if (threadId === null) return bad('threadId 不合法');
      if (typeof input.pinned !== 'boolean') return bad('pinned 必须是布尔值');
      return { ok: true, command: { type: 'thread.pin', commandId, threadId, pinned: input.pinned } };
    }
    case 'thread.retry': {
      const threadId = threadIdOf(input);
      if (threadId === null) return bad('threadId 不合法');
      const seq = input.expectedLastSeq === undefined ? undefined : integer(input.expectedLastSeq, 0, Number.MAX_SAFE_INTEGER);
      if (seq === null) return bad('expectedLastSeq 必须是非负整数');
      return { ok: true, command: { type: 'thread.retry', commandId, threadId,
        ...(seq === undefined ? {} : { expectedLastSeq: seq }) } };
    }
    case 'thread.followUp.cancel': {
      const threadId = threadIdOf(input);
      if (threadId === null) return bad('threadId 不合法');
      return { ok: true, command: { type: 'thread.followUp.cancel', commandId, threadId } };
    }
    case 'inbox.respond': {
      const itemId = text(input.itemId, LIMITS.itemId);
      if (itemId === null) return bad('itemId 不合法');
      const response = responseOf(input);
      if (response === null) return bad('答复必须是 optionId 或 text');
      return { ok: true, command: { type: 'inbox.respond', commandId, itemId, response } };
    }
    case 'inbox.snooze': {
      const itemId = text(input.itemId, LIMITS.itemId);
      if (itemId === null) return bad('itemId 不合法');
      const until = integer(input.until, 1, Number.MAX_SAFE_INTEGER);
      if (until === null) return bad('until 必须是一个时间戳');
      return { ok: true, command: { type: 'inbox.snooze', commandId, itemId, until } };
    }
    case 'inbox.unsnooze':
    case 'inbox.dismiss': {
      const itemId = text(input.itemId, LIMITS.itemId);
      if (itemId === null) return bad('itemId 不合法');
      return { ok: true, command: { type: input.type, commandId, itemId } };
    }
    case 'checkpoint.retry': {
      const threadId = threadIdOf(input);
      const turnId = text(input.turnId, 20);
      if (threadId === null || !turnId || !/^[1-9][0-9]*$/.test(turnId)) return bad('threadId 或 turnId 不合法');
      return { ok: true, command: { type: 'checkpoint.retry', commandId, threadId, turnId } };
    }
    case 'checkpoint.revert': {
      const threadId = threadIdOf(input);
      if (threadId === null) return bad('threadId 不合法');
      const checkpointId = text(input.checkpointId, 64);
      if (checkpointId === null) return bad('checkpointId 不合法');
      if (input.allowShared !== undefined && typeof input.allowShared !== 'boolean') return bad('allowShared 必须是布尔值');
      if (input.expectedVersion !== undefined && (typeof input.expectedVersion !== 'string' ||
          !/^[a-f0-9]{64}$/.test(input.expectedVersion))) return bad('请从检查点列表重新选择版本');
      return {
        ok: true,
        command: {
          type: 'checkpoint.revert',
          commandId,
          threadId,
          checkpointId,
          ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
          ...(input.allowShared === undefined ? {} : { allowShared: input.allowShared }),
        },
      };
    }
    default:
      return bad('未知的命令类型');
  }
}

// 对已有精确目录的模型校验组合。第三方自定义 Codex 部署仍由驱动协商。
export function effortMismatch(driver: string, model: string | null | undefined, effort?: string | null): string | undefined {
  if (!effort) return undefined;
  if (driver === 'claude' && !claudeEffortLevels(model).includes(effort)) {
    return '所选 Claude 模型不支持此推理强度，请更换档位或恢复默认';
  }
  const levels = driver === 'codex' ? codexEffortLevels(model) : [];
  if (levels.length && !levels.includes(effort)) return '所选 Codex 模型不支持此推理强度，请更换档位或恢复默认';
}
