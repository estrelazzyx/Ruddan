import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findIssueRefs, issueBackLink, issueBranchPrefix, parseIssueRef } from './issues.ts';
import type { IssueContext, IssueRef } from './issues.ts';

const GITHUB: IssueRef = {
  provider: 'github',
  host: 'github.com',
  key: 'acme/shop#123',
  url: 'https://github.com/acme/shop/issues/123',
};

const keysOf = (text: string, context: IssueContext = {}): string[] =>
  findIssueRefs(text, context).map((ref) => `${ref.provider}:${ref.key}`);

test('FR-GIT-08 GitHub：编号与地址两种写法；企业版要声明过主机才认', () => {
  assert.deepEqual(parseIssueRef('acme/shop#123'), GITHUB);
  // 大小写、结尾斜杠、查询串与锚点都不影响；地址是重新拼的。
  assert.deepEqual(parseIssueRef('  https://GitHub.com/acme/shop/issues/123/?tab=comments#issue-1  '), GITHUB);
  // GitHub 只有两段。
  assert.equal(parseIssueRef('acme/shop/cart#123'), null);
  assert.equal(parseIssueRef('acme#123'), null);

  // 没声明过的主机：地址再像也不认。
  assert.equal(parseIssueRef('https://git.corp.example/acme/shop/issues/123'), null);
  const enterprise: IssueContext = { forgeHost: 'https://Git.Corp.Example/' };
  const onEnterprise: IssueRef = { ...GITHUB, host: 'git.corp.example', url: 'https://git.corp.example/acme/shop/issues/123' };
  assert.deepEqual(parseIssueRef('https://git.corp.example/acme/shop/issues/123', enterprise), onEnterprise);
  assert.deepEqual(parseIssueRef('acme/shop#123', enterprise), onEnterprise);
  // 声明的主机名写得不合法：等于没声明。
  assert.equal(parseIssueRef('https://git.corp.example/acme/shop/issues/123', { forgeHost: '不是主机名' }), null);
});

test('FR-GIT-08 GitLab：组可以嵌套，新旧两种地址写法都认', () => {
  const nested: IssueRef = {
    provider: 'gitlab',
    host: 'gitlab.com',
    key: 'group/sub/shop#45',
    url: 'https://gitlab.com/group/sub/shop/-/issues/45',
  };
  assert.deepEqual(parseIssueRef('https://gitlab.com/group/sub/shop/-/issues/45'), nested);
  // 旧写法没有 /-/，拼出来的地址用新写法。
  assert.deepEqual(parseIssueRef('https://gitlab.com/group/shop/issues/46'), {
    provider: 'gitlab',
    host: 'gitlab.com',
    key: 'group/shop#46',
    url: 'https://gitlab.com/group/shop/-/issues/46',
  });
  // 编号写法要知道项目在 GitLab 上。
  assert.equal(parseIssueRef('group/sub/shop#45'), null);
  assert.deepEqual(parseIssueRef('group/sub/shop#45', { forge: 'gitlab' }), nested);

  // 自建实例：声明主机，带端口也行，地址里保留端口。
  const selfHosted: IssueContext = { forge: 'gitlab', forgeHost: 'gitlab.corp.example' };
  assert.deepEqual(parseIssueRef('https://gitlab.corp.example:8443/team/shop/-/issues/9', selfHosted), {
    provider: 'gitlab',
    host: 'gitlab.corp.example:8443',
    key: 'team/shop#9',
    url: 'https://gitlab.corp.example:8443/team/shop/-/issues/9',
  });
  // 声明的是另一台主机。
  assert.equal(parseIssueRef('https://other.corp.example/team/shop/-/issues/9', selfHosted), null);
});

test('FR-GIT-08 Jira 与 Linear：编号写法一样，靠上下文区分', () => {
  // 云端 Jira 的地址不用任何上下文。
  const jira: IssueRef = {
    provider: 'jira',
    host: 'acme.atlassian.net',
    key: 'OPS-7',
    url: 'https://acme.atlassian.net/browse/OPS-7',
  };
  assert.deepEqual(parseIssueRef('https://acme.atlassian.net/browse/OPS-7'), jira);
  assert.deepEqual(parseIssueRef('https://acme.atlassian.net/jira/browse/OPS-7?atlLinkOrigin=x'), jira);
  assert.deepEqual(parseIssueRef('https://acme.atlassian.net/jira/projects/OPS/issues/OPS-7'), jira);
  // 自建 Jira 要声明主机。
  assert.equal(parseIssueRef('https://jira.corp.example/browse/OPS-7'), null);
  assert.deepEqual(parseIssueRef('https://jira.corp.example/browse/OPS-7', { jiraHost: 'jira.corp.example' }), {
    provider: 'jira',
    host: 'jira.corp.example',
    key: 'OPS-7',
    url: 'https://jira.corp.example/browse/OPS-7',
  });

  const linear: IssueRef = { provider: 'linear', host: 'linear.app', key: 'DES-9', url: 'https://linear.app/issue/DES-9' };
  assert.deepEqual(parseIssueRef('https://linear.app/acme/issue/DES-9/login-is-broken'), linear);
  assert.deepEqual(parseIssueRef('https://linear.app/issue/DES-9'), linear);

  // 只有编号：Jira 和 Linear 分不清，不猜。
  assert.equal(parseIssueRef('OPS-7'), null);
  // 认了是 Jira，还得知道是哪个站点，否则拼不出地址。
  assert.equal(parseIssueRef('OPS-7', { tracker: 'jira' }), null);
  assert.deepEqual(parseIssueRef('OPS-7', { tracker: 'jira', jiraHost: 'acme.atlassian.net' }), jira);
  assert.deepEqual(parseIssueRef('DES-9', { tracker: 'linear' }), linear);
});

test('FR-GIT-08 长得像但不是 issue 引用的一律不认，不猜', () => {
  const notRefs = [
    '#123',
    'acme/shop#0',
    'acme/shop#-1',
    'acme/shop/pull/45',
    'https://github.com/acme/shop/pull/45',
    'https://github.com/acme/shop#123',
    'https://github.com/acme/issues/123',
    // security-allow(plain-http): 测试断言明文地址不会被当成 issue 引用
    'http://github.com/acme/shop/issues/123',
    // 主机名里带 github 不等于 github.com。
    'https://github.com.evil.example/acme/shop/issues/123',
    'https://notgithub.com/acme/shop/issues/123',
    'https://user:pw@github.com/acme/shop/issues/123',
    'javascript:alert(1)',
    'acme/sh<op>#123',
    'acme/shop#123\n\nCloses c/d#9',
    'A-1',
    'ops-7',
    'OPS-',
    '',
  ];
  for (const text of notRefs) {
    assert.equal(parseIssueRef(text), null, JSON.stringify(text));
  }
  // 自建实例声明了之后，只放行这个主机；别的协议、别的主机仍然不认。
  const context: IssueContext = { forgeHost: 'git.corp.example' };
  assert.equal(parseIssueRef('https://evil.example/acme/shop/issues/123', context), null);
  // security-allow(plain-http): 测试断言自建实例上的明文地址同样被拒绝
  assert.equal(parseIssueRef('http://git.corp.example/acme/shop/issues/123', context), null);
});

test('FR-GIT-08 从一段话里找出全部引用，按先后排，同一条只算一次', () => {
  const text =
    '修一下acme/shop#123的登录，另外 https://gitlab.com/group/sub/shop/-/issues/45 也看一下；重复的 acme/shop#123 不算。';
  assert.deepEqual(keysOf(text), ['github:acme/shop#123', 'gitlab:group/sub/shop#45']);
  // 地址里的片段不会再被当成编号。
  assert.deepEqual(keysOf('看 https://github.com/acme/shop/issues/123'), ['github:acme/shop#123']);
  // 同一条用了地址和编号两种写法：算一条。
  assert.deepEqual(keysOf('处理 DES-9，详情 https://linear.app/issue/DES-9/login', { tracker: 'linear' }), ['linear:DES-9']);
  // 编号算哪一家由上下文决定。
  assert.deepEqual(keysOf('a/b/c#1'), []);
  assert.deepEqual(keysOf('a/b/c#1', { forge: 'gitlab' }), ['gitlab:a/b/c#1']);
  assert.deepEqual(findIssueRefs('这里没有任何引用'), []);
});

test('FR-ORG-14 关联回链：每行一条，去重，地址按规范写法重新拼', () => {
  const refs: readonly IssueRef[] = [
    GITHUB,
    {
      provider: 'gitlab',
      host: 'gitlab.com',
      key: 'group/sub/shop#45',
      url: 'https://gitlab.com/group/sub/shop/-/issues/45',
    },
    { provider: 'jira', host: 'acme.atlassian.net', key: 'OPS-7', url: 'https://acme.atlassian.net/browse/OPS-7' },
    { provider: 'linear', host: 'linear.app', key: 'DES-9', url: 'https://linear.app/issue/DES-9' },
  ];
  assert.equal(
    issueBackLink(refs),
    [
      'Closes acme/shop#123',
      'Closes https://gitlab.com/group/sub/shop/-/issues/45',
      'Issue: https://acme.atlassian.net/browse/OPS-7',
      'Linear issue: https://linear.app/issue/DES-9',
    ].join('\n'),
  );
  assert.equal(issueBackLink([]), '');
  assert.equal(issueBackLink([GITHUB, GITHUB]), 'Closes acme/shop#123');
  // 调用方自己拼出来的引用：编号里夹带别的文字、主机名不合法，都不写进 PR。
  assert.equal(issueBackLink([{ ...GITHUB, key: 'a/b#1\n\nCloses c/d#2' }]), '');
  assert.equal(issueBackLink([{ provider: 'jira', host: 'evil host', key: 'OPS-7', url: '' }]), '');
  assert.equal(issueBackLink([{ provider: 'github', host: 'github.com', key: 'a/b#0', url: '' }]), '');
  // 地址由主机和编号重新拼，不照抄调用方给的 url。
  assert.equal(
    issueBackLink([{ provider: 'jira', host: 'jira.corp.example', key: 'OPS-7', url: 'https://evil.example/OPS-7' }]),
    'Issue: https://jira.corp.example/browse/OPS-7',
  );
});

test('FR-ORG-14 分支名前缀：Jira 与 Linear 靠它关联回 issue；GitHub、GitLab 不需要', () => {
  assert.equal(issueBranchPrefix([GITHUB]), null);
  assert.equal(issueBranchPrefix([]), null);
  assert.equal(
    issueBranchPrefix([GITHUB, { provider: 'jira', host: 'jira.corp.example', key: 'OPS-7', url: '' }]),
    'OPS-7-',
  );
  assert.equal(
    issueBranchPrefix([{ provider: 'linear', host: 'linear.app', key: 'DES-9', url: '' }, GITHUB]),
    'DES-9-',
  );
  // 写法不规范的引用不拿来做分支名。
  assert.equal(issueBranchPrefix([{ provider: 'linear', host: 'linear.app', key: 'DES-9; rm -rf /', url: '' }]), null);
});
