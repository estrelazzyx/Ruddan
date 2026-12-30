import { claudeEffortLevels, codexEffortLevels, RpcError, type ThreadSummary } from '@marina/contracts';
import type { Orchestrator } from './orchestrator/index.ts';
import { defaultProgram } from './providers/native-command.ts';

/** 仅从主机登记的驱动、实例选程序。外部文字永远不能提供命令、环境变量、路径或权限模式。 */
export interface AgentChoice { driverId: string; providerInstanceId?: string; model?: string; effort?: string }

export function agentSpec(core: Orchestrator, input: AgentChoice) {
  const { driverId, providerInstanceId, model, effort } = input;
  const caps = core.capabilities(driverId);
  if (!caps || caps.output !== 'structured' || !caps.detectsTurnEnds) {
    throw new RpcError('unsupported', '需要支持结构化消息和回合状态的智能体。');
  }
  if (caps.permissionModes.length && !caps.permissionModes.includes('supervised')) {
    throw new RpcError('unsupported', '此智能体不支持监督模式。');
  }
  if (model !== undefined && (!caps.supportsModelSelection || !model.trim() || model !== model.trim() ||
      model.length > 200 || /^-|[\x00-\x1f\x7f]/.test(model))) {
    throw new RpcError('invalid_params', '请检查模型 ID 或选用程序默认模型。');
  }
  if (effort !== undefined) {
    const levels = driverId === 'claude' ? claudeEffortLevels(model) : driverId === 'codex' ? codexEffortLevels(model) : [];
    if (!caps.supportsTurnEffort || !levels.includes(effort)) {
      throw new RpcError('unsupported', '所选智能体或模型不支持此推理强度，请重新选择。');
    }
  }
  const program = defaultProgram(driverId);
  if (providerInstanceId) {
    const profile = core.modules.profiles?.find(providerInstanceId);
    if (!profile || profile.driverId !== driverId) throw new RpcError('not_found', '请重新选择智能体账号。');
  } else if (!program) throw new RpcError('invalid_params', '该智能体需要指定已配置的账号。');
  return {
    ...(providerInstanceId ? { providerInstanceId } : { driverId, command: [program!] }),
    ...(model ? { model } : {}), ...(effort ? { effort } : {}), mode: 'supervised' as const,
  };
}

export function threadBlock(core: Orchestrator, thread: ThreadSummary): 'archived' | 'workspace' | null {
  if (thread.isArchived) return 'archived';
  if (thread.workspace === 'worktree' && !core.modules.workspace.getWorktree(thread.id)) return 'workspace';
  return null;
}

export function requireLiveThread(core: Orchestrator, threadId: string): ThreadSummary {
  const thread = core.store.getThread(threadId);
  if (!thread) throw new RpcError('not_found', '未找到对话。');
  const block = threadBlock(core,thread);
  if (block === 'archived') throw new RpcError('conflict', '对话已归档。');
  if (block === 'workspace') throw new RpcError('conflict', '工作树已清理。');
  return thread;
}
