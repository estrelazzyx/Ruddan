import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RegistryError } from './errors.ts';
import { MAX_INDEX_BYTES, parseRegistryIndex, type RejectedEntry } from './model.ts';
import { agentJson, indexJson, stubPolicy, type AgentJson, type TargetJson } from './test-support.ts';

const parse = (agents: unknown[]): ReturnType<typeof parseRegistryIndex> => parseRegistryIndex(indexJson(agents), stubPolicy);

const targetOf = (agent: AgentJson): TargetJson => agent.distribution.binary['darwin-aarch64'] as TargetJson;

/** 改坏一条条目后解析：它自己被拒，别的条目不受影响。 */
function rejection(mutate: (agent: AgentJson) => void): RejectedEntry {
  const agent = agentJson('tool-a');
  mutate(agent);
  const { index, rejected } = parse([agent, agentJson('fine-agent')]);
  assert.deepEqual(index.agents.map((entry) => entry.id), ['fine-agent'], '别的条目不受影响');
  assert.equal(rejected.length, 1);
  const entry = rejected[0];
  if (entry === undefined) throw new Error('没有被拒的条目');
  return entry;
}

describe('目录解析：第三方内容当不可信输入（FR-PRV-09）', () => {
  it('合法的目录解析出来：按 id 排序，可选字段没有就是 null，校验和统一成小写', () => {
    const upper = agentJson('upper');
    upper.distribution.binary['darwin-aarch64'] = { ...targetOf(upper), sha256: 'B'.repeat(64) };
    const { index, rejected } = parse([agentJson('zeta'), upper, agentJson('alpha', { license: undefined, authors: undefined, website: undefined })]);
    assert.equal(index.version, '2026.01.01');
    assert.deepEqual(index.agents.map((agent) => agent.id), ['alpha', 'upper', 'zeta']);
    assert.deepEqual(rejected, []);

    const alpha = index.agents[0];
    const upperAgent = index.agents[1];
    const zeta = index.agents[2];
    if (alpha === undefined || upperAgent === undefined || zeta === undefined) throw new Error('解析结果不全');
    assert.equal(alpha.license, null);
    assert.equal(alpha.licenseUrl, null);
    assert.equal(alpha.icon, null);
    assert.deepEqual(alpha.authors, []);
    assert.equal(alpha.website, null);
    assert.equal(upperAgent.distribution.binary['darwin-aarch64']?.sha256, 'b'.repeat(64));
    assert.deepEqual(upperAgent.distribution.npx, { package: '@example/upper-acp@1.2.3', args: ['acp'], env: {} });
    assert.equal(zeta.distribution.uvx, null);
    assert.deepEqual(zeta.distribution.binary['linux-x86_64']?.args, ['--stdio']);
    assert.deepEqual(zeta.distribution.binary['linux-x86_64']?.env, { ZETA_MODE: 'acp' });
  });

  it('只有包管理器分发的条目可以带一个空的 binary', () => {
    const { index, rejected } = parse([agentJson('pkg-only', { distribution: { binary: {}, npx: { package: 'some-agent@1.0.0' } } })]);
    assert.deepEqual(rejected, []);
    assert.deepEqual(index.agents[0]?.distribution, { binary: {}, npx: { package: 'some-agent@1.0.0', args: [], env: {} }, uvx: null });
  });

  it('整体不合法就拒绝：不是 JSON、不是对象、没有 version、没有 agents、太大、条目太多', () => {
    const cases: [string, string, RegExp, string][] = [
      ['不是 JSON', 'not json', /不是合法的 JSON/, 'invalid_index'],
      ['是数组', '[1,2]', /必须是一个对象/, 'invalid_index'],
      ['没有 version', JSON.stringify({ agents: [] }), /缺少 version/, 'invalid_index'],
      ['没有 agents', JSON.stringify({ version: '1' }), /缺少 agents/, 'invalid_index'],
      ['太大', 'x'.repeat(MAX_INDEX_BYTES + 1), /超过/, 'too_large'],
      ['条目太多', indexJson(new Array<unknown>(5001).fill(agentJson('x'))), /超过/, 'too_large'],
    ];
    for (const [name, source, pattern, reason] of cases) {
      let thrown: unknown = undefined;
      try {
        parseRegistryIndex(source, stubPolicy);
      } catch (error) {
        thrown = error;
      }
      assert.ok(thrown instanceof RegistryError, `${name}：应当抛 RegistryError，实际是 ${thrown === undefined ? '没有抛' : String(thrown)}`);
      const error: RegistryError = thrown;
      assert.match(error.message, pattern);
      assert.equal(error.reason, reason);
    }
  });

  it('一条坏条目只拒它自己，并且写明原因', () => {
    const entry = rejection((agent) => {
      // security-allow(plain-http): 测试在断言明文 HTTP 的地址会被拒绝，不是在使用它
      agent.distribution.binary['darwin-aarch64'] = { archive: 'http://example.invalid/a.tar.gz', cmd: 'bin/a' };
    });
    assert.equal(entry.id, 'tool-a');
    assert.equal(entry.reason, 'invalid_entry');
    assert.match(entry.detail, /HTTPS/);
  });

  it('同一个 id 出现两次，只保留第一个', () => {
    const { index, rejected } = parse([agentJson('dup', { name: '第一个' }), agentJson('dup', { name: '第二个' })]);
    assert.deepEqual(index.agents.map((agent) => agent.name), ['第一个']);
    assert.equal(rejected[0]?.reason, 'duplicate_id');
  });

  it('会变成目录名或路径的字段逐个校验', () => {
    const cases: [string, (agent: AgentJson) => void, RegExp][] = [
      ['id 大写', (agent) => void (agent.id = 'Tool'), /id“Tool”不合法/],
      ['id 以点结尾', (agent) => void (agent.id = 'tool.'), /id“tool.”不合法/],
      ['id 带斜杠', (agent) => void (agent.id = 'a/b'), /不合法/],
      ['version 带斜杠', (agent) => void (agent.version = '1/2/3'), /version“1\/2\/3”不合法/],
      ['version 以点结尾', (agent) => void (agent.version = '1.2.3.'), /不合法/],
      ['name 全是空白', (agent) => void (agent.name = '   '), /name 不能全是空白/],
      ['description 不是字符串', (agent) => void (agent.description = 42 as unknown as string), /description 必须是字符串/],
      ['authors 里有一项不是字符串', (agent) => void (agent.authors = ['甲', 7 as unknown as string]), /authors 的第 2 项 必须是字符串/],
      ['website 不是 HTTPS', (agent) => void (agent.website = 'ftp://example.invalid/'), /HTTPS/],
      ['website 带账号密码', (agent) => void (agent.website = 'https://user:pw@example.invalid/'), /不带账号密码/],
      ['压缩包地址带账号密码', (agent) => void (targetOf(agent).archive = 'https://u:p@example.invalid/a.tgz'), /不带账号密码/],
      ['压缩包地址里有空白', (agent) => void (targetOf(agent).archive = 'https://example.invalid/a b.tgz'), /空白/],
      ['校验和太短', (agent) => void (targetOf(agent).sha256 = 'abc'), /64 位十六进制/],
      ['校验和不是十六进制', (agent) => void (targetOf(agent).sha256 = 'z'.repeat(64)), /64 位十六进制/],
      ['要运行的程序是绝对路径', (agent) => void (targetOf(agent).cmd = '/usr/bin/a'), /必须是相对路径/],
      ['要运行的程序往上走', (agent) => void (targetOf(agent).cmd = 'bin/../../a'), /不能往上走/],
      ['要运行的程序带反斜杠', (agent) => void (targetOf(agent).cmd = 'bin\\a'), /反斜杠/],
      ['要运行的程序带盘符', (agent) => void (targetOf(agent).cmd = 'C:bin/a'), /盘符/],
      ['平台的键不认识', (agent) => void (agent.distribution.binary['darwin-arm64'] = targetOf(agent)), /不是认得的“系统-架构”/],
      ['参数里有换行', (agent) => void (targetOf(agent).args = ['a\nb']), /不能有换行/],
      ['参数太多', (agent) => void (targetOf(agent).args = new Array<string>(65).fill('x')), /最多 64 项/],
      ['环境变量名不合法', (agent) => void (targetOf(agent).env = { 'bad-name': 'x' }), /变量名“bad-name”不合法/],
      ['没有任何分发方式', (agent) => void (agent.distribution = { binary: {} }), /至少要有一种分发方式/],
    ];
    for (const [name, mutate, pattern] of cases) {
      const entry = rejection(mutate);
      assert.match(entry.detail, pattern, name);
    }
  });

  it('Windows 目标的 cmd 可以用反斜杠（真实目录里就这么写），解析时统一成正斜杠；别的平台仍然不许', () => {
    const windows = agentJson('x', {
      distribution: { binary: { 'windows-x86_64': { archive: 'https://downloads.example.com/w.tar.gz', cmd: '.\\dist-package\\x.cmd' } } },
    });
    const { index, rejected } = parse([windows]);
    assert.deepEqual(rejected, []);
    assert.equal(index.agents[0]?.distribution.binary['windows-x86_64']?.cmd, 'dist-package/x.cmd');
    assert.match(rejection((agent) => void (targetOf(agent).cmd = 'bin\\x')).detail, /不能有反斜杠/);
  });

  it('icon 与 license_url：只认不带账号密码的 HTTPS 网址；没有就是 null', () => {
    const { index, rejected } = parse([agentJson('x', { icon: 'https://example.invalid/icon.svg', license_url: 'https://example.invalid/LICENSE.txt' })]);
    assert.deepEqual(rejected, []);
    assert.equal(index.agents[0]?.icon, 'https://example.invalid/icon.svg');
    assert.equal(index.agents[0]?.licenseUrl, 'https://example.invalid/LICENSE.txt');
    // security-allow(plain-http): 测试在断言明文 HTTP 的图标地址会被拒绝，不是在使用它
    assert.match(rejection((agent) => void (agent.icon = 'http://example.invalid/icon.svg')).detail, /HTTPS/);
    assert.match(rejection((agent) => void (agent.license_url = 'https://u:p@example.invalid/l')).detail, /不带账号密码/);
  });

  it('平台的键是 __proto__：当作一个普通的键来校验，不会改掉对象的原型', () => {
    const target = JSON.stringify(targetOf(agentJson('x'))) as string;
    const entry = rejection((agent) => {
      agent.distribution.binary = JSON.parse(`{"darwin-aarch64":${target},"__proto__":${target}}`) as AgentJson['distribution']['binary'];
    });
    assert.match(entry.detail, /不是认得的“系统-架构”/);
    assert.equal(Object.getPrototypeOf({}), Object.prototype);
  });

  it('包名必须钉死精确版本：范围、latest、网址、本地路径都不收', () => {
    const bad = [
      'some-agent',
      'some-agent@latest',
      'some-agent@^1.2.3',
      'some-agent@>=1.0.0',
      'some-agent@1.x',
      'git+https://example.invalid/x.git',
      'file:/tmp/x',
      'some-agent@1.2.3 --flag',
      '../some-agent@1.2.3',
    ];
    for (const pkg of bad) {
      const entry = rejection((agent) => void (agent.distribution.npx = { package: pkg }));
      assert.match(entry.detail, /钉死精确版本/, pkg);
    }
    for (const pkg of ['some-agent@1.0.0', 'some-agent@v1.2.3', '@scope/some-agent@1.2.3-beta.1', '@scope/some-agent@1.2.3+build.5']) {
      const { rejected } = parse([agentJson('pkg', { distribution: { binary: {}, npx: { package: pkg } } })]);
      assert.deepEqual(rejected, [], pkg);
    }
    for (const pkg of ['some-agent@>=1', 'some-agent', 'some-agent==latest', 'some-agent[extra]==1.2.3']) {
      const entry = rejection((agent) => void (agent.distribution.uvx = { package: pkg }));
      assert.match(entry.detail, /钉死精确版本/, pkg);
    }
    for (const pkg of ['some-agent==1.2.3', 'some-agent@1.2.3']) {
      const { rejected } = parse([agentJson('uv', { distribution: { binary: {}, uvx: { package: pkg } } })]);
      assert.deepEqual(rejected, [], pkg);
    }
  });

  it('条目不能借参数或环境变量塞进密钥，也不能预填跳过审批的参数（FR-PRV-16、FR-PRM-02）', () => {
    const cases: [string, (agent: AgentJson) => void, RegExp][] = [
      ['二进制的环境变量像凭据', (agent) => void (targetOf(agent).env = { TOOL_API_KEY: 'x' }), /看起来是凭据/],
      ['二进制的参数带密钥', (agent) => void (targetOf(agent).args = ['--api-key=abc']), /带着密钥/],
      ['二进制的参数会跳过审批', (agent) => void (targetOf(agent).args = ['--yolo']), /会跳过审批/],
      // security-allow(skip-permissions): 测试在断言预填跳过审批的条目会被拒，不是在预填
      ['npx 的参数会跳过审批', (agent) => void (agent.distribution.npx = { package: '@scope/x@1.0.0', args: ['--dangerously-skip-permissions'] }), /会跳过审批/],
      ['uvx 的环境变量像凭据', (agent) => void (agent.distribution.uvx = { package: 'x==1.0.0', env: { DB_PASSWORD: 'x' } }), /看起来是凭据/],
    ];
    for (const [name, mutate, pattern] of cases) {
      const entry = rejection(mutate);
      assert.match(entry.detail, pattern, name);
    }
  });

  it('环境变量名不能是 __proto__ 这一类；解析出来的对象原型是完好的', () => {
    const agent = agentJson('x');
    agent.distribution.npx = JSON.parse('{"package":"x@1.0.0","env":{"__proto__":"polluted","constructor":"x"}}') as NonNullable<AgentJson['distribution']['npx']>;
    const { index, rejected } = parse([agent, agentJson('ok')]);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0]?.reason, 'invalid_entry');
    assert.match(rejected[0]?.detail ?? '', /__proto__/);
    const ok = index.agents[0];
    if (ok === undefined) throw new Error('好的条目不见了');
    const env = ok.distribution.binary['darwin-aarch64']?.env ?? {};
    assert.equal(Object.getPrototypeOf(env), Object.prototype);
    assert.equal(Object.hasOwn(env, '__proto__'), false);
    assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);
  });
});
