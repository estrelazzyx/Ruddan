/** FR-OPS-04、09。报告只描述这条连接和本机状态，不访问来路不明的地址，也不主动重放凭据。 */
import { RpcError, type DiagnosticStage, type DiagnosticsReport, type ProviderFinding } from '@marina/contracts';
import type { Db } from './db.ts';
import { invalid, optionalInt, recordOf } from './params.ts';
import type { AppContext, Connection } from './rpc.ts';

const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const DAY = 86_400_000;
const failure = `(
  payload GLOB '{"type":"error",*'
  OR (payload GLOB '{"type":"turn.end",*' AND json_extract(payload,'$.reason')='error')
  OR (payload GLOB '{"type":"session.exited",*' AND json_extract(payload,'$.exitCode')<>0)
  OR (payload GLOB '{"type":"tool.result",*' AND json_extract(payload,'$.ok')=0)
  OR (payload GLOB '{"type":"message.delivery",*' AND json_extract(payload,'$.state')='failed')
)`;

export function indexDiagnostics(db: Db) {
  db.ensureSchema('diagnostics', [`CREATE INDEX diagnostic_failure_time ON events(at DESC,seq DESC) WHERE ${failure};`]);
}

// 错误消息可能嵌入整条命令、用户对话或环境变量。只选择固定类别，不拼入原文或路径。
const categories: [RegExp, string, string][] = [
  [/ENOSPC|no space left|磁盘空间不足/i, '主机可用存储空间不足', 'The host ran out of storage.'],
  [/EACCES|EPERM|permission denied|权限不足/i, '操作被系统权限阻止', 'The operating system denied access.'],
  [/ENOENT|command not found|找不到程序/i, '找不到指定程序或文件', 'A required program or file was not found.'],
  [/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|网络连接失败/i, '智能体的网络请求失败', 'An agent network request failed.'],
  [/ETIMEDOUT|timed out|超时/i, '等待操作完成超时', 'An operation timed out.'],
  [/quota|rate.?limit|限流|额度/i, '提供方报告限流或额度不足', 'The provider reported a rate or usage limit.'],
  [/unauthorized|authentication failed|not logged in|登录失效|未登录/i, '提供方登录状态需要检查', 'Check the provider sign-in status.'],
];

function recent(db: Db, now: number, en: boolean): DiagnosticsReport['recentErrors'] {
  const rows = db.raw.prepare(`SELECT at, json_extract(payload,'$.type') AS kind,
      CASE WHEN payload GLOB '{"type":"error",*' THEN substr(json_extract(payload,'$.message'),1,2048) END AS detail
    FROM events WHERE ${failure} AND at BETWEEN ? AND ? ORDER BY at DESC,seq DESC LIMIT 20`).all(now - 7 * DAY, now);
  return rows.map(row => {
    const at = Number(row.at);
    switch (row.kind) {
      case 'message.delivery': return { at, message: en ? 'A message could not be delivered.' : '一条消息未能送达智能体' };
      case 'tool.result': return { at, message: en ? 'A tool reported a failure.' : '工具调用失败' };
      case 'turn.end': return { at, message: en ? 'An agent turn failed.' : '智能体回合执行失败' };
      case 'session.exited': return { at, message: en ? 'An agent process exited with an error.' : '智能体进程异常退出' };
      default: {
        const category = categories.find(([pattern]) => pattern.test(String(row.detail)));
        return { at, message: category?.[en ? 2 : 1] ?? (en ? 'An agent or workspace operation failed.' : '智能体或工作区操作失败') };
      }
    }
  });
}

export function safeFinding(finding: ProviderFinding): ProviderFinding {
  const binary = /^[a-z][a-z0-9._-]{0,63}$/i.test(finding.binary) && !/^sk-/i.test(finding.binary) ? finding.binary : 'unknown';
  if (finding.status === 'notInstalled') return { binary, status: finding.status };
  const path = '…/' + binary;
  if (finding.status === 'overrideInvalid') return { binary, status: finding.status, path };
  // --version 的整行也可能不是版本，报告只保留版本数字。
  const version = finding.version?.match(/(?:^|[\s(])v?(\d{1,6}\.\d{1,6}(?:\.\d{1,6}){0,2})(?=[\s+)-]|$)/i)?.[1] ?? null;
  if (finding.status === 'notOnServicePath') return { binary, status: finding.status, path, ...(version ? { version } : {}) };
  return { binary, status: finding.status, path, version, loginState: 'unknown', ...(finding.customPath ? { customPath: true } : {}) };
}

export async function diagnose(ctx: AppContext, conn: Connection, value: unknown): Promise<DiagnosticsReport> {
  if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客无法读取环境诊断');
  const p = recordOf(value);
  if (Object.keys(p).some(k => k !== 'clientTime' && k !== 'locale')) invalid('诊断只接受客户端时间与显示语言');
  const clientTime = optionalInt(p, 'clientTime', 0, 8_640_000_000_000_000);
  if (p.locale !== undefined && p.locale !== 'zh-CN' && p.locale !== 'en') invalid('诊断语言无效');
  const en = p.locale === 'en';
  const tr = (zh: string, english: string) => en ? english : zh;
  const status = ctx.getStatus();
  const remote = !!conn.transport || conn.sessionId !== undefined;
  const stages: DiagnosticStage[] = [];
  function stage(id: string, label: string, status: DiagnosticStage['status'], detail: string, fix: string | null = null) {
    stages.push({ id, label, status, detail, fix });
  }
  stage('host', tr('主机响应', 'Host response'), 'ok',
    tr('主机已响应本次请求，无法据此判断此前是否休眠。', 'The host responded now. Its previous sleep state is unknown.'));
  stage('service', tr('Ruddan 服务', 'Ruddan service'), 'ok',
    tr('当前服务可用，协议版本 v', 'The service responded using protocol v') + status.protocol);
  const gateway = tr('远程访问端口', 'Remote access port');
  if (remote) {
    stage('lan', gateway, 'ok', tr('当前设备已通过远程网关连接。', 'This device connected through the remote gateway.'));
  } else if (!status.networkAccess) {
    stage('lan', gateway, 'skipped', tr('仅本机访问，远程网关未开启。', 'Local access only. The remote gateway is off.'));
  } else if (!status.remote) {
    stage('lan', gateway, 'failed', tr('已启用网络访问，但网关未能监听端口。', 'Remote access is enabled but the gateway is not listening.'),
      tr('在主机上检查端口是否被占用，处理冲突后从设置页重启网络访问。',
        'Check for a port conflict on the host, resolve it and restart network access in Settings.'));
  } else {
    stage('lan', gateway, 'unknown', tr('网关正在监听端口 ' + status.remote.port + '。请在目标设备上验证能否连接。',
      'The gateway is listening on port ' + status.remote.port + '. Check reachability from the target device.'));
  }
  stage('dns', tr('域名解析', 'DNS resolution'), remote ? 'unknown' : 'skipped',
    remote ? tr('连接已建立，无法单独验证客户端的域名解析。', 'Connected. Client-side DNS resolution cannot be confirmed separately.')
      : tr('本机连接无需验证远程域名。', 'Local access does not require a remote DNS lookup.'));
  const clock = tr('两端时钟', 'Clock difference');
  if (clientTime === undefined) {
    stage('clock', clock, 'skipped', tr('客户端未提供时间。', 'The client did not send a timestamp.'));
  } else {
    const skew = Math.abs(status.now - clientTime);
    const failed = skew > MAX_CLOCK_SKEW_MS;
    const seconds = Math.round(skew / 1000);
    stage('clock', clock, failed ? 'failed' : 'ok',
      tr('估计相差 ' + seconds + ' 秒，含传输延迟。配对上限为 5 分钟。',
        'Estimated difference of ' + seconds + ' s including latency. The pairing limit is 5 minutes.'),
      failed ? tr('在主机和此设备开启自动校时，再重新配对。', 'Enable automatic time on both devices, then pair again.') : null);
  }
  const creds = tr('当前设备凭据', 'Device credentials');
  if (!remote) {
    stage('creds', creds, 'skipped', tr('本机回环连接无需配对。', 'Loopback access does not require pairing.'));
  } else if (conn.sessionId && ctx.auth.isSessionValid(conn.sessionId)) {
    stage('creds', creds, 'ok', tr('当前设备会话有效。', 'The device session is active.'));
  } else {
    // 远程网关会在分发前拒绝无效会话，不能把诊断当成新的鉴权入口。
    throw new RpcError('unauthorized', tr('会话已失效，请重新配对。', 'Session no longer valid. Pair again.'));
  }

  const errors = conn.scopes.includes('thread:read') ? recent(ctx.orchestrator.store.db, status.now, en) : [];
  let providers: ProviderFinding[] = [];
  const agents = tr('智能体程序', 'Agent programs');
  if (!conn.scopes.includes('provider:read')) {
    stage('providers', agents, 'skipped', tr('当前设备没有智能体读取权限。', 'This device cannot read agent information.'));
  } else {
    try {
      providers = (await ctx.discover()).findings.map(safeFinding);
      const available = providers.filter(f => f.status === 'found' || f.status === 'notOnServicePath').length;
      if (!providers.length) {
        stage('providers', agents, 'skipped', tr('没有配置待检查的程序。', 'No programs configured for discovery.'));
      } else if (providers.some(f => f.status === 'overrideInvalid')) {
        stage('providers', agents, 'failed', tr('指定的智能体程序路径已失效。', 'A custom agent path is invalid.'),
          tr('请在主机的设置中更正程序路径，或恢复自动查找后重新检查。', 'On the host, fix the path in Settings or restore automatic discovery, then check again.'));
      } else if (!available) {
        stage('providers', agents, 'failed', tr('没有找到可执行的智能体程序。', 'No agent executable found.'),
          tr('检查智能体安装位置和登录终端的 PATH，然后重新检查。', 'Check the installation and login shell PATH, then check again.'));
      } else {
        stage('providers', agents, 'ok', tr('已发现 ' + available + ' 个程序，未检查登录状态。',
          'Found ' + available + ' programs. Sign-in status was not checked.'));
      }
    } catch {
      stage('providers', agents, 'failed', tr('未能完成程序检查。', 'Agent discovery failed.'),
        tr('检查主机上登录终端和程序的执行权限，再重新检查。', 'Check execution permissions for the login shell and agent programs, then try again.'));
    }
  }
  if (conn.sessionId && !ctx.auth.isSessionValid(conn.sessionId)) throw new RpcError('unauthorized', '会话已失效');
  return { generatedAt: status.now, stages, providers, recentErrors: errors };
}
