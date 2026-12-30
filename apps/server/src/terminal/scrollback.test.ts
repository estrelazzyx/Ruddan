import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Scrollback } from './scrollback.ts';

const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const text = (data: Uint8Array): string => Buffer.from(data).toString('utf8');

describe('用户终端的滚屏', () => {
  it('追加之后能读回全部内容', () => {
    const scrollback = new Scrollback(1024);
    assert.deepEqual(scrollback.snapshot(), { dataBase64: '', seq: 0, truncated: false });
    scrollback.append(bytes('hello\n'), 1);
    scrollback.append(bytes('world\n'), 2);
    assert.equal(text(Buffer.from(scrollback.snapshot().dataBase64, 'base64')), 'hello\nworld\n');
    assert.equal(scrollback.snapshot().seq, 2, '序号用的是宿主的帧序号');
  });

  it('超过上限只留最新的那一段，并标明被截过', () => {
    const scrollback = new Scrollback(10);
    scrollback.append(bytes('0123456789'), 1);
    assert.equal(scrollback.snapshot().truncated, false);
    scrollback.append(bytes('abc'), 2);
    const snapshot = scrollback.snapshot();
    assert.equal(text(Buffer.from(snapshot.dataBase64, 'base64')), '3456789abc');
    assert.equal(snapshot.truncated, true, '丢了开头这件事要说出来');
  });

  it('可以只要最后几个字节', () => {
    const scrollback = new Scrollback(100);
    scrollback.append(bytes('0123456789'), 1);
    assert.equal(text(Buffer.from(scrollback.snapshot(4).dataBase64, 'base64')), '6789');
    assert.equal(scrollback.snapshot(4).truncated, true);
    assert.equal(scrollback.snapshot(1000).truncated, false, '要的比有的多，不算被截');
    assert.deepEqual(scrollback.snapshot(0), { dataBase64: '', seq: 1, truncated: true });
  });

  it('不比上一帧新的帧被丢掉：补发的和实时的谁先到都不重复', () => {
    const scrollback = new Scrollback(100);
    scrollback.append(bytes('b'), 5);
    scrollback.append(bytes('a'), 4);
    scrollback.append(bytes('a'), 5);
    scrollback.append(bytes('c'), 6);
    assert.equal(text(Buffer.from(scrollback.snapshot().dataBase64, 'base64')), 'bc');
  });

  it('不带序号时自己数', () => {
    const scrollback = new Scrollback(100);
    scrollback.append(bytes('x'));
    scrollback.append(bytes('y'));
    assert.equal(scrollback.snapshot().seq, 2);
  });

  it('上限是 1 个字节也行，再小按 1 算', () => {
    const scrollback = new Scrollback(0);
    scrollback.append(bytes('abc'), 1);
    assert.equal(text(Buffer.from(scrollback.snapshot().dataBase64, 'base64')), 'c');
  });
});
