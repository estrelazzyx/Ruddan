import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LINK_REJECTION_TEXT,
  PREVIEW_ISOLATION,
  PREVIEW_REASON_TEXT,
  checkImageUrl,
  checkLinkUrl,
  classifyPreview,
  mayExposeBridge,
  previewHeaders,
} from './untrusted.ts';
import type { LinkKind, LinkRejection } from './untrusted.ts';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const raw = (values: readonly number[]): Uint8Array => Uint8Array.from(values);

function rejected(url: string): LinkRejection {
  const verdict = checkLinkUrl(url);
  if (verdict.ok) assert.fail(`应当被拦下：${url}`);
  return verdict.reason;
}

function accepted(url: string, options?: Parameters<typeof checkLinkUrl>[1]): { url: string; kind: LinkKind } {
  const verdict = checkLinkUrl(url, options);
  assert.equal(verdict.ok, true, JSON.stringify(url));
  return verdict.ok ? { url: verdict.url, kind: verdict.kind } : { url: '', kind: 'relative' };
}

test('FR-SEC-02 能执行脚本、打开本机文件、把内容藏进地址的协议，拆开写也一样拦下', () => {
  const blocked = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    '\tjavascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'java\rscript:alert(1)',
    '&#106;avascript:alert(1)',
    '&#x6A;avascript:alert(1)',
    '&#0000106;avascript:alert(1)',
    'jav&#x09;ascript:alert(1)',
    'jav&#x0A;ascript:alert(1)',
    'javascript&colon;alert(1)',
    'javascript&#58;alert(1)',
    '&Tab;javascript:alert(1)',
    'javascript&#x3A;alert(1)',
    '\u0001javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'data:text/html,<b>x</b>',
    'about:blank',
    'blob:https://app.example/uuid',
    'view-source:https://app.example/',
  ];
  for (const url of blocked) assert.equal(rejected(url), 'script-scheme', JSON.stringify(url));
  assert.equal(rejected('file:///etc/passwd'), 'file-url');
  assert.equal(rejected('FILE:///etc/passwd'), 'file-url');
  assert.equal(rejected('filesystem:https://app.example/temporary/a'), 'file-url');
  // 带着控制字符的地址一律不当链接，不去推断浏览器会怎么解析它。
  assert.equal(rejected('jav\u0000ascript:alert(1)'), 'malformed');
  assert.equal(rejected('https://app.example/\u0007x'), 'malformed');
});

test('FR-SEC-02 不在放行清单里的协议、协议相对地址、带用户名密码的地址、坏地址都拦下', () => {
  assert.equal(rejected('marina:doSomething'), 'unknown-scheme');
  assert.equal(rejected('intent://x'), 'unknown-scheme');
  assert.equal(rejected('ws://x'), 'unknown-scheme');
  assert.equal(rejected('C:\\dir\\file'), 'unknown-scheme');
  for (const url of ['//evil.example/x', '\\\\evil.example\\x', '/\\evil.example', ' /\\/evil.example']) {
    assert.equal(rejected(url), 'protocol-relative', JSON.stringify(url));
  }
  // security-allow(plain-http): 测试用的地址，这里只判断地址的放行规则，不会真的发请求
  for (const url of ['https://github.com@evil.example/x', 'https://user:pw@example.com/', 'http://user@example.com']) {
    assert.equal(rejected(url), 'credentials', JSON.stringify(url));
  }
  for (const url of ['https://', 'http://[::1', `https://${'a'.repeat(9000)}`]) {
    assert.equal(rejected(url), 'malformed', JSON.stringify(url.slice(0, 40)));
  }
  assert.equal(rejected(123 as unknown as string), 'malformed');
  // 原因都有能直接显示的文字。
  for (const reason of Object.keys(LINK_REJECTION_TEXT) as LinkRejection[]) {
    assert.equal(LINK_REJECTION_TEXT[reason].zh.length > 0 && LINK_REJECTION_TEXT[reason].en.length > 0, true);
  }
});

test('FR-SEC-02 正常的地址放行，并按浏览器的方式规范化', () => {
  assert.deepEqual(accepted('https://example.com/a?b=1#d'), { url: 'https://example.com/a?b=1#d', kind: 'https' });
  // security-allow(plain-http): http 的地址作为链接放行是正常的；这里只做字符串判断，不发请求
  assert.deepEqual(accepted('HTTP://EXAMPLE.COM/'), { url: 'http://example.com/', kind: 'http' });
  assert.deepEqual(accepted('https://example.com/a b'), { url: 'https://example.com/a%20b', kind: 'https' });
  assert.deepEqual(accepted('https://example.com/?a=1&amp;b=2'), { url: 'https://example.com/?a=1&b=2', kind: 'https' });
  assert.deepEqual(accepted(' \thTtPs://example.com/x\n'), { url: 'https://example.com/x', kind: 'https' });
  assert.deepEqual(accepted('ht\ttps://example.com'), { url: 'https://example.com/', kind: 'https' });
  assert.deepEqual(accepted('mailto:a@b.example'), { url: 'mailto:a@b.example', kind: 'mailto' });
  assert.deepEqual(accepted('/threads/t1'), { url: '/threads/t1', kind: 'relative' });
  assert.deepEqual(accepted('./a/../b'), { url: './a/../b', kind: 'relative' });
  assert.deepEqual(accepted('docs/readme.md#install'), { url: 'docs/readme.md#install', kind: 'relative' });
  assert.deepEqual(accepted('#section'), { url: '#section', kind: 'fragment' });
  assert.deepEqual(accepted(''), { url: '', kind: 'relative' });
  // 相对地址里的反斜杠按斜杠处理。
  assert.deepEqual(accepted('docs\\a.md'), { url: 'docs/a.md', kind: 'relative' });
  assert.deepEqual(accepted(' /a\tb '), { url: '/ab', kind: 'relative' });
  // 非ASCII的主机名会按浏览器的规则转成 ASCII。
  const idn = accepted('https://例え.テスト/道');
  assert.equal(idn.kind, 'https');
  assert.equal(idn.url.startsWith('https://xn--'), true);
  // 实体只解一遍：这一串解完是「&#106;avascript:…」这几个字，不是协议，是站内的相对地址。
  assert.deepEqual(accepted('&amp;#106;avascript:alert(1)'), { url: '&#106;avascript:alert(1)', kind: 'relative' });
});

test('FR-SEC-02 调用方可以收紧，也可以放行别的协议；能执行脚本的协议写进放行清单也不放行', () => {
  assert.deepEqual(accepted('vscode://file/x', { extraSchemes: ['VSCode'] }), { url: 'vscode://file/x', kind: 'other' });
  assert.equal(rejected('javascript:alert(1)') === 'script-scheme', true);
  assert.equal(
    (() => {
      const verdict = checkLinkUrl('javascript:alert(1)', { extraSchemes: ['javascript', 'data', 'file'] });
      return verdict.ok === false && verdict.reason === 'script-scheme';
    })(),
    true,
  );
  const file = checkLinkUrl('file:///etc/passwd', { extraSchemes: ['file'] });
  assert.equal(file.ok === false && file.reason === 'file-url', true);
  // 智能体输出里的链接不该是站内相对地址：相对地址能指向应用自己的接口。
  assert.equal(
    (() => {
      const verdict = checkLinkUrl('/rpc?x=1', { allowRelative: false });
      return verdict.ok === false && verdict.reason === 'malformed';
    })(),
    true,
  );
  assert.equal(checkLinkUrl('#x', { allowFragment: false }).ok, false);
  assert.equal(checkLinkUrl('/x', { allowFragment: false }).ok, true);
});

test('FR-SEC-02 图片地址：位图的 data 地址放行，SVG、网页的 data 地址与邮件地址拦下', () => {
  assert.deepEqual(checkImageUrl('https://example.com/a.png'), { ok: true, url: 'https://example.com/a.png', kind: 'https' });
  // 智能体输出里的图片不该用站内相对地址。
  assert.equal(checkImageUrl('/rpc?x=1', { allowRelative: false }).ok, false);
  assert.deepEqual(checkImageUrl('data:image/png;base64,iVBORw0KGgo='), {
    ok: true,
    url: 'data:image/png;base64,iVBORw0KGgo=',
    kind: 'image-data',
  });
  for (const url of [
    'data:image/svg+xml;base64,PHN2Zy8+',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:image/png,<svg/>',
    'mailto:a@b.example',
    'javascript:alert(1)',
  ]) {
    const verdict = checkImageUrl(url);
    assert.equal(verdict.ok, false, url);
    if (!verdict.ok && url.startsWith('data:')) assert.equal(verdict.reason, 'data-url');
  }
});

const PNG = raw([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const JPEG = raw([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = bytes('GIF89a\u0000\u0000');
const WEBP = bytes('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ');
const BMP = raw([0x42, 0x4d, 0, 0, 0, 0]);

function preview(name: string, head?: Uint8Array): string {
  const verdict = classifyPreview({ name, head });
  return `${verdict.mode}/${verdict.reason}`;
}

test('FR-SEC-02 文本与源码按纯文本显示；内容是网页也不当网页渲染', () => {
  assert.equal(preview('README.md'), 'text/text-by-name');
  assert.equal(preview('src/app.tsx', bytes('export const x = 1;')), 'text/text-by-name');
  assert.equal(preview('deploy.ps1', bytes('Remove-Item x')), 'text/text-by-name');
  assert.equal(preview('run.sh', bytes('#!/bin/sh\nrm -rf build')), 'text/text-by-name');
  assert.equal(preview('x.bat'), 'text/text-by-name');
  assert.equal(preview('data.json', bytes('{"a":1}')), 'text/text-by-name');
  assert.equal(preview('.gitignore', bytes('node_modules\n')), 'text/text-by-name');
  // 名字说是文本、内容是网页：还是纯文本，给浏览器的类型也是纯文本。
  const disguised = classifyPreview({ name: 'notes.txt', head: bytes('<script>alert(1)</script>') });
  assert.equal(disguised.mode, 'text');
  assert.equal(disguised.contentType, 'text/plain; charset=utf-8');
  // 没有可识别的扩展名：看内容。
  assert.equal(preview('.env', bytes('A=1\n')), 'text/text-by-name');
  assert.equal(preview('Dockerfile', bytes('FROM node:24\n')), 'text/text-by-content');
  assert.equal(preview('LICENSE'), 'text/text-by-content');
  assert.equal(preview('a', bytes('x')), 'text/text-by-content');
  assert.equal(preview('中文 文件名.扩展名', bytes('你好')), 'text/text-by-content');
  // 末尾被截断的多字节序列不算二进制；很短的一段解不出合法的 UTF-8 就当二进制。
  assert.equal(preview('x.weird', new Uint8Array([...bytes('export const x = 1; // '), 0xf0, 0x9f])), 'text/text-by-content');
  assert.equal(preview('x.weird', new Uint8Array([0xf0, 0x9f])), 'download/binary');
  // 空字节、或者不是合法的 UTF-8：当二进制，只提供下载。
  assert.equal(preview('blob.bin', raw([1, 0, 2, 3])), 'download/binary');
  assert.equal(preview('utf16.weird', raw([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00])), 'download/binary');
  assert.equal(preview('bad.weird', raw([0xc3, 0x28])), 'download/binary');
  // 扩展名是文本、内容却不是文本：照样按纯文本给浏览器，不会当成别的东西渲染。
  assert.equal(preview('utf16.txt', raw([0xff, 0xfe, 0x61, 0x00])), 'text/text-by-name');
});

test('FR-SEC-02 图片按文件头核对：没核对过的、与扩展名不符的都不当图片显示', () => {
  assert.equal(preview('a.png', PNG), 'image/image-verified');
  assert.equal(classifyPreview({ name: 'a.PNG', head: PNG }).contentType, 'image/png');
  assert.equal(classifyPreview({ name: 'a.jpg', head: JPEG }).contentType, 'image/jpeg');
  assert.equal(classifyPreview({ name: 'a.gif', head: GIF }).contentType, 'image/gif');
  assert.equal(classifyPreview({ name: 'a.webp', head: WEBP }).contentType, 'image/webp');
  assert.equal(classifyPreview({ name: 'a.bmp', head: BMP }).contentType, 'image/bmp');
  // 扩展名是 jpg、内容是 png：按内容的类型给。
  assert.equal(classifyPreview({ name: 'photo.jpg', head: PNG }).contentType, 'image/png');
  // 没有扩展名，文件头是位图。
  assert.equal(preview('screenshot', PNG), 'image/image-verified');
  // 没给文件头：不核对就不当图片。
  assert.equal(preview('photo.png'), 'download/image-unverified');
  assert.equal(preview('photo.png', new Uint8Array(0)), 'download/image-unverified');
  // 扩展名是图片、内容不是：网页、脚本、随便什么文本都不预览。
  for (const head of [bytes('<html><script>alert(1)</script></html>'), bytes('<?xml version="1.0"?><svg onload="alert(1)"/>'), bytes('not an image')]) {
    assert.equal(preview('photo.png', head), 'download/content-mismatch');
  }
  // 只认出 位图 的文件头；SVG 的文件头认不出来，不会当成图片内联显示。
  // security-allow(plain-http): 这只是 SVG 文件内容里的命名空间字符串，用来证明它不会被当成图片
  assert.equal(preview('vector.png', bytes('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'download/content-mismatch');
});

test('FR-SEC-02 网页与矢量图放进隔离的框架；文档、压缩包只提供下载；打开就会执行的文件不预览', () => {
  assert.equal(preview('page.html', bytes('<script>alert(1)</script>')), 'sandboxed/html-sandboxed');
  assert.equal(classifyPreview({ name: 'page.html' }).contentType, 'text/html; charset=utf-8');
  assert.equal(preview('PAGE.HTM'), 'sandboxed/html-sandboxed');
  assert.equal(preview('page.xhtml'), 'sandboxed/html-sandboxed');
  assert.equal(preview('logo.svg'), 'sandboxed/html-sandboxed');
  assert.equal(classifyPreview({ name: 'logo.svg' }).contentType, 'image/svg+xml');
  // 结尾的点和空格不算数，取的是真正的扩展名。
  assert.equal(preview('报告.html.'), 'sandboxed/html-sandboxed');
  assert.equal(preview('报告.html '), 'sandboxed/html-sandboxed');
  assert.equal(preview('docs\\page.html'), 'sandboxed/html-sandboxed');
  // 最后一个扩展名说了算。
  assert.equal(preview('x.png.html', PNG), 'sandboxed/html-sandboxed');
  assert.equal(preview('x.html.png', PNG), 'image/image-verified');

  for (const name of ['report.pdf', 'data.xlsx', 'slides.pptx', 'book.epub']) assert.equal(preview(name), 'download/document');
  for (const name of ['bundle.zip', 'node_modules/x/pkg.tar.gz', 'release.7z', 'app.jar', 'dist.whl']) {
    assert.equal(preview(name), 'download/archive');
  }
  for (const name of ['setup.exe', 'lib.dll', 'lib.so', 'lib.dylib', 'tool.msi', 'pkg.deb', 'Install.pkg', 'x.dmg', 'x.app', 'run.command', 'link.lnk', 'x.hta', 'x.class', 'driver.sys']) {
    assert.equal(preview(name, PNG), 'blocked/executable', name);
  }
  assert.equal(preview('saved.mhtml'), 'blocked/page-archive');
  assert.equal(preview('page.mht'), 'blocked/page-archive');
  // 名字不是字符串也不崩。
  assert.equal(classifyPreview({ name: 123 as unknown as string, head: bytes('x') }).mode, 'text');
  for (const reason of Object.keys(PREVIEW_REASON_TEXT) as (keyof typeof PREVIEW_REASON_TEXT)[]) {
    assert.equal(PREVIEW_REASON_TEXT[reason].zh.length > 0 && PREVIEW_REASON_TEXT[reason].en.length > 0, true);
  }
});

test('FR-SEC-02 隔离要求：不带任何令牌的 sandbox、整体当沙箱的 CSP、不让浏览器猜类型', () => {
  assert.equal(PREVIEW_ISOLATION.sandbox, '');
  // sandbox 属性与 CSP 的 sandbox 指令都不带任何令牌。
  for (const token of PREVIEW_ISOLATION.forbiddenSandboxTokens) {
    assert.equal(PREVIEW_ISOLATION.sandbox.includes(token), false, token);
  }
  assert.equal(/(?:^|;)\s*sandbox\s*(?:;|$)/.test(PREVIEW_ISOLATION.csp), true);
  assert.equal(PREVIEW_ISOLATION.contentTypeOptions, 'nosniff');
  assert.equal(PREVIEW_ISOLATION.credentials, 'omit');
  assert.equal(PREVIEW_ISOLATION.csp.startsWith("default-src 'none'; sandbox;"), true);
  // 不加载任何外部资源。
  assert.equal(/src\s+(?!'none'|data:|'unsafe-inline')/.test(PREVIEW_ISOLATION.csp), false);
  assert.equal(PREVIEW_ISOLATION.csp.includes('https:'), false);
  assert.equal(PREVIEW_ISOLATION.csp.includes("'self'"), false);

  const text = previewHeaders(classifyPreview({ name: 'a.ts' }));
  assert.equal(text['Content-Type'], 'text/plain; charset=utf-8');
  assert.equal(text['Content-Disposition'], 'inline');
  assert.equal(text['X-Content-Type-Options'], 'nosniff');
  assert.equal(text['Referrer-Policy'], 'no-referrer');
  const image = previewHeaders(classifyPreview({ name: 'a.png', head: PNG }));
  assert.equal(image['Content-Type'], 'image/png');
  assert.equal(image['X-Content-Type-Options'], 'nosniff');
  assert.equal(image['Content-Disposition'], 'inline');
  const page = previewHeaders(classifyPreview({ name: 'a.html' }));
  assert.equal(page['Content-Security-Policy'], PREVIEW_ISOLATION.csp);
  assert.equal(page['Content-Type'], 'text/html; charset=utf-8');
  // 下载的与不预览的：都当附件，类型不看文件自己声明的。
  for (const verdict of [classifyPreview({ name: 'a.pdf' }), classifyPreview({ name: 'a.exe' }), classifyPreview({ name: 'a.png' })]) {
    const headers = previewHeaders(verdict);
    assert.equal(headers['Content-Type'], 'application/octet-stream');
    assert.equal(headers['Content-Disposition'], 'attachment');
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  }
});

test('FR-SEC-02 桌面桥接只交给应用自己的主框架', () => {
  const appOrigin = 'https://app.example';
  assert.equal(mayExposeBridge({ isMainFrame: true, origin: appOrigin }, appOrigin), true);
  assert.equal(mayExposeBridge({ isMainFrame: true, origin: appOrigin, sandboxTokens: [] }, appOrigin), true);
  // 子框架、带 sandbox 的框架（隔离的预览是匿名源）、别的源、拿不到源：都不给。
  assert.equal(mayExposeBridge({ isMainFrame: false, origin: appOrigin }, appOrigin), false);
  assert.equal(mayExposeBridge({ isMainFrame: true, origin: appOrigin, sandboxTokens: ['allow-scripts'] }, appOrigin), false);
  assert.equal(mayExposeBridge({ isMainFrame: true, origin: 'null' }, appOrigin), false);
  assert.equal(mayExposeBridge({ isMainFrame: true, origin: null }, appOrigin), false);
  assert.equal(mayExposeBridge({ isMainFrame: true, origin: 'https://app.example.evil.example' }, appOrigin), false);
  // 协议不同也是不同的源。
  // security-allow(plain-http): 测试用的源，断言它拿不到桥接，不发任何请求
  assert.equal(mayExposeBridge({ isMainFrame: true, origin: 'http://app.example' }, appOrigin), false);
  // 应用自己的源写得不完整时不放行。
  assert.equal(mayExposeBridge({ isMainFrame: true, origin: 'https://app.example/path' }, appOrigin), false);
});
