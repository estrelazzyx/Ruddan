#!/usr/bin/env node
/**
 * Ruddan 的红线扫描：对着源码找“可能破红线”的地方，只报告，不改代码。
 *
 *   node marina/evals/security/scan.mjs                 # 扫描整个 marina/
 *   node marina/evals/security/scan.mjs --json          # 机器可读
 *   node marina/evals/security/scan.mjs --root <目录>   # 只扫某个目录
 *
 * 扫的是“线索”而不是结论：命中只说明这里需要有人看一眼。
 * 确认没有问题的，在命中那一行或它上面两行内写注释：
 *   // security-allow(<规则编号>): <为什么没问题>
 * 扫描器会把它记为“已认可”，不再报出来。理由必须写，这是给以后读代码的人看的。
 *
 * 退出码：有未认可的“严重”命中时为 1，其余为 0。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEVERITIES = ['严重', '需人工确认', '建议'];

/**
 * 规则。`re` 逐行匹配；`files` 限定适用的文件（正则，匹配相对路径）；`except` 是不适用它的路径。
 * 每条都写清依据，报告里会带出来。
 */
export const RULES = [
  {
    id: 'credentials',
    severity: '严重',
    title: '读取或提到官方 CLI 的凭据',
    re: /(\.credentials\.json|\bauth\.json\b|\.claude[/'"`][^\n]*credential|refresh_?token|sk-ant-[A-Za-z0-9_-]{8,}|claude\.ai\/oauth|loginWithClaude|signInWithChatGPT)/i,
    why: '红线：登录只发生在未修改的官方程序里；不读取、不存储、不转发任何凭据或令牌。',
  },
  {
    id: 'skip-permissions',
    severity: '严重',
    title: '预填或默认传跳过审批的参数',
    re: /(--dangerously-skip-permissions|--dangerously-bypass-approvals-and-security|bypassPermissions|bypass_permissions|skipPermissions|dangerouslySkipPermissions|--full-auto)/,
    why: '红线：新线程默认“监督”模式，绝不预填跳过审批的参数。',
  },
  {
    id: 'pooling',
    severity: '严重',
    title: '多账号池化或轮换的迹象',
    re: /(accountPool|poolAccounts|rotateAccounts?|roundRobinAccount|account_rotation|账号池)/i,
    why: '红线：不做多账号池化来规避限额。多身份只用于区分归属，由所有者本人在官方程序里登录。',
  },
  {
    id: 'hardcoded-secret',
    severity: '严重',
    title: '疑似写死的密钥',
    re: /\b(api[_-]?key|secret|password|access[_-]?token)\s*[:=]\s*['"][A-Za-z0-9+/_-]{16,}['"]/i,
    why: '密钥不该出现在源码里。',
  },
  {
    id: 'default-mode',
    severity: '严重',
    title: '默认权限模式不是监督',
    re: /((default)[A-Za-z_]*[Mm][Oo][Dd][Ee][^\n]{0,80}['"](fullAccess|auto)['"]|[Mm]ode[^\n]{0,40}(\?\?|\|\|)\s*['"](fullAccess|auto)['"])/i,
    why: '红线与 FR-PRM：新线程默认“监督”。',
  },
  {
    id: 'public-bind',
    severity: '严重',
    title: '监听所有网络接口',
    re: /(0\.0\.0\.0|\[::\]|::\/0)/,
    why: 'FR-ENV-05：服务端默认只监听回环地址；开放网络访问必须由用户显式操作。',
    except: /\.(md|json|lock)$/,
  },
  {
    id: 'dynamic-code',
    severity: '严重',
    title: '动态执行代码',
    re: /(\beval\s*\(|new\s+Function\s*\()/,
    why: '智能体的输出不可信，不能以任何形式变成代码执行。',
    files: /\.(ts|tsx|js|mjs|cjs|swift)$/,
  },
  {
    id: 'insecure-tls',
    severity: '严重',
    title: '关闭了传输层证书校验',
    re: /(rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED)/,
    why: '远程接管走网络，证书校验不能关。',
  },
  {
    id: 'vendor-switch',
    severity: '需人工确认',
    title: '按厂商名做分支',
    re: /\b(provider|vendor|agent)\s*===?\s*['"](claude|codex|opencode|gemini|copilot|cursor|kiro)['"]/i,
    why: '设计原则 DP-3：编排与界面只读能力声明，不读厂商名。第一方适配器里的专用驱动除外。',
    except: /packages\/provider-[^/]+\//,
  },
  {
    id: 'fake-permission',
    severity: '需人工确认',
    title: '疑似伪造权限应答',
    re: /(auto-?approve|autoApprove|auto_?respond|autoRespond)/i,
    why: '设计原则 DP-3：提供方不支持的权限模式不展示、不伪造，不能用自动应答或计时器假装。',
  },
  {
    id: 'mode-candidate',
    severity: '需人工确认',
    title: '出现 fullAccess / auto 的模式取值，确认它不是默认值',
    re: /[Mm]ode\s*[:=]\s*['"](fullAccess|auto)['"]/,
    why: '与“默认监督”核对：这里的取值是不是某个默认值？',
  },
  {
    id: 'telemetry-endpoint',
    severity: '需人工确认',
    title: '硬编码的遥测或分析地址',
    re: /https?:\/\/[^\s'"`<>]*(analytics|telemetry|tracking|sentry|posthog|mixpanel|segment|doubleclick|google-analytics|bugsnag|datadog|umami|plausible)[^\s'"`<>]*/i,
    why: '第 9 章：遥测默认关闭，用户显式开启后才采集。出现上报地址必须确认它是可关闭的。',
  },
  {
    id: 'telemetry-on',
    severity: '需人工确认',
    title: '遥测或崩溃报告默认开启',
    re: /\b(telemetry|analytics|crashReports?)\w*\s*[:=]\s*true\b/,
    why: '第 9 章：遥测默认关闭。',
  },
  {
    id: 'secret-logging',
    severity: '需人工确认',
    title: '日志里可能带出密钥',
    re: /console\.(log|info|debug|warn|error)\([^\n]*\b(token|secret|password|passwd|apiKey|api_key|authorization|credential|cookie)\b/i,
    why: '令牌与密钥不得写进日志（FR-RMT-04：配对码和链接视为密码，不出现在日志里）。',
  },
  {
    id: 'shell-string',
    severity: '需人工确认',
    title: '用字符串拼命令，或者开了 shell',
    re: /(\bexecSync\s*\(|\bshell\s*:\s*true\b)/,
    why: '命令一律用参数数组传，不经过 shell；不可信输入不能进入命令行。',
    files: /\.(ts|tsx|js|mjs|cjs)$/,
  },
  {
    id: 'shell-exec',
    severity: '需人工确认',
    title: '从 child_process 导入了 exec（它把命令交给 shell）',
    re: /\bexec\s*\(/,
    why: 'exec 把整条命令交给 shell 解释。除非有充分理由，请用 spawn 并传参数数组。',
    files: /\.(ts|tsx|js|mjs|cjs)$/,
    gate: (text) => /import\s*\{[^}]*\bexec\b[^}]*\}\s*from\s*['"](?:node:)?child_process['"]/.test(text),
  },
  {
    id: 'weak-random',
    severity: '需人工确认',
    title: '用 Math.random() 生成随机值',
    re: /Math\.random\s*\(/,
    why: '配对码、票据、密钥必须用密码学随机源（node:crypto）。确认这里不是安全用途。',
  },
  {
    id: 'plain-http',
    severity: '需人工确认',
    title: '非回环地址的明文 HTTP',
    re: /\bhttp:\/\/(?!127\.0\.0\.1|localhost|\[::1\])[0-9A-Za-z.-]+/,
    why: '远程连接依赖传输层加密（FR-RMT-15）。确认这不是在明文传数据。',
    except: /\.(md|lock)$/,
    // 属性列表文件头部的文档类型声明指向苹果的规范地址，不是在传数据。
    skipLine: /apple\.com\/DTDs\//,
  },
  {
    id: 'weak-hash',
    severity: '建议',
    title: '弱哈希',
    re: /createHash\s*\(\s*['"](md5|sha1)['"]/,
    why: '校验用途请用 SHA-256。',
  },
];

const SCANNED = /\.(ts|tsx|js|mjs|cjs|sh|swift|plist)$/;
/** 这些目录不是源码。 */
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.data', 'coverage']);
/** 测试与夹具里会合法地出现被禁止的字符串（比如断言它没有被用到），所以降一级。 */
const TEST_LIKE = /\.test\.[a-z]+$|(^|\/)(test|tests|fixtures|__tests__)\//;

export const ALLOW_MARK = /security-allow\(([a-z-]+)\)\s*:\s*(\S.*)$/;

/** 扫描一段文本。`file` 是相对 marina/ 的路径，用来判断规则适不适用。返回命中列表。 */
export function scanText(text, file) {
  const source = String(text);
  const lines = source.split('\n');
  const findings = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const rule of RULES) {
      if (rule.files && !rule.files.test(file)) continue;
      if (rule.except && rule.except.test(file)) continue;
      // 有些规则要先看整个文件（比如有没有导入某个函数）才决定适用。
      if (rule.gate && !rule.gate(source)) continue;
      if (rule.skipLine && rule.skipLine.test(line)) continue;
      const match = rule.re.exec(line);
      if (!match) continue;
      const acknowledged = acknowledgeFor(lines, index, rule.id);
      let severity = rule.severity;
      if (severity === '严重' && TEST_LIKE.test(file)) severity = '需人工确认';
      findings.push({
        rule: rule.id,
        severity,
        title: rule.title,
        why: rule.why,
        file,
        line: index + 1,
        text: line.trim().slice(0, 200),
        match: match[0],
        acknowledged,
        reason: acknowledged ? ALLOW_MARK.exec(acknowledged)?.[2] ?? '' : '',
      });
    }
  }
  return findings;
}

/** 命中那一行或它上面两行里有没有写明理由的认可注释。 */
function acknowledgeFor(lines, index, ruleId) {
  for (let offset = 0; offset <= 2; offset += 1) {
    const candidate = lines[index - offset];
    if (candidate === undefined) continue;
    const mark = ALLOW_MARK.exec(candidate);
    if (mark && mark[1] === ruleId && mark[2]) return candidate;
  }
  return '';
}

export function scanFile(absolute, file) {
  let text;
  try {
    text = readFileSync(absolute, 'utf8');
  } catch {
    return [];
  }
  return scanText(text, file);
}

/** 列出要扫的源码文件（相对路径，用正斜杠）。 */
export function listSourceFiles(root, current = root, found = []) {
  let entries;
  try {
    entries = readdirSync(current, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      // 不扫扫描器自己和它的测试。
      if (full === join(root, 'evals', 'security')) continue;
      listSourceFiles(root, full, found);
    } else if (SCANNED.test(entry.name)) {
      found.push(relative(root, full).split('\\').join('/'));
    }
  }
  return found.sort();
}

/** 依赖里带安装脚本的包。npm 默认不执行它们，但要知道有哪些。 */
export function installScripts(lockfile) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(lockfile, 'utf8'));
  } catch {
    return [];
  }
  const names = [];
  for (const [path, info] of Object.entries(parsed.packages ?? {})) {
    if (path && info?.hasInstallScript) names.push(path.replace(/^.*node_modules\//, ''));
  }
  return names.sort();
}

export function scanTree(root) {
  const findings = [];
  for (const file of listSourceFiles(root)) findings.push(...scanFile(join(root, file), file));
  const scripts = installScripts(join(root, 'package-lock.json'));
  return { root, findings, installScripts: scripts, files: listSourceFiles(root).length };
}

export function summarize(result) {
  const open = result.findings.filter((finding) => !finding.acknowledged);
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, open.filter((f) => f.severity === severity).length]));
  return { counts, acknowledged: result.findings.length - open.length, exitCode: counts['严重'] > 0 ? 1 : 0 };
}

export function formatReport(result) {
  const { counts, acknowledged, exitCode } = summarize(result);
  const out = [`Ruddan 红线扫描  ${result.root}`, `扫描 ${result.files} 个源码文件，命中 ${result.findings.length} 处，其中已认可 ${acknowledged} 处`];
  for (const severity of SEVERITIES) {
    const group = result.findings.filter((finding) => !finding.acknowledged && finding.severity === severity);
    out.push('', `${severity}（${counts[severity]}）`);
    if (group.length === 0) out.push('  （无）');
    for (const finding of group) {
      out.push(`  ${finding.file}:${finding.line}  [${finding.rule}] ${finding.title}`);
      out.push(`    > ${finding.text}`);
      out.push(`    依据：${finding.why}`);
    }
  }
  if (result.installScripts.length > 0) {
    out.push('', `带安装脚本的依赖（需逐个确认用途）：${result.installScripts.join('、')}`);
  }
  out.push('', exitCode === 0 ? '结论：没有未认可的“严重”命中。' : '结论：有未认可的“严重”命中，退出码 1。');
  return out.join('\n');
}

function main(argv) {
  const root = argv.includes('--root') ? resolve(argv[argv.indexOf('--root') + 1] ?? '.') : fileURLToPath(new URL('../../', import.meta.url));
  const result = scanTree(root);
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ ...result, ...summarize(result) }, null, 2));
  } else {
    console.log(formatReport(result));
  }
  process.exitCode = summarize(result).exitCode;
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
