import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { argumentOf, classifyNavigation, launcherPath, marinaHome, planStartup, readServerPort, StartupError, urlFromOutput } from '../src/startup.ts';

const saved: Record<string, string | undefined> = {};
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete saved[name];
  }
});

const existsOnly = (...paths: string[]): ((path: string) => boolean) => {
  const set = new Set(paths);
  return (path) => set.has(path);
};

describe('启动参数：这次是仅远程，还是本机', () => {
  it('FR-RMT-02 FR-RMT-14 远程入口保留子路径与端口，地址有误时不读取本机启动器', () => {
    const exists = (): boolean => assert.fail('仅远程模式不检查本机安装目录');
    for (const [input, url, origin] of [
      ['https://EXAMPLE.org:443/path/', 'https://example.org/path', 'https://example.org'],
      ['http://127.0.0.1:5002/', 'http://127.0.0.1:5002', 'http://127.0.0.1:5002'],
      ['http://[::1]:47823/a/', 'http://[::1]:47823/a', 'http://[::1]:47823'],
    ] as const) {
      assert.deepEqual(planStartup({ argv: ['--url=' + input], exists }), { action: 'remote', url, origin });
    }
    for (const input of ['https:/', 'https://', 'https://example.org/?', 'https://example.org/#', 'https:///app', 'http:host']) {
      assert.throws(() => planStartup({ argv: ['--url', input], exists }), StartupError);
    }
  });
  it('--url：仅远程。只收 http(s) 的干净地址，去掉末尾的斜杠，记下来源', () => {
    const plan = planStartup({ argv: ['--url', 'https://marina.example.com/app/'], exists: existsOnly() });
    assert.deepEqual(plan, { action: 'remote', url: 'https://marina.example.com/app', origin: 'https://marina.example.com' });
    assert.equal(planStartup({ argv: ['--url=http://127.0.0.1:47100'], exists: existsOnly() }).action, 'remote');
    for (const bad of ['ftp://example.com', 'not a url', 'https://user:pw@example.com', 'https://example.com/?token=x', 'https://example.com/#pair=ABC']) {
      assert.throws(
        () => planStartup({ argv: ['--url', bad], exists: existsOnly() }),
        (error: unknown) => error instanceof StartupError && error.usage === true,
        bad,
      );
    }
    assert.throws(() => planStartup({ argv: ['--url'], exists: existsOnly() }), (error: unknown) => error instanceof StartupError);
  });

  it('默认是本机：有启动器就经它启动；没有就如实说没装，不替用户装', () => {
    const env = { MARINA_HOME: '/home/me/.marina' };
    const launcher = launcherPath('/home/me/.marina');
    assert.ok(launcher !== null);
    assert.deepEqual(planStartup({ argv: [], env, exists: existsOnly(launcher ?? '') }), {
      action: 'local',
      home: '/home/me/.marina',
      launcher,
      env: { MARINA_HOME: '/home/me/.marina' },
    });
    assert.deepEqual(planStartup({ argv: [], env, exists: existsOnly() }), { action: 'not-installed', home: '/home/me/.marina', reason: 'no-launcher' });
    assert.equal(marinaHome({}), marinaHome({}), '没有 MARINA_HOME 时是 ~/.marina');
    assert.match(marinaHome({}), /\.marina$/);
  });

  it('FR-RMT-02 Windows 启动器保留盘符、中文与空格，缺少本机入口时再找随包程序', () => {
    const home = 'D:\\测试 目录\\.marina';
    const launcher = home + '\\bin\\marina.exe';
    const env = { MARINA_HOME: home };
    assert.equal(launcherPath(home, 'win32'), launcher);
    assert.deepEqual(planStartup({ argv: [], env, platform: 'win32', exists: existsOnly(launcher) }),
      { action: 'local', home, launcher, env });
    assert.deepEqual(planStartup({ argv: [], env, platform: 'win32', exists: existsOnly() }),
      { action: 'not-installed', home, reason: 'no-launcher' });
  });

  it('取参数的值：两种写法都认', () => {
    assert.equal(argumentOf(['--url', 'x'], 'url'), 'x');
    assert.equal(argumentOf(['--url=x'], 'url'), 'x');
    assert.equal(argumentOf(['a', 'b'], 'url'), undefined);
    assert.equal(argumentOf(['--url'], 'url'), undefined, '有参数名没有值');
  });
});

describe('桌面启动偏好与单次覆盖', () => {
  const exists = (): boolean => assert.fail('选择与仅远程模式不检查本机安装');
  const readPreference = (): never => assert.fail('指定参数不应读取偏好');
  it('FR-RMT-14 保存的远程地址保留端口与路径，每次询问和异常设置都暂停启动', () => {
    const saved = { mode: 'remote', url: 'https://HOST.example:449/work/' };
    assert.deepEqual(planStartup({ argv: [], exists, readPreference: () => saved }),
      { action: 'remote', url: 'https://host.example:449/work', origin: 'https://host.example:449' });
    for (const bad of [null, {}, { mode: 'ask' }, { mode: 'local', url: saved.url }, { mode: 'remote', url: 'x' }]) {
      assert.deepEqual(planStartup({ argv: [], exists, readPreference: () => bad }), { action: 'choose' });
    }
    assert.equal(planStartup({ argv: [], exists, readPreference: () => { throw new Error(); } }).action, 'choose');
    for (const entry of [{ mode: 'local' }, undefined]) {
      assert.equal(planStartup({ argv: [], exists: existsOnly(), readPreference: () => entry }).action, 'not-installed');
    }
  });

  it('显式参数仅选一种，地址不得含登录信息、无效端口或换行', () => {
    assert.equal(planStartup({ argv: ['--local'], readPreference, exists: existsOnly() }).action, 'not-installed');
    assert.equal(planStartup({ argv: ['--choose'], readPreference, exists }).action, 'choose');
    assert.equal(planStartup({ argv: ['--url=http://[::1]:5100/'], readPreference, exists }).action, 'remote');
    for (const argv of [['--url=https://host', '--local'], ['--url=a', '--url=b'], ['--choose=1'], ['--local', '--choose'],
      ...['http://@host', 'https://host:0', 'https://host/x\n', 'https://host/' + '字'.repeat(600)].map(value => ['--url', value])]) {
      assert.throws(() => planStartup({ argv, readPreference, exists }), StartupError);
    }
  });
});

describe('启动器说了什么', () => {
  it('从输出里取界面地址；只认回环地址', () => {
    assert.equal(urlFromOutput('服务端已启动：http://127.0.0.1:47100（进程 4242）'), 'http://127.0.0.1:47100');
    assert.equal(urlFromOutput('已通过后台服务启动：http://127.0.0.1:5001'), 'http://127.0.0.1:5001');
    assert.equal(urlFromOutput('服务端已在运行：http://127.0.0.1:6002（进程 7）'), 'http://127.0.0.1:6002');
    assert.equal(urlFromOutput('服务端没有在 20 秒内开始监听'), null);
    for (const port of ['0', '65536', '123456']) assert.equal(urlFromOutput('http://127.0.0.1:' + port), null);
    // security-allow(plain-http): 反例：断言非回环的地址不会被当成界面地址
    assert.equal(urlFromOutput('http://192.168.1.8:47100'), null, '启动器只监听回环；别的地址不认');
  });

  it('读启动器记下的端口：没有、写坏的都当 0', () => {
    assert.equal(readServerPort('/h', existsOnly('/h/run/server.port'), () => '47100\n'), 47100);
    assert.equal(readServerPort('/h', existsOnly('/h/run/server.port'), () => 'abc'), 0);
    assert.equal(readServerPort('/h', existsOnly('/h/run/server.port'), () => '5123abc'), 0);
    assert.equal(readServerPort('/h', existsOnly('/h/run/server.port'), () => '0'), 0);
    assert.equal(readServerPort('/h', existsOnly('/h/run/server.port'), () => '99999'), 0);
    assert.equal(readServerPort('/h', existsOnly()), 0);
  });
});

describe('只信任一个来源', () => {
  const origin = 'http://127.0.0.1:47100';
  it('同一个来源留下；别的 http(s) 来源不留；其余协议拒绝', () => {
    assert.equal(classifyNavigation('http://127.0.0.1:47100/threads/abc?x=1', origin), 'allow');
    assert.equal(classifyNavigation('http://127.0.0.1:47100/', origin), 'allow');
    assert.equal(classifyNavigation('https://example.com/', origin), 'external');
    assert.equal(classifyNavigation('http://127.0.0.1:47101/', origin), 'external', '端口不同就是另一个来源');
    assert.equal(classifyNavigation('http://localhost:47100/', origin), 'external', '主机名不同也是');
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'marina://open', 'data:text/html,hi', 'about:blank', 'not a url']) {
      assert.equal(classifyNavigation(bad, origin), 'refuse', bad);
    }
  });
});
