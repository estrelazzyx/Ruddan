/**
 * issue 引用（FR-GIT-08、FR-ORG-14）。
 *
 * 认四种提供方：GitHub、GitLab、Jira、Linear。两种写法：
 * - 地址：`https://github.com/owner/repo/issues/123`、`https://gitlab.com/group/proj/-/issues/123`、
 *   `https://<站点>.atlassian.net/browse/PROJ-123`、`https://linear.app/issue/TEAM-123`。
 * - 编号：`owner/repo#123`、`PROJ-123`。
 *
 * 有两种写法单看字面分不出提供方：`owner/repo#123` 在 GitHub 和 GitLab 都成立；
 * `PROJ-123` 在 Jira 和 Linear 都成立。这两种靠调用方给的上下文区分，没有上下文就不认，
 * 不猜。地址只认 github.com、gitlab.com、linear.app、*.atlassian.net 和调用方声明过的主机，
 * 别的主机上一律不认，免得把长得像的地址当成 issue 链接发出去。
 *
 * ⚠ 各家的地址写法与关联回链的方式依据记忆中的官方文档，没有对真实平台验证过。
 */
export type IssueProvider = 'github' | 'gitlab' | 'jira' | 'linear';
export type Forge = 'github' | 'gitlab';
export type Tracker = 'jira' | 'linear';

export interface IssueRef {
  provider: IssueProvider;
  /** 提供方所在的主机，小写；带端口时保留端口。 */
  host: string;
  /** 提供方内的写法：GitHub、GitLab 是 `owner/repo#123`，Jira、Linear 是 `PROJ-123`。 */
  key: string;
  /** 打开这条 issue 的地址。由解析出来的部分拼成，不照抄输入。 */
  url: string;
}

export interface IssueContext {
  /** 项目所在的代码托管平台。`owner/repo#123` 这种写法靠它区分，默认 github。 */
  forge?: Forge;
  /** 自建的 GitHub Enterprise 或 GitLab 的主机名。只认 github.com、gitlab.com 和这里声明的主机。 */
  forgeHost?: string;
  /** 配置了的工单系统。`PROJ-123` 这种写法靠它区分；不配置就认不出来。 */
  tracker?: Tracker;
  /** Jira 的主机名，云端写 `<站点>.atlassian.net`。按编号引用 Jira 时必须给，否则拼不出地址。 */
  jiraHost?: string;
}

const FORGE_HOST: Record<Forge, string> = { github: 'github.com', gitlab: 'gitlab.com' };
/** 各家的云端地址；子域也算。 */
const CLOUD_BASE: Record<IssueProvider, string> = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  jira: 'atlassian.net',
  linear: 'linear.app',
};

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;
const SEGMENT = '[A-Za-z0-9][A-Za-z0-9_.-]*';
const NUMBER = '[1-9]\\d{0,8}';
const TRACKER_KEY_TEXT = '[A-Z][A-Z0-9]{1,11}-\\d{1,9}';

const FORGE_KEY = new RegExp(`^(${SEGMENT}(?:/${SEGMENT})+)#(${NUMBER})$`);
const TRACKER_KEY = new RegExp(`^(${TRACKER_KEY_TEXT})$`);
const GITHUB_URL = /^\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/issues\/([1-9]\d{0,8})$/;
const GITLAB_URL = new RegExp(`^/(${SEGMENT}(?:/${SEGMENT})+)/(?:-\\/)?issues/(${NUMBER})$`);
const JIRA_URL = new RegExp(`^/(?:jira/)?(?:browse|projects/[A-Z0-9]+/issues)/(${TRACKER_KEY_TEXT})$`);
const LINEAR_URL = new RegExp(`^/(?:${SEGMENT}/)?issue/(${TRACKER_KEY_TEXT})(?:/${SEGMENT})?$`);

const identity = (ref: IssueRef): string => `${ref.provider}|${ref.host}|${ref.key}`;

function makeRef(provider: IssueProvider, host: string, key: string, url: string): IssueRef {
  return { provider, host, key, url };
}

function baseName(host: string): string {
  return host.replace(/:\d{1,5}$/, '');
}

function onCloud(host: string, provider: IssueProvider): boolean {
  const base = CLOUD_BASE[provider];
  const name = baseName(host);
  return name === base || name.endsWith(`.${base}`);
}

/** 调用方声明的主机名：允许带 `https://` 前缀和结尾的斜杠，统一成小写的主机名。写得不合法返回 null。 */
function declaredHost(value: string | undefined): string | null {
  if (value === undefined) return null;
  const cleaned = value
    .trim()
    .replace(/^https:\/\//i, '')
    .replace(/\/.*$/s, '')
    .toLowerCase();
  return HOST.test(cleaned) ? cleaned : null;
}

/** 主机是不是调用方声明的那一个；声明里不带端口时，带端口的也算。 */
function isDeclared(host: string, declared: string | null): boolean {
  return declared !== null && (declared === host || declared === baseName(host));
}

/** 这个主机算哪个代码托管平台；不是 github.com、gitlab.com，也没声明过的，返回 null。 */
function forgeFor(host: string, context: IssueContext): Forge | null {
  if (onCloud(host, 'github')) return 'github';
  if (onCloud(host, 'gitlab')) return 'gitlab';
  return isDeclared(host, declaredHost(context.forgeHost)) ? (context.forge ?? 'github') : null;
}

interface ParsedUrl {
  host: string;
  path: string;
}

/** 只认 https 的地址，不带用户名密码；返回小写的主机名和去掉结尾斜杠的路径。 */
function parseUrl(text: string): ParsedUrl | null {
  if (!/^https:\/\//i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  const host = url.hostname.toLowerCase() + (url.port === '' ? '' : `:${url.port}`);
  if (!HOST.test(host)) return null;
  return { host, path: url.pathname.replace(/\/$/, '') };
}

function fromUrl(parsed: ParsedUrl, context: IssueContext): IssueRef | null {
  const { host, path } = parsed;
  const linear = LINEAR_URL.exec(path);
  if (linear !== null && onCloud(host, 'linear')) {
    const key = linear[1] ?? '';
    return makeRef('linear', host, key, `https://${host}/issue/${key}`);
  }
  const jira = JIRA_URL.exec(path);
  if (jira !== null && (onCloud(host, 'jira') || isDeclared(host, declaredHost(context.jiraHost)))) {
    const key = jira[1] ?? '';
    return makeRef('jira', host, key, `https://${host}/browse/${key}`);
  }
  const forge = forgeFor(host, context);
  if (forge === null) return null;
  if (forge === 'gitlab') {
    const gitlab = GITLAB_URL.exec(path);
    if (gitlab === null) return null;
    const project = gitlab[1] ?? '';
    const number = gitlab[2] ?? '';
    return makeRef('gitlab', host, `${project}#${number}`, `https://${host}/${project}/-/issues/${number}`);
  }
  const github = GITHUB_URL.exec(path);
  if (github === null) return null;
  const owner = github[1] ?? '';
  const repo = github[2] ?? '';
  const number = github[3] ?? '';
  return makeRef('github', host, `${owner}/${repo}#${number}`, `https://${host}/${owner}/${repo}/issues/${number}`);
}

function fromKey(text: string, context: IssueContext): IssueRef | null {
  const forgeMatch = FORGE_KEY.exec(text);
  if (forgeMatch !== null) {
    const forge = context.forge ?? 'github';
    const project = forgeMatch[1] ?? '';
    const number = forgeMatch[2] ?? '';
    // GitHub 只有两段：owner/repo。GitLab 的组可以嵌套，所以是两段以上。
    if (forge === 'github' && project.split('/').length !== 2) return null;
    const declared = declaredHost(context.forgeHost);
    const host = declared ?? FORGE_HOST[forge];
    const url =
      forge === 'gitlab' ? `https://${host}/${project}/-/issues/${number}` : `https://${host}/${project}/issues/${number}`;
    return makeRef(forge, host, `${project}#${number}`, url);
  }
  const trackerMatch = TRACKER_KEY.exec(text);
  if (trackerMatch !== null) {
    const key = trackerMatch[1] ?? '';
    if (context.tracker === 'linear') return makeRef('linear', 'linear.app', key, `https://linear.app/issue/${key}`);
    const jiraHost = declaredHost(context.jiraHost);
    if (context.tracker === 'jira' && jiraHost !== null) {
      return makeRef('jira', jiraHost, key, `https://${jiraHost}/browse/${key}`);
    }
  }
  return null;
}

/**
 * 把一段文字解析成一条 issue 引用；不是引用时返回 null。
 * 整段文字必须就是一条引用（地址或编号），前后空白不算。
 */
export function parseIssueRef(text: string, context: IssueContext = {}): IssueRef | null {
  const trimmed = text.trim();
  const url = parseUrl(trimmed);
  return url === null ? fromKey(trimmed, context) : fromUrl(url, context);
}

const URL_SCAN = /https:\/\/[^\s<>"'`()[\]{}），。；：！？]+/g;
const FORGE_SCAN = /(?<![A-Za-z0-9_./\\-])([A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)+#\d{1,9})(?![A-Za-z0-9_/-])/g;
const TRACKER_SCAN = new RegExp(`(?<![A-Za-z0-9_-])(${TRACKER_KEY_TEXT})(?![A-Za-z0-9_-])`, 'g');

/** 从一段话里找出全部 issue 引用，按出现的先后；同一条只算一次。 */
export function findIssueRefs(text: string, context: IssueContext = {}): IssueRef[] {
  const candidates: { at: number; text: string }[] = [];
  const urlSpans: [number, number][] = [];
  // 地址里的片段不能再被当成编号。
  const insideUrl = (at: number): boolean => urlSpans.some(([start, end]) => at >= start && at < end);
  for (const match of text.matchAll(URL_SCAN)) {
    const start = match.index ?? 0;
    urlSpans.push([start, start + match[0].length]);
    candidates.push({ at: start, text: match[0] });
  }
  for (const match of text.matchAll(FORGE_SCAN)) {
    if (!insideUrl(match.index ?? 0)) candidates.push({ at: match.index ?? 0, text: match[1] ?? '' });
  }
  for (const match of text.matchAll(TRACKER_SCAN)) {
    if (!insideUrl(match.index ?? 0)) candidates.push({ at: match.index ?? 0, text: match[1] ?? '' });
  }
  candidates.sort((a, b) => a.at - b.at);

  const refs: IssueRef[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const ref = parseIssueRef(candidate.text, context);
    if (ref === null || seen.has(identity(ref))) continue;
    seen.add(identity(ref));
    refs.push(ref);
  }
  return refs;
}

/** 引用里的主机与编号的写法是否规范。回链之前再核一遍，不把调用方拼出来的任意文字写进 PR。 */
function wellFormed(ref: IssueRef): boolean {
  if (!HOST.test(ref.host)) return false;
  if (ref.provider === 'github' || ref.provider === 'gitlab') return FORGE_KEY.test(ref.key);
  return TRACKER_KEY.test(ref.key);
}

function linkable(refs: readonly IssueRef[]): IssueRef[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    if (!wellFormed(ref) || seen.has(identity(ref))) return false;
    seen.add(identity(ref));
    return true;
  });
}

/**
 * 关联回链里用的地址：由主机和编号重新拼出来，不用调用方给的 url。
 * GitHub 不需要地址（用编号就能关）；Linear 一律指到 linear.app。
 */
function linkUrl(ref: IssueRef): string {
  if (ref.provider === 'github') return '';
  if (ref.provider === 'linear') return `https://linear.app/issue/${ref.key}`;
  if (ref.provider === 'jira') return `https://${ref.host}/browse/${ref.key}`;
  const project = ref.key.slice(0, ref.key.indexOf('#'));
  const number = ref.key.slice(ref.key.indexOf('#') + 1);
  return `https://${ref.host}/${project}/-/issues/${number}`;
}

/**
 * 写进 PR 描述的关联回链（FR-ORG-14），每行一条；没有可用的引用时是空字符串。
 * GitHub、GitLab 用关闭关键字，PR 合并后 issue 自动关掉；Jira、Linear 只放地址。
 * 写法不规范的引用（编号里夹带了别的文字、主机名不合法）不会被写进去。
 */
export function issueBackLink(refs: readonly IssueRef[]): string {
  const lines = linkable(refs).map((ref) =>
    ref.provider === 'github'
      ? `Closes ${ref.key}`
      : ref.provider === 'gitlab'
        ? `Closes ${linkUrl(ref)}`
        : ref.provider === 'jira'
          ? `Issue: ${linkUrl(ref)}`
          : `Linear issue: ${linkUrl(ref)}`,
  );
  return [...new Set(lines)].join('\n');
}

/**
 * 分支名前缀。Jira 与 Linear 靠分支名里的编号把 PR 关联回 issue，所以建分支时以它开头；
 * GitHub、GitLab 靠描述里的回链，不需要前缀，返回 null。
 */
export function issueBranchPrefix(refs: readonly IssueRef[]): string | null {
  const ref = linkable(refs).find((candidate) => candidate.provider === 'jira' || candidate.provider === 'linear');
  return ref === undefined ? null : `${ref.key}-`;
}
