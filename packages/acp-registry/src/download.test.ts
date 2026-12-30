import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { assertSafeUrl, downloadToFile, fetchText, isPrivateAddress, type DownloadDeps, type LookupLike } from './download.ts';
import { RegistryError } from './errors.ts';
import { body, fakeFetch, publicLookup, streamOf, type Route } from './test-support.ts';

const PUBLIC = 'https://downloads.example.com/tool-a-1.2.3.tar.gz';
const SMALL = { maxBytes: 4096, timeoutMs: 2000 };

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'marina-acp-download-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function serving(
  route: Route,
  limits = SMALL,
  lookup: LookupLike = publicLookup,
): { deps: DownloadDeps; calls: { url: string; init: RequestInit }[] } {
  const served = fakeFetch(route);
  return { deps: { fetch: served.fetch, lookup, limits }, calls: served.calls };
}

/** 把内容分成几块发出的响应，模拟真实的分块传输。 */
const chunked = (data: Buffer, splitAt: number[]): Response => {
  const points = [0, ...splitAt, data.length];
  return new Response(streamOf(points.slice(0, -1).map((start, index) => data.subarray(start, points[index + 1]))));
};

/** 迟迟不出数据的响应，直到请求被中止。 */
const hanging = (_url: string, init: RequestInit): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        init.signal?.addEventListener('abort', () => {
          controller.error(new DOMException('The operation was aborted', 'AbortError'));
        });
      },
    }),
  );

const isReason = (reason: string) => (error: unknown): boolean => error instanceof RegistryError && error.reason === reason;

describe('下载：有上限、不跟随跳转、不碰内网', () => {
  it('内容写进文件，返回字节数与 SHA-256；只请求了这一个地址', async (t) => {
    const data = Buffer.alloc(3000, 7);
    const { deps, calls } = serving(() => chunked(data, [1000, 2500]));
    const target = join(scratch(t), 'archive');
    const downloaded = await downloadToFile(PUBLIC, target, deps);
    assert.deepEqual(downloaded, { bytes: 3000, sha256: createHash('sha256').update(data).digest('hex') });
    assert.equal(readFileSync(target).equals(data), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, PUBLIC);
    assert.equal(calls[0]?.init.redirect, 'manual', '不跟随跳转');
  });

  it('目标文件已经存在：不覆盖它，也不删它', async (t) => {
    const dir = scratch(t);
    const target = join(dir, 'archive');
    writeFileSync(target, 'someone else’s file');
    const { deps } = serving(() => body('new content'));
    await assert.rejects(downloadToFile(PUBLIC, target, deps), isReason('io_error'));
    assert.equal(readFileSync(target, 'utf8'), 'someone else’s file');
  });

  it('取回一小段文本', async () => {
    const { deps } = serving(() => body('{"version":"1"}'));
    assert.deepEqual(await fetchText(PUBLIC, deps), { text: '{"version":"1"}', bytes: 15 });
  });

  it('这些地址一律不连，一次请求都不发', async (t) => {
    const urls = [
      // security-allow(plain-http): 测试在断言明文 HTTP 的地址会被拒绝，不是在使用它
      'http://downloads.example.com/a.tar.gz',
      'https://user:pw@downloads.example.com/a.tar.gz',
      'https://localhost/a.tar.gz',
      'https://127.0.0.1/a.tar.gz',
      'https://10.0.0.5/a.tar.gz',
      'https://172.16.0.9/a.tar.gz',
      'https://192.168.1.20/a.tar.gz',
      'https://169.254.169.254/latest/meta-data',
      // security-allow(public-bind): 测试在断言指向 0.0.0.0 的地址会被拒绝，不是要监听它
      'https://0.0.0.0/a.tar.gz',
      'https://[::1]/a.tar.gz',
      'https://[::ffff:127.0.0.1]/a.tar.gz',
      'https://[fd12::5]/a.tar.gz',
      'https://printer.local/a.tar.gz',
      'https://x.localhost/a.tar.gz',
      'https://db.internal/a.tar.gz',
      'https://intranet/a.tar.gz',
      'not a url',
    ];
    const dir = scratch(t);
    for (const url of urls) {
      const { deps, calls } = serving(() => body('x'));
      await assert.rejects(downloadToFile(url, join(dir, 'a'), deps), isReason('unsafe_url'), url);
      assert.equal(calls.length, 0, url);
    }
    assert.deepEqual(readdirSync(dir), []);
  });

  it('域名解析到本机或内网地址：也不连', async (t) => {
    const dir = scratch(t);
    const privateAnswers = [['192.168.1.20'], ['93.184.216.34', '10.0.0.1'], ['::1'], ['fd00::1'], ['fe80::1%en0'], ['::ffff:10.0.0.1']];
    for (const addresses of privateAnswers) {
      const { deps, calls } = serving(() => body('x'), SMALL, async () => addresses);
      await assert.rejects(downloadToFile(PUBLIC, join(dir, 'a'), deps), isReason('unsafe_url'), addresses.join(','));
      assert.equal(calls.length, 0);
    }
    const { deps, calls } = serving(() => body('x'), SMALL, async () => ['2606:4700::6810:84e5', '93.184.216.34']);
    await downloadToFile(PUBLIC, join(dir, 'public'), deps);
    assert.equal(calls.length, 1, '解析到公开地址才发请求');
    assert.deepEqual(readdirSync(dir), ['public']);
  });

  it('域名解析不了：network_error，不发请求', async (t) => {
    const dir = scratch(t);
    const { deps, calls } = serving(() => body('x'), SMALL, async () => {
      throw new Error('ENOTFOUND');
    });
    await assert.rejects(downloadToFile(PUBLIC, join(dir, 'a'), deps), isReason('network_error'));
    assert.equal(calls.length, 0);
    assert.deepEqual(readdirSync(dir), []);
  });

  it('超过大小上限就停，不留下半截文件', async (t) => {
    const dir = scratch(t);
    const { deps } = serving(() => chunked(Buffer.alloc(300, 1), [100, 200]), { maxBytes: 100, timeoutMs: 2000 });
    await assert.rejects(downloadToFile(PUBLIC, join(dir, 'a'), deps), isReason('too_large'));
    assert.deepEqual(readdirSync(dir), []);
  });

  it('HTTP 404、要求跳转、连不上、超时：原因各不相同，也都不留下文件、不去请求别的地址', async (t) => {
    const cases: [string, Route, string][] = [
      ['404', () => new Response(null, { status: 404 }), 'http_error'],
      ['跳转', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.invalid/a.tar.gz' } }), 'redirect_refused'],
      ['连不上', () => {
        throw new Error('connect ECONNREFUSED');
      }, 'network_error'],
      ['超时', hanging, 'timeout'],
    ];
    for (const [name, route, reason] of cases) {
      const dir = scratch(t);
      const { deps, calls } = serving(route, { maxBytes: 4096, timeoutMs: 100 });
      await assert.rejects(downloadToFile(PUBLIC, join(dir, 'a'), deps), isReason(reason), name);
      assert.deepEqual(readdirSync(dir), [], `${name}：不留文件`);
      assert.equal(calls.length, 1, `${name}：没有去请求别的地址`);
    }
  });

  it('真实的本地 HTTP 服务：请求根本不会发出去', async (t) => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end('internal');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    const { deps, calls } = serving(() => body('x'));
    const dir = scratch(t);
    await assert.rejects(downloadToFile(`http://127.0.0.1:${port}/a.tar.gz`, join(dir, 'a'), deps), isReason('unsafe_url'));
    await assert.rejects(downloadToFile(`https://127.0.0.1:${port}/a.tar.gz`, join(dir, 'a'), deps), isReason('unsafe_url'));
    await assert.rejects(assertSafeUrl(`https://127.0.0.1:${port}/a.tar.gz`, deps.lookup), isReason('unsafe_url'));
    assert.equal(requests, 0);
    assert.equal(calls.length, 0);
    assert.deepEqual(readdirSync(dir), []);
  });
});

describe('哪些地址算本机或内网', () => {
  it('一张表', () => {
    const privateAddresses = [
      // security-allow(public-bind): 这是“哪些地址算内网”清单里的一项，不是在监听
      '0.0.0.0',
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '169.254.169.254',
      '224.0.0.1',
      '::',
      '::1',
      '::ffff:192.168.1.1',
      '::ffff:c0a8:101',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fe80::1%en0',
      'ff02::1',
    ];
    for (const address of privateAddresses) assert.equal(isPrivateAddress(address), true, address);

    const publicAddresses = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.32.0.1', '172.15.0.1', '192.169.0.1', '11.0.0.1', '2606:4700::6810:84e5', '2001:db8::1'];
    for (const address of publicAddresses) assert.equal(isPrivateAddress(address), false, address);
  });
});
