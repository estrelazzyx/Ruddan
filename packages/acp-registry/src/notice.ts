import { createHash } from 'node:crypto';
import type { DistributionPlan } from './distribution.ts';
import type { RegistryAgent } from './model.ts';

/**
 * “这是第三方代码”的提示（FR-PRV-15）。
 * 文案一律当纯文本显示；其中的名字、说明来自注册表，不是 Ruddan 写的。
 */
export interface ThirdPartyNotice {
  /** 这次确认绑定到的内容，见 installFingerprint。 */
  fingerprint: string;
  agentId: string;
  version: string;
  /** 中文短句，一句一行。 */
  zh: string[];
  /** 英文短句，与 zh 一一对应。 */
  en: string[];
  facts: {
    name: string;
    publisher: string | null;
    license: string | null;
    website: string | null;
    repository: string | null;
    /** 目录是从哪里取的。 */
    source: string;
    distribution: 'binary' | 'npx' | 'uvx';
    archive: string | null;
    sha256: string | null;
    checksumPublished: boolean;
  };
}

/**
 * 确认凭据绑定到的内容：哪一个智能体、哪个版本、从哪里下载、校验和是多少、带什么参数与环境变量。
 * 任何一项变了，凭据就对不上，要重新预览、重新确认——注册表在两次调用之间换了条目，旧确认不会跟着生效。
 */
export function installFingerprint(agent: RegistryAgent, plan: DistributionPlan, source: string): string {
  const env = Object.entries(plan.env).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const canonical = JSON.stringify([
    'marina-acp-registry-install-v1',
    agent.id,
    agent.version,
    plan.kind,
    plan.kind === 'binary' ? plan.target : null,
    plan.kind === 'binary' ? plan.archive : plan.package,
    plan.kind === 'binary' ? plan.sha256 : null,
    plan.kind === 'binary' ? plan.cmd : null,
    plan.args,
    env,
    source,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

export function thirdPartyNotice(agent: RegistryAgent, plan: DistributionPlan, source: string): ThirdPartyNotice {
  const checksumPublished = plan.kind === 'binary' && plan.sha256 !== null;
  const aboutDistribution =
    plan.kind === 'binary'
      ? checksumPublished
        ? [
            'Ruddan 会下载它的压缩包，核对 SHA-256 与注册表公布的一致之后才解压安装。',
            'Ruddan downloads its archive and unpacks it only after the SHA-256 matches the one published in the registry.',
          ]
        : [
            '注册表没有公布这个压缩包的 SHA-256，Ruddan 不会安装它。',
            'The registry does not publish a SHA-256 for this archive, so Ruddan will not install it.',
          ]
      : [
          `它由你机器上的包管理器下载并运行（${plan.package}）。Ruddan 没有核对它的内容，完整性由包管理器与软件源负责。`,
          `It is downloaded and run by the package manager on your machine (${plan.package}). Ruddan does not verify its contents; integrity is the job of the package manager and its source.`,
        ];
  const rest = [
    '安装后它会在你的电脑上以你当前的系统用户身份运行，能读写你有权读写的文件，也能联网。Ruddan 只核对“拿到的就是注册表公布的那个”，不审查它的代码。',
    'Once installed it runs on your computer as your current system user: it can read and write whatever you can, and it can use the network. Ruddan only checks that you get exactly what the registry published; it does not review the code.',
    '可以随时在设置里停用或删除它。',
    'You can disable or remove it at any time in Settings.',
  ];
  return {
    fingerprint: installFingerprint(agent, plan, source),
    agentId: agent.id,
    version: agent.version,
    zh: [
      `“${agent.name}”来自 ACP 注册表，是第三方代码，不是 Ruddan 提供的，也不是模型厂商的官方程序。`,
      aboutDistribution[0] ?? '',
      rest[0] ?? '',
      rest[2] ?? '',
    ],
    en: [
      `"${agent.name}" comes from the ACP Registry. It is third-party code: not provided by Ruddan and not an official program of any model vendor.`,
      aboutDistribution[1] ?? '',
      rest[1] ?? '',
      rest[3] ?? '',
    ],
    facts: {
      name: agent.name,
      publisher: agent.authors.length > 0 ? agent.authors.join(', ') : null,
      license: agent.license,
      website: agent.website,
      repository: agent.repository,
      source,
      distribution: plan.kind,
      archive: plan.kind === 'binary' ? plan.archive : null,
      sha256: plan.kind === 'binary' ? plan.sha256 : null,
      checksumPublished,
    },
  };
}
