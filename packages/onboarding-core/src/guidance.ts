import type { Localized } from './locale.ts';

/**
 * 首启向导认识的智能体，以及它们的官方安装指引。
 * 这份清单只用于向导的展示与分流；编排逻辑不认这里的任何一个名字（DP-3）。顺序即展示顺序。
 */
export interface AgentGuide {
  /** 官方安装指引的地址；没有可用地址时为空字符串。 */
  url: string;
  /**
   * `reachable`：2026-12-29 用 HTTP 请求确认过地址能打开，且是公认的位置。
   * `unverified`：地址能打开，但没有核实它是不是官方安装指引。
   * `none`：没有找到可用的官方地址。
   */
  status: 'reachable' | 'unverified' | 'none';
}

export interface KnownAgent {
  id: string;
  label: string;
  binary: string;
  install: AgentGuide;
}

export const KNOWN_AGENTS: readonly KnownAgent[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    binary: 'claude',
    install: { url: 'https://code.claude.com/docs/en/setup', status: 'reachable' },
  },
  {
    id: 'codex',
    label: 'Codex',
    binary: 'codex',
    install: { url: 'https://developers.openai.com/codex/cli/', status: 'reachable' },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    binary: 'opencode',
    install: { url: 'https://opencode.ai/docs/', status: 'reachable' },
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    binary: 'gemini',
    install: { url: 'https://geminicli.com/docs/get-started/installation/', status: 'reachable' },
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    binary: 'qwen',
    install: { url: 'https://github.com/QwenLM/qwen-code', status: 'reachable' },
  },
  {
    id: 'kimi',
    label: 'Kimi Code',
    binary: 'kimi',
    install: { url: 'https://github.com/MoonshotAI/kimi-code', status: 'reachable' },
  },
  {
    id: 'iflow',
    label: 'iFlow',
    binary: 'iflow',
    install: { url: 'https://www.iflow.cn/', status: 'unverified' },
  },
  { id: 'codebuddy', label: 'CodeBuddy', binary: 'codebuddy', install: { url: 'https://www.codebuddy.cn/docs/cli/installation', status: 'reachable' } },
  { id: 'zcode', label: 'ZCode', binary: 'zcode', install: { url: 'https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/01-quickstart.md', status: 'reachable' } },
];

/** 给「找不到可用的官方指引」的情况准备的一句话。 */
export const NO_GUIDE: Localized = {
  zh: '没有找到可用的官方安装指引，请以该智能体的官方文档为准。',
  en: 'No official install guide is available here; please refer to the agent’s official documentation.',
};
