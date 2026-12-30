import { KNOWN_AGENTS, runFirstRunScan } from '@marina/onboarding-core';
import type { DisclosureItem, ScanSummary } from '@marina/contracts';
import type { AppContext } from '../rpc.ts';
import { safeFinding } from '../diagnostics.ts';

/** 本机首次使用和在已配置的环境中手动打开向导，退出方式及遥测偏好可能不同。 */
export function disclosure(ctx: AppContext, dataDir: string): DisclosureItem[] {
  const telemetry = Object.values(ctx.settings.get().telemetry).some(Boolean);
  return [
    {
      id: 'dataLocation',
      title: { zh: '本机存储', en: 'Stored on this computer' },
      body: {
        zh: `Ruddan 将对话、项目记录和设置保存在 ${dataDir}。发起任务后，选定的智能体可能把消息和相关代码发送给它的服务商。`,
        en: `Ruddan stores conversations, project records and settings in ${dataDir}. The agent you select may send your message and related code to its provider.`,
      },
    },
    {
      id: 'noTelemetry',
      title: { zh: '使用数据默认不上报', en: 'Usage reporting is off by default' },
      body: telemetry ? {
        zh: '这台主机已选择部分使用数据。数据只保存在本机，可在「设置」中查看、导出或逐项关闭。关闭会清除该项统计。',
        en: 'Some usage data is enabled on this host. It stays local. View, export or turn off individual items in Settings. Turning an item off clears its counts.',
      } : {
        zh: '本环境的遥测选项均已关闭。智能体自检只检查程序位置和版本，不读取登录凭据或对话历史。',
        en: 'Reporting is off on this host. Discovery checks program locations and versions without reading credentials or past conversations.',
      },
    },
    {
      id: 'howToExit',
      title: { zh: '完全退出', en: 'Stop Ruddan' },
      body: {
        zh: '关闭页面后服务仍可运行。安装版用 ruddan stop 停止，前台运行时在启动终端按 Ctrl+C。已注册的后台服务可用 ruddan service uninstall 取消注册。ruddan uninstall 卸载程序并保留本机数据。',
        en: 'Closing this page can leave the host running. Use ruddan stop for an installed host or Ctrl+C in the terminal for a foreground host. Use ruddan service uninstall to unregister a background service. ruddan uninstall removes the app and retains local data.',
      },
    },
  ];
}

/** 自检不会自动发消息。保留官方命令行无法直接核实登录的事实。 */
export async function scan(ctx: AppContext): Promise<ScanSummary> {
  const findings = (await ctx.discover()).findings.map(safeFinding);
  const byBinary = new Map(findings.map(f => [f.binary, f]));
  const adapters = new Set(ctx.adapters().map(a => a.id));
  const catalog = KNOWN_AGENTS.filter(agent => byBinary.has(agent.binary));
  const summary = await runFirstRunScan(catalog, agent => {
    const finding = byBinary.get(agent.binary)!;
    if (agent.id === 'opencode' && 'version' in finding && finding.version && !finding.version.startsWith('2.')) {
      return { status: 'unsupportedVersion', version: finding.version };
    }
    switch (finding.status) {
      case 'found': return { status: 'unknown', version: finding.version };
      case 'notOnServicePath': return { status: 'notOnPath', version: finding.version ?? null };
      case 'overrideInvalid': return { status: 'overrideInvalid', version: null };
      case 'notInstalled': return { status: 'notInstalled', version: null };
    }
  });
  summary.selectable = summary.agents.filter(a => adapters.has(a.id) &&
    (a.status === 'unknown' || a.status === 'notOnPath')).map(a => a.id);
  // 即使检测到只支持手动配置的程序，也应提供有原生适配器的安装入口。
  const absent = new Set(summary.agents.filter(a => a.status === 'notInstalled' || a.status === 'unsupportedVersion').map(a => a.id));
  summary.guidance = KNOWN_AGENTS.filter(agent => (absent.has(agent.id) || !catalog.length) &&
    agent.install.status === 'reachable').map(({ id, label, install }) => ({ id, label, install }));
  return summary;
}
