/**
 * 首启告知（FR-INS-05）：首启明确告知三件事——数据存哪里、默认不上报任何使用数据、如何完全退出。
 *
 * 文案由事实拼出来：数据目录、服务管理命令、卸载命令、数据删除方式都由调用方传入，这里不写死任何路径和命令。
 * 事实不全就拼不出告知，直接报错，不发一句缺胳膊少腿的话给用户。
 */
import type { Localized } from './locale.ts';

export interface DisclosureFacts {
  /** 数据目录的真实位置。 */
  dataDir: string;
  /** 数据目录里有什么（数据库、日志、附件），按调用方的实际布局给。 */
  dataLayout: readonly string[];
  /** 停掉后台服务的命令。 */
  stopCommand: string;
  /** 卸载程序的命令。 */
  uninstallCommand: string;
  /** 彻底删除数据的方式，一句话。 */
  dataRemoval: string;
  /** 当前是否注册为后台服务。决定「退出」那一条怎么措辞。 */
  serviceRegistered: boolean;
  /** 遥测当前是否开启。首启时必须是 false，否则「默认不上报」就是假话。 */
  telemetryEnabled: boolean;
}

export type DisclosureId = 'dataLocation' | 'noTelemetry' | 'howToExit';

export interface DisclosureItem {
  id: DisclosureId;
  title: Localized;
  body: Localized;
}

function requireFact(value: string, name: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`首启告知缺少事实：${name}`);
  return trimmed;
}

export function buildDisclosure(facts: DisclosureFacts): DisclosureItem[] {
  const dataDir = requireFact(facts.dataDir, 'dataDir');
  const stopCommand = requireFact(facts.stopCommand, 'stopCommand');
  const uninstallCommand = requireFact(facts.uninstallCommand, 'uninstallCommand');
  const dataRemoval = requireFact(facts.dataRemoval, 'dataRemoval');
  if (facts.telemetryEnabled) {
    throw new Error('首启时遥测必须是关闭的，否则「默认不上报任何使用数据」这句话不成立');
  }
  const layout = { zh: facts.dataLayout.join('、'), en: facts.dataLayout.join(', ') };
  const stopStep: Localized = facts.serviceRegistered
    ? {
        zh: `先运行 ${stopCommand} 停掉后台服务`,
        en: `First run ${stopCommand} to stop the background service`,
      }
    : {
        zh: `先退出 Ruddan，或者在终端里运行 ${stopCommand} 停掉服务`,
        en: `First quit Ruddan, or run ${stopCommand} in a terminal to stop the service`,
      };

  return [
    {
      id: 'dataLocation',
      title: { zh: '你的数据存在这台电脑上', en: 'Your data stays on this computer' },
      body: {
        zh: `所有数据都保存在本机的 ${dataDir}（${layout.zh}）。Ruddan 不会把它们上传到任何地方；代码和提示词只直接发给你选择的智能体提供方。`,
        en: `Everything is stored locally in ${dataDir} (${layout.en}). Ruddan never uploads it; code and prompts go only to the agent provider you choose.`,
      },
    },
    {
      id: 'noTelemetry',
      title: { zh: '默认不上报任何使用数据', en: 'No usage data is sent by default' },
      body: {
        zh: '使用数据不采集代码、提示词、文件路径、项目名或账号信息。各项默认关闭。你可以在本机设置中逐项开启、查看和导出，关闭时会清除对应统计。数据不会上传。',
        en: 'Usage tracking collects no code, prompts, file paths, project names, or account details. All items are off by default and stay on this host. Enable, view or export them in Settings. Turning an item off clears its counts.',
      },
    },
    {
      id: 'howToExit',
      title: { zh: '如何完全退出', en: 'How to stop completely' },
      body: {
        zh: `${stopStep.zh}；再运行 ${uninstallCommand} 卸载程序。对话记录会留在 ${dataDir}，确认不再需要后手动删除（${dataRemoval}）即可彻底清除。`,
        en: `${stopStep.en}; then run ${uninstallCommand} to remove the program. Your conversations remain in ${dataDir}; delete them by hand once you are sure (${dataRemoval}) to erase everything.`,
      },
    },
  ];
}
