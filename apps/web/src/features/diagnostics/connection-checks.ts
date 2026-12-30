import type { Locale } from '../../lib/i18n/index.ts';
import type { ConnectionState, DiagnosticsReport } from '../../lib/transport.ts';

type Topic = 'host' | 'service' | 'port' | 'dns' | 'clock' | 'credentials';
type Check = { topic: Topic; label: string; action: string };

const checks: Record<Locale, Check[]> = {
  'zh-CN': [
    { topic: 'host', label: '主机休眠', action: '若主机待机后断开，请唤醒主机，接通电源，确认它已恢复联网后再重试。' },
    { topic: 'service', label: '服务未启动', action: '在主机上打开 Ruddan，确认本机页面能正常使用。若本机也打不开，请启动 Ruddan 服务并查看启动提示。' },
    { topic: 'port', label: '端口被封或填错', action: '若仅其他设备连不上，请核对主机显示的访问地址和端口。连接受限时，请管理员确认该网络允许访问这个端口。' },
    { topic: 'dns', label: '域名解析失败', action: '核对主机名的拼写，确认设备已接入能解析该名称的网络或 VPN。重新连入后刷新页面。' },
    { topic: 'clock', label: '时钟偏差', action: '在主机和这台设备上开启自动设置日期与时间。等两端时间同步后，重新连接或配对。' },
    { topic: 'credentials', label: '凭据不一致', action: '先核对主机和环境，再检查「设备配对与共享」里的设备授权。授权失效时，请主机生成新配对码或访客链接。' },
  ],
  en: [
    { topic: 'host', label: 'Host asleep', action: 'If the connection dropped when the host went to sleep, wake it, plug it in and wait for it to reconnect to the network.' },
    { topic: 'service', label: 'Service stopped', action: 'Open Ruddan on the host. If the local page does not load, start the Ruddan service and check its startup messages.' },
    { topic: 'port', label: 'Blocked or incorrect port', action: 'If only other devices are affected, check the address and port shown on the host. Ask the network administrator whether this port is allowed.' },
    { topic: 'dns', label: 'DNS resolution', action: 'Check the spelling of the host name. Reconnect to the network or VPN that resolves that name, then reload this page.' },
    { topic: 'clock', label: 'Clock difference', action: 'Enable automatic date and time on both devices. Once their clocks agree, reconnect or pair again.' },
    { topic: 'credentials', label: 'Credential mismatch', action: 'Verify the host and environment, then check device access in Pairing & sharing. If access expired, request a new pairing code or guest link.' },
  ],
};

export function connectionChecks(locale: Locale, reason?: string) {
  // 只有握手明确报告的错误才调整顺序。断线和超时都不足以推断端口、DNS 或主机状态。
  const first = reason === 'clock_skew' ? 'clock'
    : reason && ['wrong_environment', 'proof_rejected', 'key_unusable', 'invalid_grant', 'unauthorized', 'session_revoked', 'code_expired', 'invalid_code', 'code_used'].includes(reason)
      ? 'credentials' : null;
  const items = checks[locale];
  return first ? [...items.filter(c => c.topic === first), ...items.filter(c => c.topic !== first)] : items;
}

export function stageSummary({ stages }: DiagnosticsReport) {
  const failed = stages.find(s => s.status === 'failed');
  const skipped = stages.some(s => s.status === 'skipped');
  const unknown = stages.every(s => s.status === 'skipped') || stages.some(s => s.status === 'unknown');
  return { failed, unknown, skipped, help: unknown || (!failed && skipped) || Boolean(failed && !failed.fix?.trim()) };
}

export interface DiagnosticScope {
  transport: object;
  environmentId: string;
  startedAt: number;
  sessionId?: string;
  locale: Locale;
}

// 断线期间、切换环境以及服务重启之后，都不能显示或导出上一条连接的结论。
export function sameConnection(scope: DiagnosticScope, current: DiagnosticScope | null, state: ConnectionState) {
  return state === 'online' && !!current && scope.transport === current.transport &&
    scope.environmentId === current.environmentId && scope.startedAt === current.startedAt &&
    scope.sessionId === current.sessionId && scope.locale === current.locale;
}
