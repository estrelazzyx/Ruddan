/**
 * @marina/terminal-host
 *
 * 终端宿主：独立于服务端主进程的伪终端宿主（FR-TRM-03、06、07）。用法和接线说明见同目录的 README.md。
 */

export {
  HOST_NAME,
  MAX_LINE_BYTES,
  PROTOCOL_MAX,
  PROTOCOL_MIN,
  FrameError,
  encodeFrame,
  negotiateProtocol,
  parseFrame,
  proveToken,
  type EnsureReplay,
  type ForegroundSample,
  type HostErrorCode,
  type HostFrame,
  type HostFrameRecord,
  type HostSessionInfo,
  type HostSessionSpec,
  type ProtocolRange,
  type RawFrame,
  type TerminalSessionKind,
} from './protocol.ts';

export { NodePtyBackend, type PtyBackend, type PtyExit, type PtyHandle, type PtySpawnInput } from './pty-backend.ts';
export { ForegroundSampler, createForegroundProbe, type ForegroundProbe } from './foreground.ts';
export { TerminalHost, type HostConnection, type HostLink, type TerminalHostOptions } from './host.ts';
export { listenHost, type RunningHostServer } from './host-server.ts';
export {
  HostProtocolError,
  TerminalHostClient,
  connectTerminalHost,
  ensureTerminalHost,
  type Attached,
  type ConnectOptions,
  type EnsureOptions,
  type HostExit,
  type OutputFrame,
  type StreamHandlers,
} from './client.ts';
export { ensureToken, readToken, terminalHostPaths, type TerminalHostPaths } from './paths.ts';
export { agentSessionId, createHostPtyAdapter, type HostPtyAdapterOptions, type TerminalHostLike } from './host-pty-adapter.ts';
