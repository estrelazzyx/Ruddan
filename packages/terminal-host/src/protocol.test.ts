import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_LINE_BYTES,
  PROTOCOL_MAX,
  PROTOCOL_MIN,
  FrameError,
  encodeFrame,
  field,
  negotiateProtocol,
  newChallenge,
  parseFrame,
  proofMatches,
  proveToken,
  readSessionInfo,
  type ClientFrame,
  type ProtocolRange,
} from './protocol.ts';

describe('协议版本握手（DP-14）', () => {
  it('取双方都支持的最高版本', () => {
    assert.equal(negotiateProtocol({ min: 1, max: 1 }, { min: 1, max: 1 }), 1);
    assert.equal(negotiateProtocol({ min: 1, max: 3 }, { min: 1, max: 2 }), 2, '新的主进程对接旧的宿主');
    assert.equal(negotiateProtocol({ min: 2, max: 4 }, { min: 1, max: 5 }), 4, '旧的主进程对接新的宿主，取自己能到的最高一档');
    assert.equal(negotiateProtocol({ min: 1, max: 2 }, { min: 2, max: 5 }), 2, '范围只重叠一档时取那一档');
  });

  it('没有交集时返回 null，不勉强迁就', () => {
    assert.equal(negotiateProtocol({ min: 3, max: 4 }, { min: 1, max: 2 }), null);
    assert.equal(negotiateProtocol({ min: 1, max: 1 }, { min: 2, max: 5 }), null);
  });

  it('范围本身不合法时当作没有交集', () => {
    assert.equal(negotiateProtocol({ min: 0, max: 1 }, { min: 1, max: 1 }), null);
    assert.equal(negotiateProtocol({ min: 2, max: 1 }, { min: 1, max: 1 }), null);
    assert.equal(negotiateProtocol({ min: 1.5, max: 2 }, { min: 1, max: 1 }), null);
    assert.equal(negotiateProtocol(NaN as unknown as ProtocolRange, { min: 1, max: 1 }), null);
  });

  it('本构建的版本范围是自洽的，且第一版就从 1 开始', () => {
    assert.equal(PROTOCOL_MIN, 1);
    assert.ok(PROTOCOL_MAX >= PROTOCOL_MIN);
    assert.ok(MAX_LINE_BYTES > 256 * 1024 * 1.4, '一帧最大的输出（base64 之后）装得进一行');
  });
});

describe('令牌：挑战与应答', () => {
  it('同一份令牌、同一道题、同一个角色，答案一样；角色不同答案不同', () => {
    const challenge = newChallenge();
    assert.equal(proveToken('secret', 'host', challenge), proveToken('secret', 'host', challenge));
    assert.notEqual(proveToken('secret', 'host', challenge), proveToken('secret', 'client', challenge));
    assert.notEqual(proveToken('secret', 'host', challenge), proveToken('other', 'host', challenge));
    assert.notEqual(proveToken('secret', 'host', challenge), proveToken('secret', 'host', newChallenge()));
  });

  it('每次出的题都不一样', () => {
    assert.notEqual(newChallenge(), newChallenge());
    assert.match(newChallenge(), /^[0-9a-f]{64}$/);
  });

  it('比对答卷：相同才算对，长度不同直接算错', () => {
    assert.equal(proofMatches('abc', 'abc'), true);
    assert.equal(proofMatches('abc', 'abd'), false);
    assert.equal(proofMatches('abc', 'ab'), false);
    assert.equal(proofMatches('', ''), true);
  });
});

describe('帧的编解码', () => {
  it('编码出来是一行 JSON，解析后能原样取回类型和编号', () => {
    const frame: ClientFrame = { t: 'resize', sessionId: 'us_1', cols: 80, rows: 24 };
    const line = encodeFrame(frame);
    assert.ok(line.endsWith('\n'));
    assert.equal(line.indexOf('\n'), line.length - 1, '只在末尾有一个换行，帧内没有');
    const parsed = parseFrame(line.trimEnd());
    assert.deepEqual(parsed, { t: 'resize', id: null, sessionId: 'us_1', cols: 80, rows: 24 });
  });

  it('请求的编号原样带回；不是正整数的编号当作没有', () => {
    const idOf = (line: string): number | null | undefined => parseFrame(line)?.id;
    assert.equal(idOf('{"t":"list","id":7}'), 7);
    assert.equal(idOf('{"t":"list","id":0}'), null);
    assert.equal(idOf('{"t":"list","id":-1}'), null);
    assert.equal(idOf('{"t":"list","id":"7"}'), null);
    assert.equal(idOf('{"t":"list","id":1.5}'), null);
  });

  it('不认识的类型标记也照常解析出来，交给上层决定怎么回', () => {
    assert.deepEqual(parseFrame('{"t":"from-the-future","x":1}'), { t: 'from-the-future', id: null, x: 1 });
  });

  it('不是对象、没有类型标记、不是 JSON 的一律返回 null', () => {
    assert.equal(parseFrame('not json'), null);
    assert.equal(parseFrame(''), null);
    assert.equal(parseFrame('null'), null);
    assert.equal(parseFrame('42'), null);
    assert.equal(parseFrame('[1,2]'), null);
    assert.equal(parseFrame('"text"'), null);
    assert.equal(parseFrame('{"id":1}'), null);
    assert.equal(parseFrame('{"t":42}'), null);
  });
});

describe('按需读取字段', () => {
  const frame = { t: 'x', id: null, name: 'n', count: 3, list: ['a'], map: { k: 'v' }, none: undefined };

  it('类型对得上就取到值', () => {
    assert.equal(field.string(frame, 'name'), 'n');
    assert.equal(field.int(frame, 'count'), 3);
    assert.equal(field.anyInt({ ...frame, negative: -5 }, 'negative'), -5);
    assert.equal(field.optionalInt(frame, 'none'), undefined);
    assert.deepEqual(field.stringArray(frame, 'list'), ['a']);
    assert.deepEqual(field.strings(frame, 'map'), { k: 'v' });
  });

  it('类型不对就抛 bad-params，并说清是哪个字段', () => {
    for (const [read, key] of [
      [field.string, 'count'],
      [field.int, 'name'],
      [field.int, 'missing'],
      [field.int, 'negative'],
      [field.stringArray, 'map'],
      [field.strings, 'list'],
      [field.strings, 'mixed'],
    ] as const) {
      const bad = { ...frame, negative: -1, mixed: { k: 1 } };
      assert.throws(() => read(bad, key), (error: unknown) => error instanceof FrameError && error.code === 'bad-params' && error.message.includes(key));
    }
  });

  it('前台进程组样本：没有就是 null，有的话必须是完整的三个字段', () => {
    assert.equal(field.sample({ fg: null }, 'fg'), null);
    assert.equal(field.sample({}, 'fg'), null);
    assert.deepEqual(field.sample({ fg: { pgid: 1, name: 'sh', sampledAt: 5, extra: ' tolerated' } }, 'fg'), {
      pgid: 1,
      name: 'sh',
      sampledAt: 5,
    });
    assert.throws(() => field.sample({ fg: { pgid: '1', name: 'sh', sampledAt: 5 } }, 'fg'), FrameError);
    assert.throws(() => field.sample({ fg: { pgid: 1, name: 'sh' } }, 'fg'), FrameError);
  });

  it('还原会话信息：必填项缺一不可，可选项有才带', () => {
    const full = readSessionInfo(
      {
        session: {
          id: 'us_1',
          kind: 'user',
          threadId: 't1',
          pid: 42,
          cwd: '/tmp',
          command: ['/bin/sh'],
          cols: 80,
          rows: 24,
          createdAt: 1,
          lastSeq: 9,
          alive: false,
          exitCode: 7,
          signal: null,
          exitedAt: 2,
        },
      },
      'session',
    );
    assert.deepEqual(full, {
      id: 'us_1',
      kind: 'user',
      threadId: 't1',
      pid: 42,
      cwd: '/tmp',
      command: ['/bin/sh'],
      cols: 80,
      rows: 24,
      createdAt: 1,
      lastSeq: 9,
      alive: false,
      exitCode: 7,
      signal: null,
      exitedAt: 2,
    });
    const live = readSessionInfo(
      { s: { id: 'a:t', kind: 'agent', threadId: 't', pid: null, cwd: '/w', command: ['x'], cols: 1, rows: 1, createdAt: 1, lastSeq: 0, alive: true } },
      's',
    );
    assert.equal(live.alive, true);
    assert.equal('exitCode' in live, false);
    assert.equal('signal' in live, false);
    assert.throws(() => readSessionInfo({ s: { id: 'a', kind: 'robot' } }, 's'), FrameError);
    assert.throws(() => readSessionInfo({ s: 'not-an-object' }, 's'), FrameError);
  });
});
