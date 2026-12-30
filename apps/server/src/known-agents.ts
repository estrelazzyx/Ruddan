import { KNOWN_AGENTS } from '@marina/onboarding-core/guidance';

/** 设置、主机自检和首启使用同一份程序名与显示顺序。 */
export const KNOWN_AGENT_BINARIES: readonly string[] = KNOWN_AGENTS.map(agent => agent.binary);
