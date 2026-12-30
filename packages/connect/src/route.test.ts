import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildRoute,
  checkRoute,
  classifyHost,
  describeRoute,
  describeSshTarget,
  isPlaintextOnNetwork,
  parseRouteInput,
  parseSshTarget,
  routeWarnings,
  wouldDowngrade,
} from './route.ts';
import type { Route } from './types.ts';

const route = (kind: Route['kind'], url: string | null, ssh?: Route['ssh']): Route => ({ id: 'r1', environmentId: 'env-1', kind, url, ssh });

describe('把人写的地址变成路由', () => {
  it('host[:端口]：补成 ws://…/rpc，端口默认 47101；私网地址算局域网', () => {
    for (const [input, url] of [
      ['192.168.1.8', 'ws://192.168.1.8:47101/rpc'],
      ['192.168.1.8:48000', 'ws://192.168.1.8:48000/rpc'],
      ['mymac.local', 'ws://mymac.local:47101/rpc'],
      ['[::1]:47101', 'ws://[::1]:47101/rpc'],
    ] as const) {
      const parsed = parseRouteInput({ address: input });
      assert.ok(parsed.ok, input);
      assert.equal(parsed.kind, 'lan', input);
      assert.equal(parsed.url, url);
    }
  });

  it('带 scheme 的地址原样用；http(s) 换成 ws(s)，根路径补成 /rpc', () => {
    const wss = parseRouteInput({ address: 'wss://marina.example.com/rpc' });
    assert.ok(wss.ok);
    assert.equal(wss.url, 'wss://marina.example.com/rpc');
    assert.equal(wss.kind, 'public');
    const https = parseRouteInput({ address: 'https://marina.example.com' });
    assert.ok(https.ok);
    assert.equal(https.url, 'wss://marina.example.com/rpc');
    const proxy = parseRouteInput({ address: 'https://example.com/marina/rpc' });
    assert.ok(proxy.ok);
    assert.equal(proxy.url, 'wss://example.com/marina/rpc');
    const ws = parseRouteInput({ address: 'ws://10.0.0.5:47101' });
    assert.ok(ws.ok);
    assert.equal(ws.url, 'ws://10.0.0.5:47101/rpc');
  });

  it('user@host、ssh://user@host:端口 都是 SSH 路由：没有直连地址，带 SSH 目标', () => {
    const short = parseRouteInput({ address: 'me@192.168.1.8' });
    assert.ok(short.ok);
    assert.equal(short.kind, 'ssh');
    assert.equal(short.url, null);
    assert.deepEqual(short.ssh, { host: '192.168.1.8', user: 'me' });
    const full = parseRouteInput({ address: 'ssh://me@home.example.com:2222' });
    assert.ok(full.ok);
    assert.deepEqual(full.ssh, { host: 'home.example.com', user: 'me', port: 2222 });
    assert.deepEqual(parseSshTarget('root@[fd7a::1]:22'), { host: 'fd7a::1', user: 'root', port: 22 });
  });

  it('地址里带用户名密码、查询串、片段的一律不收', () => {
    const rejected = [
      'wss://token-abc@marina.example.com/rpc',
      'wss://marina.example.com/rpc?token=abc',
      'wss://marina.example.com/rpc#pair=ABCD-EFGH',
      'https://user:pw@marina.example.com',
      'ssh://me:pw@home.example.com',
    ];
    for (const address of rejected) {
      const parsed = parseRouteInput({ address });
      assert.equal(parsed.ok, false, address);
      assert.equal(parsed.ok === false && /用户名|查询串|片段|只写/.test(parsed.message), true, `${address}：${parsed.ok ? '' : parsed.message}`);
    }
  });

  it('其他毛病也说清楚：不认的 scheme、带路径却没有 scheme、空地址、端口写错', () => {
    const ftp = parseRouteInput({ address: 'ftp://example.com' });
    assert.equal(ftp.ok, false);
    assert.match(ftp.ok ? '' : ftp.message, /不认得/);
    const path = parseRouteInput({ address: 'example.com/marina' });
    assert.equal(path.ok, false);
    const port = parseRouteInput({ address: 'example.com:99999' });
    assert.equal(port.ok, false);
    assert.equal(parseRouteInput({ address: '   ' }).ok, false);
    assert.equal(parseRouteInput({}).ok, false);
  });

  it('类型可以由人指定；给了 SSH 目标就不能再说它是直连', () => {
    const kind = parseRouteInput({ address: 'mac.corp.example.com', kind: 'lan' });
    assert.ok(kind.ok);
    assert.equal(kind.kind, 'lan');
    assert.equal(parseRouteInput({ address: 'me@host', kind: 'lan' }).ok, false);
    const target = parseRouteInput({ target: { host: 'host', user: 'me' } });
    assert.ok(target.ok);
    assert.equal(target.kind, 'ssh');
    assert.equal(parseRouteInput({ target: { host: 'host', port: 0 } }).ok, false);
  });

  it('buildRoute 给出一条完整的路由，标签空的存成 null', () => {
    const parsed = parseRouteInput({ address: '192.168.1.8', label: '  家里的 Mac  ', priority: 3 });
    assert.ok(parsed.ok);
    const built = buildRoute('env-1', parsed, { label: '  家里的 Mac  ', priority: 3 });
    assert.equal(built.environmentId, 'env-1');
    assert.equal(built.label, '家里的 Mac');
    assert.equal(built.priority, 3);
    assert.match(built.id, /^r-[0-9a-f]{8}$/);
  });
});

describe('主机名属于哪一类网络', () => {
  it('私网与回环算局域网，Tailscale 的段与域名算组网，其余算公网', () => {
    for (const host of ['127.0.0.1', '10.1.2.3', '192.168.0.2', '172.16.0.1', '172.31.255.1', '169.254.1.1', 'localhost', 'mymac', 'mymac.local', 'printer.lan', '::1', 'fd00::1']) {
      assert.equal(classifyHost(host), 'lan', host);
    }
    for (const host of ['100.100.1.2', '100.64.0.1', '100.127.255.254', 'mac.tail1234.ts.net', 'fd7a:115c:a1e0::1']) {
      assert.equal(classifyHost(host), 'tailnet', host);
    }
    for (const host of ['8.8.8.8', '100.63.0.1', '100.128.0.1', '172.32.0.1', 'marina.example.com', '2001:db8::1']) {
      assert.equal(classifyHost(host), 'public', host);
    }
  });
});

describe('存下来之后合不合法', () => {
  it('公网上的明文不收；带凭据的地址不收；SSH 路由要目标、不要手填地址', () => {
    const publicPlaintext = checkRoute(route('public', 'ws://203.0.113.5:47101/rpc'));
    assert.equal(publicPlaintext.ok, false);
    assert.equal(publicPlaintext.ok ? '' : publicPlaintext.problem, 'public_plaintext');
    assert.equal(checkRoute(route('public', 'wss://marina.example.com/rpc')).ok, true);
    const userinfo = checkRoute(route('lan', 'ws://user:pw@192.168.1.8:47101/rpc'));
    assert.equal(userinfo.ok ? '' : userinfo.problem, 'has_userinfo');
    const fragment = checkRoute(route('lan', 'ws://192.168.1.8:47101/rpc#pair=ABC'));
    assert.equal(fragment.ok ? '' : fragment.problem, 'has_fragment');
    // security-allow(plain-http): 反例：断言明文 http 的地址不会被当成直连路由收下（直连只收 ws:// 或 wss://）
    assert.equal(checkRoute(route('lan', 'http://192.168.1.8:47101/rpc')).ok, false);
    assert.equal(checkRoute(route('lan', null)).ok, false);
    assert.equal(checkRoute(route('ssh', null)).ok, false);
    assert.equal(checkRoute(route('ssh', 'ws://127.0.0.1:40000/rpc', { host: 'h' })).ok, false);
    assert.equal(checkRoute(route('ssh', null, { host: 'h', user: 'me' })).ok, true);
    assert.equal(checkRoute(route('lan', 'ws://192.168.1.8', { host: 'h' })).ok, false, '直连路由不该带 SSH 目标');
    // 路径只有根也算不合法：/rpc 没补上。
    assert.equal(checkRoute(route('lan', 'ws://192.168.1.8:47101')).ok, false);
  });
});

describe('保密程度', () => {
  it('明文与否：SSH 隧道与回环不过网络，wss 是加密的', () => {
    assert.equal(isPlaintextOnNetwork(route('lan', 'ws://192.168.1.8:47101/rpc')), true);
    assert.equal(isPlaintextOnNetwork(route('lan', 'ws://127.0.0.1:40000/rpc')), false);
    assert.equal(isPlaintextOnNetwork(route('tailnet', 'ws://100.100.1.2:47101/rpc')), true);
    assert.equal(isPlaintextOnNetwork(route('public', 'wss://marina.example.com/rpc')), false);
    assert.equal(isPlaintextOnNetwork(route('ssh', null, { host: 'h' })), false);
  });

  it('经 HTTPS 配对的凭据不走明文：只认 wss、SSH 隧道与回环（与服务端的判据一致）', () => {
    assert.equal(wouldDowngrade(route('lan', 'ws://192.168.1.8:47101/rpc'), 'tls'), true);
    assert.equal(wouldDowngrade(route('tailnet', 'ws://100.100.1.2:47101/rpc'), 'tls'), true, '服务端只看套接字有没有 TLS');
    assert.equal(wouldDowngrade(route('public', 'wss://marina.example.com/rpc'), 'tls'), false);
    assert.equal(wouldDowngrade(route('ssh', null, { host: 'h' }), 'tls'), false, '隧道在服务端看来是回环连接');
    assert.equal(wouldDowngrade(route('lan', 'ws://127.0.0.1:40000/rpc'), 'tls'), false);
    assert.equal(wouldDowngrade(route('lan', 'ws://192.168.1.8:47101/rpc'), 'loopback'), false, '明文配对的不受限制');
  });

  it('提醒：明文路由说清楚风险；组网路由另说一句 HTTPS 配对的设备走不了', () => {
    const lan = routeWarnings(route('lan', 'ws://192.168.1.8:47101/rpc'));
    assert.equal(lan.length, 1);
    assert.match(lan[0] ?? '', /局域网.*明文/);
    const tailnet = routeWarnings(route('tailnet', 'ws://100.100.1.2:47101/rpc'));
    assert.equal(tailnet.length, 2);
    assert.match(tailnet[1] ?? '', /HTTPS 配对过的设备走不了/);
    assert.deepEqual(routeWarnings(route('public', 'wss://marina.example.com/rpc')), []);
    assert.deepEqual(routeWarnings(route('ssh', null, { host: 'h' })), []);
  });

  it('写给人看的一行', () => {
    assert.equal(describeRoute(route('lan', 'ws://192.168.1.8:47101/rpc')), '局域网：ws://192.168.1.8:47101/rpc');
    assert.equal(describeRoute(route('ssh', null, { host: 'home.example.com', user: 'me', port: 2222, remotePort: 48000 })), 'SSH：me@home.example.com:2222 → 对方的 127.0.0.1:48000');
    assert.equal(describeSshTarget({ host: 'h', user: 'me', port: 22 }), 'me@h');
  });
});
