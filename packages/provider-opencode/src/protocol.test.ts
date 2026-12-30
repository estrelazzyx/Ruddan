import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LOOPBACK,
  OPTION_OUTCOMES,
  SseParser,
  basicAuthorization,
  buildServeCommand,
  decodeEvent,
  declinedMessage,
  describePermission,
  describeProviderError,
  describeReply,
  generationFromProbes,
  isNotListeningYet,
  parseServerInfo,
  permissionKind,
  permissionOptions,
  permissionPaths,
  permissionRulesFor,
  serverUrl,
  textOfContent,
  toolSummary,
  usageOf,
  type HttpReply,
  type PermissionAsk,
  type SseFrame,
} from './protocol.ts';

describe('本机 OpenCode 启动探测', () => {
  const connectionError = (code: string, address = LOOPBACK) => Object.assign(new Error('connect'), { code, address });
  const fetchError = (cause: unknown) => new TypeError('fetch failed', { cause });

  it('本地进程还没有监听时，识别直接连接错误和 Node fetch 包装的错误', () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET']) {
      assert.equal(isNotListeningYet(connectionError(code)), true);
      assert.equal(isNotListeningYet(fetchError(connectionError(code))), true);
    }
  });

  it('不重试其他地址、权限、超时、DNS 和非连接错误', () => {
    for (const error of [fetchError(connectionError('ECONNREFUSED', '192.0.2.1')),
      fetchError(connectionError('EACCES')), fetchError(connectionError('ETIMEDOUT')), fetchError(connectionError('ENOTFOUND')),
      new Error('ECONNREFUSED'), fetchError(null), fetchError({ code: 'ECONNREFUSED' }),
      Object.assign(fetchError(connectionError('ECONNRESET')), { code: 'EACCES' })]) {
      assert.equal(isNotListeningYet(error), false);
    }
  });
});

const feed = (text: string, splitAt?: number): SseFrame[] => {
  const parser = new SseParser();
  if (splitAt === undefined) return parser.push(text);
  return [...parser.push(text.slice(0, splitAt)), ...parser.push(text.slice(splitAt))];
};

/** 一条事件的完整写法，照官方接口描述：正文是事件本身的 JSON。 */
const event = (type: string, data: Record<string, unknown>): string =>
  `id: evt_1\nevent: ${type}\ndata: ${JSON.stringify({ id: 'evt_1', created: 1_700_000_000_000, type, data })}\n\n`;

describe('事件流的切分（SSE）', () => {
  it('一条事件：类型、正文、标识', () => {
    const frames = feed(event('session.text.delta', { delta: '你好' }));
    assert.deepEqual(frames, [{ event: 'session.text.delta', data: JSON.stringify({ id: 'evt_1', created: 1_700_000_000_000, type: 'session.text.delta', data: { delta: '你好' } }), id: 'evt_1' }]);
  });

  it('几行 data 用换行接起来；冒号开头的是注释；不认识的字段忽略', () => {
    const frames = feed(': keep-alive\nretry: 5000\ndata: {\ndata: "type": "x" }\n\n');
    assert.deepEqual(frames, [{ event: 'message', data: '{\n"type": "x" }', id: null }]);
  });

  it('LF、CRLF、单独的 CR 都当换行；只有半个换行的那一段停在两段之间也不会切错', () => {
    const text = `data: a\r\ndata: b\r\rdata: c\r\n\rdata: d\n\n`;
    for (let at = 0; at <= text.length; at += 1) {
      assert.deepEqual(feed(text, at).map((frame) => frame.data), ['a\nb', 'c', 'd'], `切在第 ${at} 个字符`);
    }
  });

  it('开头的一个 BOM 去掉，正文里的不动', () => {
    assert.deepEqual(feed('\uFEFFdata: x\n\n').map((frame) => frame.data), ['x']);
    assert.deepEqual(feed('data: \uFEFFx\n\n').map((frame) => frame.data), ['\uFEFFx']);
  });

  it('值里冒号后的第一个空格去掉，其余的留着；没有空格也行', () => {
    assert.deepEqual(feed('data:  two spaces\ndata:one\ndata: :starts with colon\n\n').map((frame) => frame.data), [' two spaces\none\n:starts with colon']);
  });

  it('流结束时最后一条事件后面没有空行，也要交出来', () => {
    const parser = new SseParser();
    assert.deepEqual(parser.push('event: a\ndata: 1'), []);
    assert.deepEqual(parser.flush(), { event: 'a', data: '1', id: null });
    assert.equal(parser.flush(), null, '交过就没有了');
  });

  it('只有空行、或者只有注释，不产生事件', () => {
    assert.deepEqual(feed('\n\n: ping\n\n'), []);
  });

  it('标识跨事件保留，类型用完就清', () => {
    const frames = feed('id: 7\nevent: a\ndata: 1\n\ndata: 2\n\n');
    assert.deepEqual(frames, [
      { event: 'a', data: '1', id: '7' },
      { event: 'message', data: '2', id: '7' },
    ]);
  });
});

describe('事件的解码', () => {
  it('外层拆开，data 原样交给会话', () => {
    const frame = feed(event('session.execution.started', { sessionID: 'ses_1' }))[0];
    assert.ok(frame !== undefined);
    const decoded = decodeEvent(frame);
    assert.ok(decoded.ok);
    assert.equal(decoded.event.type, 'session.execution.started');
    assert.equal(decoded.event.id, 'evt_1');
    assert.equal(decoded.event.created, 1_700_000_000_000);
    assert.deepEqual(decoded.event.data, { sessionID: 'ses_1' });
    assert.equal(decoded.event.directory, null);
  });

  it('带目录的事件把目录拆出来', () => {
    const parser = new SseParser();
    const [frame] = parser.push(`data: ${JSON.stringify({ type: 'session.created', location: { directory: '/work' }, data: {} })}\n\n`);
    assert.ok(frame !== undefined);
    const decoded = decodeEvent(frame);
    assert.ok(decoded.ok);
    assert.equal(decoded.event.directory, '/work');
  });

  it('正文里没有类型时用 event 那一行；两处都没有就解不开', () => {
    const parser = new SseParser();
    const [fromField, missing] = parser.push('event: server.connected\ndata: {"data":{"stream":"x"}}\n\ndata: {"data":{}}\n\n');
    assert.ok(fromField !== undefined && missing !== undefined);
    const a = decodeEvent(fromField);
    const b = decodeEvent(missing);
    assert.ok(a.ok && a.event.type === 'server.connected');
    assert.deepEqual(b, { ok: false, reason: '没有事件类型' });
  });

  it('不是 JSON、不是对象、data 不是对象：前两种解不开，第三种当空对象', () => {
    const parser = new SseParser();
    const frames = parser.push('event: a\ndata: {not json\n\nevent: b\ndata: [1]\n\nevent: c\ndata: {"type":"c","data":"oops"}\n\n');
    assert.equal(frames.length, 3);
    assert.deepEqual(decodeEvent(frames[0] as SseFrame), { ok: false, reason: '正文不是合法的 JSON' });
    assert.deepEqual(decodeEvent(frames[1] as SseFrame), { ok: false, reason: '正文不是对象' });
    const c = decodeEvent(frames[2] as SseFrame);
    assert.ok(c.ok);
    assert.deepEqual(c.event.data, {});
  });
});

describe('认证与地址', () => {
  it('用户名固定，密码按 UTF-8 编码后再 Base64', () => {
    assert.equal(basicAuthorization('sekret'), `Basic ${Buffer.from('opencode:sekret', 'utf8').toString('base64')}`);
    const chinese = basicAuthorization('密码：测试');
    assert.equal(Buffer.from(chinese.slice(6), 'base64').toString('utf8'), 'opencode:密码：测试');
  });

  it('服务地址只有回环地址一种写法', () => {
    assert.equal(serverUrl(4096), `http://${LOOPBACK}:4096`);
  });
});

describe('启动命令', () => {
  const OC = '/usr/local/bin/opencode';

  it('只给程序名：补上 serve、回环地址和端口', () => {
    assert.deepEqual(buildServeCommand([OC], 4096), [OC, 'serve', '--hostname=127.0.0.1', '--port=4096']);
  });

  it('已经写了 serve，或者带了自己的参数：原样保留，顺序不变', () => {
    assert.deepEqual(buildServeCommand([OC, 'serve', '--log-level', 'debug'], 1), [OC, 'serve', '--hostname=127.0.0.1', '--port=1', '--log-level', 'debug']);
    assert.deepEqual(buildServeCommand([OC, '--config=file', 'serve', '-v=1'], 2), [OC, 'serve', '--hostname=127.0.0.1', '--port=2', '--config=file', '-v=1']);
  });

  it('监听地址、端口、跨域、局域网发现由驱动负责，写了就报错', () => {
    for (const bad of [['--hostname=0.0.0.0'], ['--port', '80'], ['--cors'], ['--mdns=true'], ['serve', '--cors=*']]) {
      assert.throws(() => buildServeCommand([OC, ...bad], 1), /由驱动负责/, JSON.stringify(bad));
    }
  });

  it('连到别的服务、或者登记成后台服务的参数不能写', () => {
    for (const bad of ['--standalone', '--server', '--service']) {
      assert.throws(() => buildServeCommand([OC, bad], 1), /会让 OpenCode 连到别的服务上/, bad);
    }
  });

  it('要的是本地 HTTP 服务：别的子命令报错', () => {
    assert.throws(() => buildServeCommand([OC, 'run', 'hello'], 1), /现在多了“run”/);
    assert.throws(() => buildServeCommand([OC, 'serve', 'serve'], 1), /两个 serve/);
    assert.throws(() => buildServeCommand([], 1), /command is empty/);
  });
});

describe('应答的解读', () => {
  const reply = (status: number, body: string, contentType = 'application/json'): HttpReply => ({ status, contentType, body });

  it('带上提供方自己的说法，但不带应答全文', () => {
    assert.equal(describeReply('新建会话', reply(404, '{"_tag":"SessionNotFoundError","message":"Session not found","secret":"nope"}')), '新建会话：OpenCode 服务返回 HTTP 404（SessionNotFoundError：Session not found）');
    assert.equal(describeReply('发送消息', reply(500, 'not json')), '发送消息：OpenCode 服务返回 HTTP 500');
    assert.equal(describeReply('发送消息', reply(409, '{"message":"busy"}')), '发送消息：OpenCode 服务返回 HTTP 409（busy）');
  });

  it('密码不对时说密码不对', () => {
    assert.equal(describeReply('读取服务信息', reply(401, '')), '读取服务信息：OpenCode 服务不认这个密码');
    assert.equal(describeReply('读取服务信息', reply(401, '{"_tag":"UnauthorizedError","message":"Authentication required"}')), '读取服务信息：OpenCode 服务不认这个密码（UnauthorizedError：Authentication required）');
  });

  it('提供方报的错：原话在前，类型和状态码跟在后面', () => {
    assert.equal(describeProviderError({ type: 'provider_error', message: 'HTTP 500', status: 500 }), 'HTTP 500（类型 provider_error，HTTP 500）');
    assert.equal(describeProviderError({ message: '断了' }), '断了');
    assert.equal(describeProviderError('oops'), 'OpenCode 报了一个错误，但没说明是什么');
  });

  it('分辨两代：第二代 /api/info 给 JSON，第一代 /global/health 给 JSON', () => {
    assert.deepEqual(generationFromProbes(reply(200, '{"version":"2.0.18","pid":7}'), null), { generation: 'v2', version: '2.0.18' });
    assert.deepEqual(generationFromProbes(reply(200, '<html>', 'text/html'), reply(200, '{"healthy":true,"version":"1.18.32"}')), { generation: 'v1', version: '1.18.32' });
    assert.equal(generationFromProbes(reply(200, '<html>', 'text/html'), null), null, '只有网页、没有别的：还说不准，继续等');
    assert.equal(generationFromProbes(reply(401, ''), reply(401, '')), null);
  });

  it('/api/info 的正文：不是这个形状就不认', () => {
    assert.deepEqual(parseServerInfo('{"version":"2.0.18","pid":2393556,"urls":["http://127.0.0.1:48771"],"paths":{"tmp":"/tmp/opencode"}}'), { version: '2.0.18', pid: 2393556 });
    assert.deepEqual(parseServerInfo('{"version":"2.0.18"}'), { version: '2.0.18', pid: null });
    assert.equal(parseServerInfo('{"healthy":true}'), null);
    assert.equal(parseServerInfo('<html></html>'), null);
  });
});

describe('权限', () => {
  const ask = (extra: Partial<PermissionAsk> = {}): PermissionAsk => ({
    requestId: 'per_1',
    sessionID: 'ses_1',
    action: 'shell',
    resources: ['npm test'],
    save: [],
    message: null,
    ...extra,
  });

  it('默认监督：命令、改文件、碰工作区之外都要来问，只作用于本会话', () => {
    const expected = [
      { action: 'shell', resource: '*', effect: 'ask' },
      { action: 'edit', resource: '*', effect: 'ask' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
    ];
    assert.deepEqual(permissionRulesFor(undefined), expected);
    assert.deepEqual(permissionRulesFor(null), expected);
    assert.deepEqual(permissionRulesFor('supervised'), expected);
    assert.deepEqual(permissionRulesFor('autoAcceptEdits'), expected, '改文件照样来问，由上层按模式替人放行并留痕');
    assert.deepEqual(permissionRulesFor('auto'), expected, '没有对得上的档，按最严的来');
  });

  it('完全访问只在线程明确选了它的时候才什么都不问', () => {
    assert.deepEqual(permissionRulesFor('fullAccess'), [{ action: '*', resource: '*', effect: 'allow' }]);
  });

  it('选项就是提供方自己的三个词；“总是允许”只在提供方说了会记住什么时候才给', () => {
    assert.deepEqual(permissionOptions(ask()), [
      { id: 'once', label: '允许这一次' },
      { id: 'reject', label: '拒绝' },
    ]);
    const withSave = permissionOptions(ask({ save: ['npm test'] }));
    assert.deepEqual(withSave.map((option) => option.id), ['once', 'always', 'reject']);
    assert.match(withSave[1]?.label ?? '', /OpenCode 会记住/);
    // 替人放行时取第一个“放行”：永远是“允许这一次”，不会替人记住任何东西。
    assert.equal(withSave.find((option) => OPTION_OUTCOMES[option.id] === 'allow')?.id, 'once');
    assert.deepEqual(OPTION_OUTCOMES, { once: 'allow', always: 'allow', reject: 'deny' });
  });

  it('类别只认得准的两类；改文件和外部目录的 resources 是路径', () => {
    assert.equal(permissionKind('edit'), 'fileEdit');
    assert.equal(permissionKind('shell'), 'command');
    assert.equal(permissionKind('external_directory'), undefined);
    assert.equal(permissionKind('some_mcp_tool'), undefined);
    assert.deepEqual(permissionPaths(ask({ action: 'edit', resources: ['/w/a.ts', '/w/b.ts'] })), ['/w/a.ts', '/w/b.ts']);
    assert.equal(permissionPaths(ask()), null, '命令的 resources 不拆成参数');
  });

  it('给人看的一行是提供方的原话；拒绝时总带上说明', () => {
    assert.equal(describePermission(ask()), 'shell：npm test');
    assert.equal(describePermission(ask({ resources: [], action: 'webfetch' })), 'webfetch');
    assert.equal(describePermission(ask({ message: '要联网' })), 'shell：npm test（要联网）');
    assert.match(declinedMessage(ask(), null), /用户拒绝了这次 shell 请求（npm test）。不要原样重试/);
    assert.match(declinedMessage(ask(), ' 换个办法 '), /并说明：“换个办法”/);
  });
});

describe('工具与用量', () => {
  it('工具结果的内容：文字原样取，文件只说出是什么', () => {
    assert.equal(
      textOfContent([
        { type: 'text', text: 'done' },
        { type: 'file', uri: 'file:///x.png', mime: 'image/png', name: 'x.png' },
        { type: 'file', uri: 'file:///y', mime: 'text/plain' },
      ]),
      'done\n[文件 x.png]\n[文件 text/plain]',
    );
    assert.equal(textOfContent('oops'), '');
  });

  it('工具调用的摘要：取最要紧的那个字段', () => {
    assert.equal(toolSummary('shell', { command: 'npm test', timeout: 5 }), 'npm test');
    assert.equal(toolSummary('edit', { filePath: '/w/a.ts', old: 'x' }), '/w/a.ts');
    assert.equal(toolSummary('glob', { pattern: '**/*.ts' }), '**/*.ts');
    assert.equal(toolSummary('custom', { a: 1 }), '{"a":1}');
    assert.equal(toolSummary('shell', '{"command":"ls"}'), 'ls', '输入是流水全文时先解开');
    assert.equal(toolSummary('read', 'plain text'), 'plain text');
    assert.equal(toolSummary('odd', undefined), 'odd');
  });

  it('用量：输入含缓存读写，输出含推理；缺的按 0 算，形状不对就不认', () => {
    assert.deepEqual(usageOf({ input: 120, output: 45, reasoning: 7, cache: { read: 300, write: 20 } }),
      { inputTokens: 440, outputTokens: 52, cachedTokens: 300, cacheWriteTokens: 20 });
    assert.deepEqual(usageOf({ input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }), { inputTokens: 10, outputTokens: 5 });
    assert.equal(usageOf({ input: 'many' }), null);
    assert.equal(usageOf(undefined), null);
  });
});
