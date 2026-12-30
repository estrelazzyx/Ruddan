import type { Localized } from './locale.ts';
import type { AgentCheckStatus, ScanOutcome } from './scan.ts';
import type { FirstRunStep } from './wizard.ts';

export const AGENT_STATUS: Record<AgentCheckStatus, Localized> = {
  installed: { zh: '已安装', en: 'Installed' },
  notInstalled: { zh: '未安装', en: 'Not installed' },
  notLoggedIn: { zh: '未登录', en: 'Not signed in' },
  notOnPath: { zh: '不在搜索路径里', en: 'Not on the search path' },
  unsupportedVersion: { zh: '版本不兼容', en: 'Unsupported version' },
  overrideInvalid: { zh: '指定路径失效', en: 'Invalid custom path' },
  unknown: { zh: '未确认登录', en: 'Sign-in unverified' },
};

export const SCAN_OUTCOME: Record<ScanOutcome, { title: Localized; hint: Localized }> = {
  ready: {
    title: { zh: '可以开始了', en: 'Ready to go' },
    hint: {
      zh: '可以直接发第一条消息。显示「未登录」的智能体，要先在它自己的官方命令行里登录；Ruddan 不提供登录。',
      en: 'You can send your first message. Agents shown as “Not signed in” need to be signed in from their own official command line; Ruddan does not offer sign-in.',
    },
  },
  needsLogin: {
    title: { zh: '智能体装好了，但还没有登录', en: 'Installed, but not signed in' },
    hint: {
      zh: '请在该智能体自己的官方命令行里登录，然后回来重新扫描。Ruddan 不替你登录，也不读取它的凭据。',
      en: 'Sign in from the agent’s own official command line, then scan again. Ruddan neither signs in for you nor reads its credentials.',
    },
  },
  loginUnknown: {
    title: { zh: '还没法确认登录状态', en: 'Sign-in status unknown' },
    hint: {
      zh: 'Ruddan 不读取智能体的凭据文件，所以无法确认它是否已登录。请在该智能体的官方命令行里自行确认；也可以先继续，发不出去时会如实提示。',
      en: 'Ruddan does not read the agent’s credential files, so it cannot tell whether you are signed in. Check from the agent’s own official command line, or continue; if a message cannot be sent, you will be told.',
    },
  },
  notOnPath: {
    title: { zh: '找到了智能体，但它不在搜索路径里', en: 'Found, but not on the search path' },
    hint: {
      zh: '后台服务按登录 shell 的搜索路径查找程序。可以到设置里为它指定二进制的位置，然后重新扫描。',
      en: 'The background service looks for programs on your login shell’s search path. Set the binary location in Settings, then scan again.',
    },
  },
  unsupportedVersion: {
    title: { zh: '需要更新本机程序', en: 'Update the local program' },
    hint: { zh: '请更换到兼容的程序版本，然后重新扫描。', en: 'Use a supported version, then scan again.' },
  },
  noAgents: {
    title: { zh: '没有找到受支持的智能体', en: 'No supported agent found' },
    hint: {
      zh: '按下面的官方指引安装并登录。也可以先用「通用终端」开始，它不需要任何智能体。',
      en: 'Install and sign in using the official guides below, or start with the generic terminal, which needs no agent.',
    },
  },
};

export const STEP_TITLE: Record<FirstRunStep, Localized> = {
  disclose: { zh: '开始之前', en: 'Before you start' },
  scan: { zh: '查找智能体', en: 'Find agents' },
  project: { zh: '打开项目', en: 'Open a project' },
  firstMessage: { zh: '第一条消息', en: 'First message' },
};

export const GENERIC_TERMINAL_LABEL: Localized = { zh: '通用终端', en: 'Generic terminal' };
