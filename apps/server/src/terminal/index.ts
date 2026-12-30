/**
 * 服务端的终端模块（FR-TRM-01、03、05、06、07）。
 *
 * 终端本身在独立的终端宿主进程里（@marina/terminal-host），主进程升级或崩溃不影响它们。
 * 这里管的是服务端这一侧的事：
 * - 用户终端的打开、关闭、输入、滚屏；
 * - 所有终端会话的记录，智能体的和用户的分开；
 * - “现在前台是谁”的判断；
 * - 端口发现。
 *
 * 怎么接进 app.ts 见同目录的 README.md。
 */

export { DEFAULT_MAX_SAMPLE_AGE_MS, classifyForeground } from './foreground.ts';
export { descendants, listSessionPorts, parseAddress, parseListeners, parseProcessTree, type RunCommand } from './ports.ts';
export { Scrollback } from './scrollback.ts';
export { TerminalService, type OpenTerminalInput, type SyncReport, type TerminalServiceOptions } from './service.ts';
export { TerminalStore } from './store.ts';
export type {
  ForegroundKind,
  ForegroundState,
  ListeningPort,
  SessionPorts,
  TerminalEndReason,
  TerminalFrame,
  TerminalHostPort,
  TerminalKind,
  TerminalRecord,
  TerminalScrollback,
  TerminalState,
  ThreadTerminals,
} from './types.ts';
