/**
 * 首启扫描与分流（FR-INS-03 第一件事、FR-INS-04）。
 *
 * 这里不做发现本身：每个智能体只做被动的存在性与版本检查，检查函数由调用方注入。
 * 6.1 的规则：扫描不得启动会话，不得触发登录流程，不得运行 hooks。本模块不启动任何进程。
 */
import type { KnownAgent } from './guidance.ts';

export type AgentCheckStatus = 'installed' | 'notInstalled' | 'notLoggedIn' | 'notOnPath' | 'overrideInvalid' | 'unsupportedVersion' | 'unknown';

export interface AgentCheckResult {
  id: string;
  label: string;
  binary: string;
  status: AgentCheckStatus;
  version: string | null;
}

/** 调用方注入的单个智能体检查。只允许被动的存在性与版本检查；不得启动会话、触发登录或运行 hooks。 */
export type CheckAgent = (
  agent: KnownAgent,
) =>
  | Promise<Pick<AgentCheckResult, 'status' | 'version'>>
  | Pick<AgentCheckResult, 'status' | 'version'>;

/** 最拦路的那一个结论，决定向导下一步给什么指引。 */
export type ScanOutcome = 'ready' | 'needsLogin' | 'loginUnknown' | 'notOnPath' | 'unsupportedVersion' | 'noAgents';

export interface AgentGuidanceItem {
  id: string;
  label: string;
  install: KnownAgent['install'];
}

export interface ScanSummary {
  agents: AgentCheckResult[];
  outcome: ScanOutcome;
  /** 可以直接用的智能体（已安装且已登录）的标识。 */
  usable: string[];
  /** 有本机可执行文件和适配器，登录状态未确认。只能由用户主动选用。 */
  selectable?: string[];
  /** 一个智能体都用不了时给出的安装指引；其他情况下为空。 */
  guidance: AgentGuidanceItem[];
  /** 「通用终端」入口始终可用：它不需要任何智能体（FR-INS-04）。 */
  genericTerminal: true;
}

/** 从检查结果得出结论。未登录不会被说成未安装：两类状态各自保留在 agents 里。 */
export function triage(agents: readonly AgentCheckResult[]): ScanOutcome {
  const statuses = agents.map((agent) => agent.status);
  if (statuses.includes('installed')) return 'ready';
  if (statuses.includes('notLoggedIn')) return 'needsLogin';
  if (statuses.includes('unknown')) return 'loginUnknown';
  if (statuses.includes('notOnPath') || statuses.includes('overrideInvalid')) return 'notOnPath';
  if (statuses.includes('unsupportedVersion')) return 'unsupportedVersion';
  return 'noAgents';
}

export async function runFirstRunScan(
  agents: readonly KnownAgent[],
  check: CheckAgent,
): Promise<ScanSummary> {
  // 逐个检查，不并发：扫描阶段不给本机添不必要的负载，结果顺序也稳定。
  const results: AgentCheckResult[] = [];
  for (const agent of agents) {
    let found: Pick<AgentCheckResult, 'status' | 'version'>;
    try {
      found = await check(agent);
    } catch {
      // 一个智能体查不出来不应该拖垮整个向导：如实记成「未知」。
      found = { status: 'unknown', version: null };
    }
    // 标识、名称、程序名一律以清单为准：检查函数的返回值只能贡献状态和版本，不能把结果记到别的智能体名下。
    results.push({ ...found, id: agent.id, label: agent.label, binary: agent.binary });
  }
  const outcome = triage(results);
  return {
    agents: results,
    outcome,
    usable: results.filter((agent) => agent.status === 'installed').map((agent) => agent.id),
    guidance: outcome === 'noAgents' ? agents.map((agent) => ({ ...agent })) : [],
    genericTerminal: true,
  };
}
