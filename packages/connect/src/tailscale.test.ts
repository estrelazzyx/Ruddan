import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addressOfNode, parseTailscaleStatus, readTailscaleStatus, routesForTailnet } from './index.ts';
import { ConnectError } from './types.ts';
import type { ExecResult } from './system-adapters.ts';

const status = {
  Version: '78a123',
  BackendState: 'Running',
  MagicDNSSuffix: 'tail1234.ts.net.',
  Self: { ID: 'nSelf', HostName: 'this-mac', DNSName: 'this-mac.tail1234.ts.net.', IPs: ['100.100.1.1', 'fd7a:115c:a1e0::1'], Online: true, OS: 'macOS' },
  Peer: {
    'n1': { ID: 'n1', HostName: 'home-mac', DNSName: 'home-mac.tail1234.ts.net.', IPs: ['100.100.1.2', 'fd7a:115c:a1e0::2'], Online: true, OS: 'macOS' },
    'n2': { ID: 'n2', HostName: 'build-box', DNSName: 'build-box.tail1234.ts.net.', IPs: ['fd7a:115c:a1e0::3', '100.101.5.9'], Online: false, OS: 'linux' },
    'n3': { ID: 'n3', HostName: 'phone', DNSName: 'phone.tail1234.ts.net.', IPs: ['100.102.7.7'] },
  },
};

describe('Tailscale 这类组网：读状态，提出候选路由', () => {
  it('解析 tailscale status --json：自己、节点、在线与否；字段不齐的跳过', () => {
    const parsed = parseTailscaleStatus({ ...status, Peer: { ...status.Peer, broken: { ID: 'x' }, 'n4': { ID: 'n4', HostName: 'no-ips', DNSName: 'no-ips.tail1234.ts.net.' } } });
    assert.equal(parsed.backendState, 'Running');
    assert.equal(parsed.magicDnsSuffix, 'tail1234.ts.net.');
    assert.equal(parsed.self?.hostname, 'this-mac');
    assert.deepEqual(
      parsed.peers.map((peer) => [peer.hostname, peer.online, peer.ips.length]),
      [
        ['build-box', false, 2],
        ['home-mac', true, 2],
        ['no-ips', false, 0],
        ['phone', false, 1],
      ],
    );
    assert.deepEqual(parseTailscaleStatus(null), { backendState: null, self: null, magicDnsSuffix: null, peers: [] });
    // Peer 也可能是个数组（分不出哪个是自己，由 routesForTailnet 按标识排除）。
    assert.equal(parseTailscaleStatus({ Peer: [status.Self, status.Peer.n1] }).peers.length, 2);
  });

  it('给节点挑地址：IPv4 优先，其次 IPv6 加方括号，都没有用域名', () => {
    assert.equal(addressOfNode({ ips: ['100.100.1.2', 'fd7a::2'], dnsName: 'x.ts.net.' }), '100.100.1.2');
    assert.equal(addressOfNode({ ips: ['fd7a::3', '100.101.5.9'], dnsName: 'x.ts.net.' }), '100.101.5.9');
    assert.equal(addressOfNode({ ips: ['fd7a::3'], dnsName: 'x.ts.net.' }), '[fd7a::3]');
    assert.equal(addressOfNode({ ips: [], dnsName: 'x.ts.net.' }), 'x.ts.net');
    assert.equal(addressOfNode({ ips: [], dnsName: '' }), null);
  });

  it('默认只列在线的节点，离线的另列出来；自己不算；类型是组网，所以排在 SSH 与公网前面', () => {
    const parsed = parseTailscaleStatus({ ...status, Peer: { ...status.Peer, selfToo: status.Self } });
    const { routes, offline } = routesForTailnet(parsed);
    assert.deepEqual(routes, [{ address: '100.100.1.2:47101', kind: 'tailnet', label: 'home-mac' }]);
    assert.deepEqual(offline.sort(), ['build-box', 'phone'], '没有地址的节点连候选都提不出来');
    const all = routesForTailnet(parsed, { includeOffline: true, remotePort: 48000 });
    assert.equal(all.routes.length, 3);
    assert.deepEqual(all.routes.find((route) => route.label === 'build-box'), { address: '100.101.5.9:48000', kind: 'tailnet', label: 'build-box' });
    assert.deepEqual(all.offline, []);
  });

  it('跑不了、没登录、输出不对：都算「用不了」，原因说得清，而且是永久的', async () => {
    const exec = (result: ExecResult) => async (): Promise<ExecResult> => result;
    const missing = await readTailscaleStatus(exec({ code: -1, stdout: '', stderr: 'spawn tailscale ENOENT' })).catch((error: unknown) => error);
    assert.ok(missing instanceof ConnectError);
    assert.equal(missing.code, 'tailscale');
    assert.equal(missing.permanent, true);
    assert.match(missing.message, /没有安装 Tailscale/);

    const needsLogin = await readTailscaleStatus(exec({ code: 0, stdout: JSON.stringify({ ...status, BackendState: 'NeedsLogin' }), stderr: '' })).catch((error: unknown) => error);
    assert.ok(needsLogin instanceof ConnectError);
    assert.match(needsLogin.message, /NeedsLogin.*登录/);

    const garbage = await readTailscaleStatus(exec({ code: 1, stdout: '', stderr: 'ERROR: something' })).catch((error: unknown) => error);
    assert.ok(garbage instanceof ConnectError);
    assert.match(garbage.message, /没有给出状态：ERROR: something/);
    assert.ok((await readTailscaleStatus(exec({ code: 0, stdout: 'nope', stderr: '' })).catch((error: unknown) => error)) instanceof ConnectError);

    const ok = await readTailscaleStatus(
      async (file, args) => (file === 'tailscale' && args.join(' ') === 'status --json' ? { code: 0, stdout: JSON.stringify(status), stderr: '' } : { code: -1, stdout: '', stderr: '' }),
    );
    assert.equal(ok.peers.length, 3);
  });
});
