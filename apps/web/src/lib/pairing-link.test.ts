/**
 * 配对链接（FR-RMT-04）：从地址片段里取配对码、去掉它；手输的配对码归一化。
 *
 * 相对路径 import 一律带扩展名。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatPairingCode,
  guessDeviceName,
  isPairingHash,
  normalizePairingCode,
  pairingCodeInHash,
  scrubbedPairingHash,
  validPairingCode,
} from './pairing-link.ts';


describe('配对链接', () => {
  it('从片段里取出配对码', () => {
    // 片段里带着显示用的连字符也照样认，取出来是归一化之后的样子。
    assert.equal(pairingCodeInHash('#pair=7K2M9-PQRST'), '7K2M9PQRST');
    assert.equal(pairingCodeInHash('pair=7K2M9PQRST'), '7K2M9PQRST');
  });

  it('地址里没有配对码、或者不是配对码的样子，就不认', () => {
    assert.equal(pairingCodeInHash('#/inbox'), null);
    assert.equal(pairingCodeInHash('#pair='), null);
    assert.equal(pairingCodeInHash('#pair=短'), null);
    assert.equal(pairingCodeInHash('#pairing=7K2M9-PQRST'), null);
    assert.equal(pairingCodeInHash('#guest=7K2M9-PQRST'), null);
    // 值后面还带着别的东西（比如 &#foo）时整段都不算配对码。
    assert.equal(pairingCodeInHash('#pair=7K2M9-PQRST&x=1'), null);
  });

  it('配对码只去掉一次：去掉之后地址里不再有它', () => {
    assert.equal(scrubbedPairingHash('#pair=7K2M9-PQRST'), '');
    assert.equal(scrubbedPairingHash('#/inbox'), null);
    assert.equal(scrubbedPairingHash(''), null);
  });

  it('认得出配对链接，哪怕码的格式不对', () => {
    assert.equal(isPairingHash('#pair=7K2M9-PQRST'), true);
    assert.equal(isPairingHash('#pair=坏'), true);
    assert.equal(isPairingHash('#pair'), true);
    assert.equal(isPairingHash('#/pair'), false);
    assert.equal(isPairingHash('#pairing'), false);
  });
});

describe('手输的配对码', () => {
  it('归一化的规则与服务端相同', () => {
    assert.equal(normalizePairingCode('7k2m9-pqrst'), '7K2M9PQRST');
    assert.equal(normalizePairingCode('  7K2M9 PQRST  '), '7K2M9PQRST');
    // O 当 0，I 与 L 当 1：这三个字母不在配对码的字母表里，输进来一定是看错了。
    assert.equal(normalizePairingCode('oO0iIlL1'), '00011111');
    assert.equal(normalizePairingCode('７K２M９'), '7K2M9');
  });

  it('显示成五位一组', () => {
    assert.equal(formatPairingCode('7K2M9PQRST'), '7K2M9-PQRST');
    assert.equal(formatPairingCode('7K2M9'), '7K2M9');
    assert.equal(formatPairingCode('7k2m'), '7K2M');
    assert.equal(formatPairingCode(''), '');
  });

  it('太短的不算配对码', () => {
    assert.equal(validPairingCode(''), false);
    assert.equal(validPairingCode('7K2'), false);
    assert.equal(validPairingCode('7K2M9PQRST'), true);
    assert.equal(validPairingCode('A'.repeat(41)), false);
  });
});

describe('默认的设备名', () => {
  it('按浏览器报的平台起名', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
    const android = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/152.0.0.0 Mobile Safari/537.36';
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15';
    assert.equal(guessDeviceName(iphone, 'zh-CN'), 'iPhone 上的浏览器');
    assert.equal(guessDeviceName(iphone, 'en'), 'Browser on iPhone');
    assert.equal(guessDeviceName(android, 'en'), 'Browser on Android');
    assert.equal(guessDeviceName(mac, 'zh-CN'), 'Mac 上的浏览器');
    assert.equal(guessDeviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'zh-CN'), 'Windows 电脑上的浏览器');
    assert.equal(guessDeviceName('Mozilla/5.0 (X11; Linux x86_64)', 'en'), 'Browser on Linux');
  });

  it('认不出来时笼统地叫', () => {
    assert.equal(guessDeviceName('node', 'zh-CN'), '这个浏览器');
    assert.equal(guessDeviceName('', 'en'), 'This browser');
  });
});
