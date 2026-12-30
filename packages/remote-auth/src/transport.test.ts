import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildPairingLink,
  isLoopbackHostname,
  isLoopbackUrl,
  pairingCodeFromLink,
  transportFactsFor,
  transportGuard,
} from './transport.ts';

// security-allow(plain-http): 一个「非回环、没有 TLS」的样例地址，只用来断言它不会被当成回环地址或加密通道；这里不发任何请求
const LAN_PLAIN = 'http://192.168.1.8:4173';

describe('通道守卫（FR-SEC-07）', () => {
  it('经 TLS 配对的会话不能走非回环的明文通道；回环或 TLS 放行', () => {
    assert.equal(transportGuard.check({ minTransport: 'tls' }, { loopback: false, tls: false }), 'tls_required');
    assert.equal(transportGuard.check({ minTransport: 'tls' }, { loopback: true, tls: false }), null);
    assert.equal(transportGuard.check({ minTransport: 'tls' }, { loopback: false, tls: true }), null);
    assert.equal(transportGuard.check({ minTransport: 'loopback' }, { loopback: false, tls: false }), null);
  });

  it('识别回环地址', () => {
    for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) {
      assert.equal(isLoopbackHostname(host), true, `${host} 是回环地址`);
    }
    for (const host of ['192.168.1.8', 'localhost.evil.example', '1270.0.0.1', '::2', 'example.com', '']) {
      assert.equal(isLoopbackHostname(host), false, `${host} 不是回环地址`);
    }
    assert.equal(isLoopbackUrl('http://127.0.0.1:4173/'), true);
    assert.equal(isLoopbackUrl('http://[::1]:4173/'), true);
    assert.equal(isLoopbackUrl(`${LAN_PLAIN}/`), false);
    assert.equal(isLoopbackUrl('不是一个地址'), false);
  });

  it('从地址推断通道事实；解析不了的地址按最严格的情况算', () => {
    assert.deepEqual(transportFactsFor('http://127.0.0.1:4173'), { loopback: true, tls: false });
    assert.deepEqual(transportFactsFor(LAN_PLAIN), { loopback: false, tls: false });
    assert.deepEqual(transportFactsFor('https://machine.tailnet.ts.net'), { loopback: false, tls: true });
    assert.deepEqual(transportFactsFor('不是一个地址'), { loopback: false, tls: false });
  });
});

describe('配对链接（FR-RMT-04）', () => {
  const code = 'ABCDE-00111';

  it('配对码只在片段里，路径与查询里都没有', () => {
    const link = buildPairingLink(`${LAN_PLAIN}/pair`, code);
    const url = new URL(link);
    assert.equal(url.hash, `#pair=${code}`);
    assert.equal(url.pathname, '/pair');
    assert.equal(url.search, '');
    // 路径与查询里不含配对码的任何一段。
    const inRequest = `${url.pathname}${url.search}`;
    assert.equal(inRequest.includes('ABCDE'), false);
    assert.equal(inRequest.includes('00111'), false);
    assert.equal(pairingCodeFromLink(link), code);
  });

  it('基地址里的查询串被丢弃，免得别的秘密被顺手带进链接', () => {
    const link = buildPairingLink(`${LAN_PLAIN}/?token=SECRET&x=1`, code);
    assert.equal(link.includes('SECRET'), false);
    assert.equal(link.includes('token='), false);
  });

  it('基地址里原有的片段参数保留，换新码时旧的被替换', () => {
    const link = buildPairingLink(buildPairingLink(`${LAN_PLAIN}/#env=home`, code), 'ZZZZZ-99999');
    const fragment = new URL(link).hash;
    assert.equal(fragment.includes('env=home'), true);
    assert.equal(fragment.includes('ZZZZZ-99999'), true);
    assert.equal(fragment.includes(code), false);
  });

  it('没有配对码或格式不对时取出为 null', () => {
    assert.equal(pairingCodeFromLink(`${LAN_PLAIN}/`), null);
    assert.equal(pairingCodeFromLink(`${LAN_PLAIN}/#pair=has%20space`), null);
    assert.equal(pairingCodeFromLink(`${LAN_PLAIN}/?pair=ABCDE-00111`), null);
    assert.equal(pairingCodeFromLink('不是一个地址'), null);
  });

  it('配对码不合法时报错，不生成链接', () => {
    for (const bad of ['', 'abc', '有中文', 'ABCDE_00111', 'A'.repeat(41)]) {
      assert.throws(() => buildPairingLink(`${LAN_PLAIN}/`, bad), /配对码不合法/);
    }
  });
});
