/**
 * 不可信内容的边界（FR-SEC-02）。
 *
 * 智能体输出、渲染出来的 Markdown、HTML 预览、文件预览一律当作不可信内容：
 * 不得在应用的源里执行脚本，不得触达桌面桥接或服务端接口。这里给出它们进界面前要过的三条规则：
 * - 链接地址能不能放（checkLinkUrl、checkImageUrl）。
 * - 文件该怎么预览（classifyPreview）：文本、图片、隔离的框架、只能下载、不预览。
 * - HTML 预览与桥接要隔到什么程度（PREVIEW_ISOLATION、previewHeaders、mayExposeBridge）。
 *
 * 纯函数，不依赖 Node 的模块，浏览器里也能直接用（子路径 `@marina/security-core/untrusted`）。
 * 这里是兜底，不替代渲染库自带的过滤，也不替代在单独的源上提供预览：两边都要过。
 * 判断时按浏览器的方式先把地址规范化（去掉制表符、换行、两端的控制字符，解开 HTML 实体），
 * 否则 `java\tscript:`、`&#106;avascript:` 这类拆开写的地址会绕过去。
 */

// ---------------------------------------------------------------------------
// 链接地址
// ---------------------------------------------------------------------------

export type LinkKind = 'http' | 'https' | 'mailto' | 'other' | 'relative' | 'fragment' | 'image-data';

export type LinkRejection =
  | 'script-scheme'
  | 'data-url'
  | 'file-url'
  | 'unknown-scheme'
  | 'protocol-relative'
  | 'credentials'
  | 'malformed';

export type LinkVerdict = { ok: true; url: string; kind: LinkKind } | { ok: false; reason: LinkRejection; detail: string };

export interface LinkOptions {
  /** 额外放行的协议，小写。能执行脚本或打开本机文件的协议写在这里也不放行。 */
  extraSchemes?: readonly string[];
  /** 放行站内相对地址，默认放行。 */
  allowRelative?: boolean;
  /** 放行只有锚点的地址（`#一节`），默认放行。 */
  allowFragment?: boolean;
}

/** 地址再长就不处理了，免得拿超长输入来耗时间。 */
const MAX_URL_LENGTH = 8192;

/** 浏览器解析地址时会去掉的字符：制表符、回车、换行。 */
const IGNORED = /[\t\n\r]/g;
/** 地址两端的 C0 控制字符与空格，浏览器也会去掉。 */
const EDGE = /^[\u0000-\u0020]+|[\u0000-\u0020]+$/g;
/** 去掉上面两类之后还留着控制字符的地址，一律不当链接。 */
const CONTROL = /[\u0000-\u001f\u007f]/;
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

/** 能执行脚本、伪造界面，或者把内容藏进地址本身的协议。 */
const SCRIPT_SCHEMES = new Set([
  'javascript',
  'vbscript',
  'livescript',
  'mocha',
  'data',
  'blob',
  'about',
  'view-source',
  'jar',
  'mhtml',
  'ms-its',
  'resource',
  'chrome',
  'wyciwyg',
]);
/** 会打开本机文件的协议。 */
const FILE_SCHEMES = new Set(['file', 'filesystem']);

/** 只在拆写地址时用得上的具名实体；其余的具名实体不影响判断，原样保留。 */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  colon: ':',
  semi: ';',
  sol: '/',
  bsol: '\\',
  num: '#',
  quest: '?',
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  Tab: '\t',
  NewLine: '\n',
  lpar: '(',
  rpar: ')',
  period: '.',
  comma: ',',
  commat: '@',
  percnt: '%',
  plus: '+',
  minus: '-',
  equals: '=',
  lowbar: '_',
  excl: '!',
  ast: '*',
  verbar: '|',
};
const ENTITY = /&(?:#[xX]([0-9a-fA-F]{1,6});|#([0-9]{1,7});|([a-zA-Z][a-zA-Z0-9]{1,31});)/g;

function codePoint(value: number): string {
  // 与 HTML 的规则一致：越界的、代理区的、空字符都换成替换字符。
  if (!Number.isFinite(value) || value > 0x10ffff || value < 0 || (value >= 0xd800 && value <= 0xdfff)) return '\ufffd';
  return value === 0 ? '\ufffd' : String.fromCodePoint(value);
}

/**
 * 按 HTML 属性值的方式解开实体，只走一遍：`&amp;#106;` 解开是 `&#106;` 这几个字，不会被再解一次。
 * Markdown 渲染器交给 href 的就是这种解过一次的值。
 */
function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(ENTITY, (whole, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
    if (hex !== undefined) return codePoint(Number.parseInt(hex, 16));
    if (decimal !== undefined) return codePoint(Number.parseInt(decimal, 10));
    return name !== undefined && Object.hasOwn(NAMED_ENTITIES, name) ? (NAMED_ENTITIES[name] ?? whole) : whole;
  });
}

function normalise(raw: string): string {
  return decodeEntities(raw).replace(IGNORED, '').replace(EDGE, '');
}
function rejectLink(reason: LinkRejection, detail: string): LinkVerdict {
  return { ok: false, reason, detail };
}

/** 把相对地址里的反斜杠当斜杠：浏览器就是这样处理的，所以 `\evil.example` 与 `//evil.example` 是一回事。 */
function asForwardSlashes(url: string): string {
  return url.replace(/\\/g, '/');
}

/**
 * 这个地址能不能放进链接。能放时返回规范化之后的地址与种类；不能放时返回原因。
 * 只认 http、https、mailto 与站内相对地址。
 */
export function checkLinkUrl(raw: string, options: LinkOptions = {}): LinkVerdict {
  if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH) return rejectLink('malformed', '地址不是字符串，或者太长');
  const url = normalise(raw);
  if (url.length === 0) return { ok: true, url: '', kind: 'relative' };
  const match = SCHEME.exec(url);
  if (match === null) {
    // 没有协议，是相对地址。
    const forward = asForwardSlashes(url);
    if (forward.startsWith('//')) return rejectLink('protocol-relative', '以两个斜杠开头的地址会离开本站，而且看不出用的什么协议');
    if (CONTROL.test(forward)) return rejectLink('malformed', '地址里有控制字符');
    if (options.allowRelative === false) return rejectLink('malformed', '这里只放行带协议的绝对地址');
    if (forward.startsWith('#')) {
      if (options.allowFragment === false) return rejectLink('malformed', '这里只放行带路径的地址');
      return { ok: true, url: forward, kind: 'fragment' };
    }
    return { ok: true, url: forward, kind: 'relative' };
  }

  const scheme = (match[1] ?? '').toLowerCase();
  const extra = new Set((options.extraSchemes ?? []).map((name) => name.trim().toLowerCase()));
  const dangerous = SCRIPT_SCHEMES.has(scheme) || FILE_SCHEMES.has(scheme);
  if (dangerous) {
    if (SCRIPT_SCHEMES.has(scheme)) return rejectLink('script-scheme', `协议 ${scheme}: 能执行脚本或伪造界面`);
    return rejectLink('file-url', `协议 ${scheme}: 会打开本机文件`);
  }
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto' && !extra.has(scheme)) {
    return rejectLink('unknown-scheme', `协议 ${scheme}: 不在放行清单里`);
  }
  if (CONTROL.test(url)) return rejectLink('malformed', '地址里有控制字符');

  if (scheme === 'http' || scheme === 'https') {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return rejectLink('malformed', '地址解析不了');
    }
    // `https://某站@另一个站/` 看着像指向某站，实际去的是另一个站。
    if (parsed.username !== '' || parsed.password !== '') {
      return rejectLink('credentials', '地址里带着用户名或密码，常用来伪装成别的网站');
    }
    return { ok: true, url: parsed.href, kind: scheme };
  }
  if (scheme === 'mailto') {
    try {
      return { ok: true, url: new URL(url).href, kind: 'mailto' };
    } catch {
      return rejectLink('malformed', '邮件地址解析不了');
    }
  }
  return { ok: true, url, kind: 'other' };
}

/** 只放行位图的 data 地址。SVG 能带脚本，不在这里放行。 */
const RASTER_DATA = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=]*$/;

/**
 * 这个地址能不能放进图片。规则与链接相同，另外放行位图的 data 地址；
 * 邮件地址不能当图片，SVG 与网页的 data 地址一律拒绝。
 */
export function checkImageUrl(raw: string, options: LinkOptions = {}): LinkVerdict {
  const verdict = checkLinkUrl(raw, options);
  if (verdict.ok) return verdict.kind === 'mailto' ? rejectLink('malformed', '邮件地址不能当图片') : verdict;
  if (typeof raw === 'string' && /^data:/i.test(normalise(raw))) {
    const url = normalise(raw);
    if (RASTER_DATA.test(url)) return { ok: true, url, kind: 'image-data' };
    return rejectLink('data-url', '图片只放行位图的 data 地址');
  }
  return verdict;
}

export const LINK_REJECTION_TEXT: Record<LinkRejection, { readonly zh: string; readonly en: string }> = {
  'script-scheme': { zh: '这个链接会执行脚本，已拦下', en: 'This link would run a script and was blocked' },
  'data-url': { zh: '这个图片地址不被允许', en: 'This image address is not allowed' },
  'file-url': { zh: '这个链接指向本机文件，已拦下', en: 'This link points at a local file and was blocked' },
  'unknown-scheme': { zh: '这个链接用的协议不被允许', en: 'This link uses a scheme that is not allowed' },
  'protocol-relative': { zh: '这个链接不带协议，看不出要去哪台主机', en: 'This link has no scheme, so its host is unclear' },
  credentials: { zh: '这个链接里带着用户名或密码，可能是伪装的网站', en: 'This link carries a user name or password and may be a disguised site' },
  malformed: { zh: '这不是一个有效的链接', en: 'This is not a valid link' },
};

// ---------------------------------------------------------------------------
// 文件预览
// ---------------------------------------------------------------------------

/**
 * 预览的方式：
 * - text：当纯文本显示（源码也在内），一律按 `text/plain` 给浏览器。
 * - image：当图片显示，只认核对过文件头的位图。
 * - sandboxed：放进隔离的框架里显示（网页、SVG），要求见 PREVIEW_ISOLATION。
 * - download：不预览，只作为附件下载。
 * - blocked：不预览。是打开就会执行的东西，界面上要提示，由用户决定要不要另存。
 */
export type PreviewMode = 'text' | 'image' | 'sandboxed' | 'download' | 'blocked';

export type PreviewReason =
  | 'text-by-name'
  | 'text-by-content'
  | 'image-verified'
  | 'image-unverified'
  | 'content-mismatch'
  | 'html-sandboxed'
  | 'page-archive'
  | 'document'
  | 'archive'
  | 'executable'
  | 'binary';

export interface PreviewInput {
  /** 文件名或相对路径。 */
  name: string;
  /** 文件开头的若干字节，至少 16 个。给了就按内容核对；要当图片显示必须给。 */
  head?: Uint8Array;
}

export interface PreviewVerdict {
  mode: PreviewMode;
  /** 给浏览器的 Content-Type。除了 image 与 sandboxed，都是固定的，不看文件自己声明的类型。 */
  contentType: string;
  reason: PreviewReason;
}

const TEXT_PLAIN = 'text/plain; charset=utf-8';
const OCTET_STREAM = 'application/octet-stream';

/** 按扩展名当纯文本显示的。源码都在这里：看源码是安全的，执行才不安全。 */
const TEXT_EXTENSIONS = new Set([
  'txt', 'text', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'org', 'tex', 'bib',
  'json', 'jsonc', 'jsonl', 'json5', 'ndjson', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'config', 'env', 'properties',
  'editorconfig', 'gitignore', 'gitattributes', 'npmrc', 'nvmrc', 'prettierrc', 'eslintrc', 'babelrc', 'lock', 'sum', 'mod',
  'xml', 'plist', 'proto', 'thrift', 'graphql', 'gql', 'sql', 'diff', 'patch', 'pem', 'crt', 'key', 'cer', 'pub',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'm', 'mm', 'cs', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'clj', 'cljs', 'ex', 'exs', 'erl', 'hrl', 'hs', 'ml', 'mli', 'fs', 'fsx', 'vb',
  'py', 'pyi', 'pyx', 'rb', 'rake', 'php', 'pl', 'pm', 'lua', 'r', 'jl', 'nim', 'zig', 'v', 'd', 'pas', 'pp', 'asm', 's', 'wat',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'astro', 'vue', 'svelte', 'css', 'scss', 'sass', 'less', 'styl', 'postcss', 'pug', 'haml', 'jade', 'hbs', 'handlebars', 'ejs', 'liquid', 'twig', 'nj', 'njk',
  'sh', 'bash', 'zsh', 'fish', 'ksh', 'ps1', 'psm1', 'psd1', 'ps1xml', 'bat', 'cmd', 'vbs', 'awk', 'sed', 'tcl', 'vim', 'el', 'lisp', 'em', 'emacs',
  'dockerfile', 'makefile', 'cmake', 'mk', 'gradle', 'groovy', 'sbt', 'bazel', 'bzl', 'nix', 'tf', 'tfvars', 'hcl', 'pipeline', 'jenkinsfile',
]);
/** 位图的扩展名。 */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'cur']);
/** 网页与矢量图：放进隔离的框架里显示。 */
const PAGE_EXTENSIONS = new Set(['html', 'htm', 'xhtml', 'xht', 'svg']);
/** 存成一个文件的整个网页，带着脚本，不预览。 */
const PAGE_ARCHIVE_EXTENSIONS = new Set(['mht', 'mhtml']);
/** 文档：可能带宏，只提供下载。 */
const DOCUMENT_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'dot', 'dotx', 'xls', 'xlsx', 'xlsm', 'xlsb', 'ppt', 'pptx', 'pps', 'ppsx', 'odt', 'ods', 'odp', 'rtf', 'epub', 'mobi', 'pages', 'numbers', 'key', 'one', 'vsd', 'vsdx',
]);
/** 压缩包与软件包：只提供下载。 */
const ARCHIVE_EXTENSIONS = new Set([
  'zip', 'zipx', 'tar', 'gz', 'tgz', 'bz2', 'tbz', 'xz', 'txz', 'zst', 'tzst', 'lz', 'lzma', '7z', 'rar', 'cab', 'iso', 'img', 'jar', 'war', 'ear', 'whl', 'gem', 'apk', 'aab', 'ipa', 'xpi', 'crx',
]);
/** 打开就会执行的东西：不预览。 */
const EXECUTABLE_EXTENSIONS = new Set([
  'exe', 'dll', 'so', 'dylib', 'msi', 'msix', 'appx', 'appinstaller', 'application', 'deb', 'rpm', 'pkg', 'dmg', 'app', 'scr', 'com', 'pif', 'cpl', 'hta', 'msc', 'jse', 'vbe', 'ws', 'wsf', 'wsh', 'gadget', 'scf', 'lnk', 'url', 'reg', 'inf', 'run', 'sys', 'ko', 'class', 'msh', 'msh1', 'msh2', 'mshxml', 'msh1xml', 'msh2xml', 'command',
]);

function download(contentType: string, reason: PreviewReason): PreviewVerdict {
  return { mode: 'download', contentType, reason };
}

/** 取扩展名：小写，去掉结尾的点和空格（`报告.html.` 与 `报告.html ` 都算网页）。没有扩展名时是空字符串。 */
function extensionOf(name: string): string {
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1).replace(/[. ]+$/, '');
  const dot = base.lastIndexOf('.');
  return dot < 0 ? '' : base.slice(dot + 1).toLowerCase();
}

function ascii(bytes: Uint8Array, at: number, text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[at + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

const IMAGE_MAGICS: readonly { readonly type: string; readonly matches: (bytes: Uint8Array) => boolean }[] = [
  {
    type: 'image/png',
    matches: (b) =>
      b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  },
  { type: 'image/jpeg', matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'image/gif', matches: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61 },
  { type: 'image/webp', matches: (b) => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP') },
  { type: 'image/bmp', matches: (b) => b[0] === 0x42 && b[1] === 0x4d },
  { type: 'image/x-icon', matches: (b) => b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00 },
  { type: 'image/avif', matches: (b) => ascii(b, 4, 'ftyp') && (ascii(b, 8, 'avif') || ascii(b, 8, 'avis')) },
];

/** 按文件头认位图；认不出返回 null。 */
function sniffImage(head: Uint8Array): string | null {
  for (const magic of IMAGE_MAGICS) {
    if (magic.matches(head)) return magic.type;
  }
  return null;
}

/** 看着像不像文本：没有空字节，而且是合法的 UTF-8。开头一段被截断的多字节序列不算二进制。 */
function looksLikeText(head: Uint8Array): boolean {
  if (head.byteLength === 0) return true;
  for (const byte of head) {
    if (byte === 0) return false;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    decoder.decode(head);
    return true;
  } catch {
    // 不是合法的 UTF-8：可能只是末尾被截断的多字节序列，去掉几个字节再试。
  }
  // 只有开头一段够长时才认「末尾被截断」这种解释；很短的一段解不出合法的 UTF-8 就当二进制。
  for (let trim = 1; head.byteLength - trim >= 4; trim += 1) {
    try {
      decoder.decode(head.subarray(0, head.byteLength - trim));
      return true;
    } catch {
      // 还是解不出来，继续去掉一个字节。
    }
  }
  return false;
}

/**
 * 一个文件该怎么预览。拿不准时往严的这边落：
 * 扩展名与内容不符的、没有文件头可核对的、认不出的二进制，都不预览。
 */
export function classifyPreview(input: PreviewInput): PreviewVerdict {
  const name = typeof input.name === 'string' ? input.name : '';
  const extension = extensionOf(name);
  const head = input.head ?? new Uint8Array(0);

  if (PAGE_ARCHIVE_EXTENSIONS.has(extension)) return { mode: 'blocked', contentType: OCTET_STREAM, reason: 'page-archive' };
  if (EXECUTABLE_EXTENSIONS.has(extension)) return { mode: 'blocked', contentType: OCTET_STREAM, reason: 'executable' };
  if (PAGE_EXTENSIONS.has(extension)) {
    return {
      mode: 'sandboxed',
      contentType: extension === 'svg' ? 'image/svg+xml' : 'text/html; charset=utf-8',
      reason: 'html-sandboxed',
    };
  }
  if (DOCUMENT_EXTENSIONS.has(extension)) return download(OCTET_STREAM, 'document');
  if (ARCHIVE_EXTENSIONS.has(extension)) return download(OCTET_STREAM, 'archive');

  const image = sniffImage(head);
  if (IMAGE_EXTENSIONS.has(extension)) {
    // 扩展名说是图片：必须拿文件头核对过才算，核对不上就不预览。
    if (head.byteLength === 0) return download(OCTET_STREAM, 'image-unverified');
    if (image === null) return download(OCTET_STREAM, 'content-mismatch');
    return { mode: 'image', contentType: image, reason: 'image-verified' };
  }
  // 没有扩展名，或扩展名认不出：文件头是位图就当图片，否则看是不是文本。
  if (image !== null) return { mode: 'image', contentType: image, reason: 'image-verified' };
  if (TEXT_EXTENSIONS.has(extension)) return { mode: 'text', contentType: TEXT_PLAIN, reason: 'text-by-name' };
  if (looksLikeText(head)) return { mode: 'text', contentType: TEXT_PLAIN, reason: 'text-by-content' };
  return download(OCTET_STREAM, 'binary');
}

export const PREVIEW_REASON_TEXT: Record<PreviewReason, { readonly zh: string; readonly en: string }> = {
  'text-by-name': { zh: '按纯文本显示', en: 'Shown as plain text' },
  'text-by-content': { zh: '内容是文本，按纯文本显示', en: 'The content is text; shown as plain text' },
  'image-verified': { zh: '文件头与图片类型相符', en: 'The file header matches an image type' },
  'image-unverified': { zh: '没有核对文件头，不当作图片显示', en: 'The file header was not checked, so it is not shown as an image' },
  'content-mismatch': { zh: '内容与扩展名不符，不预览', en: 'The content does not match its extension; not previewed' },
  'html-sandboxed': { zh: '网页或矢量图，在隔离的框架里显示', en: 'A web page or vector image, shown in an isolated frame' },
  'page-archive': { zh: '存成一个文件的网页可能带脚本，不预览', en: 'A saved web page may carry scripts; not previewed' },
  document: { zh: '文档类文件只提供下载', en: 'Documents are offered for download only' },
  archive: { zh: '压缩包只提供下载', en: 'Archives are offered for download only' },
  executable: { zh: '这是打开就会执行的文件，不预览', en: 'This file runs when opened; it is not previewed' },
  binary: { zh: '二进制内容只提供下载', en: 'Binary content is offered for download only' },
};

// ---------------------------------------------------------------------------
// 隔离要求
// ---------------------------------------------------------------------------

/**
 * 显示不可信的网页（以及直接打开任何预览）时必须满足的条件。
 *
 * - `sandbox` 一个令牌都不许加。`allow-scripts` 会让不可信内容执行脚本；`allow-same-origin` 会让它拿到应用的源，
 *   两个一起加等于没有沙箱，它能触到桌面桥接与服务端接口。`allow-top-navigation`、`allow-forms`、`allow-popups`
 *   也都会让它对外发请求或把应用带到别处。
 * - 更稳妥的做法是把预览放在与应用不同的源上；做不到时，上面的 sandbox 与 CSP 是底线。
 */
export const PREVIEW_ISOLATION = {
  /** iframe 的 sandbox 属性的取值：空字符串。 */
  sandbox: '',
  /** 出现在 sandbox 里就不安全的令牌。 */
  forbiddenSandboxTokens: ['allow-scripts', 'allow-same-origin', 'allow-top-navigation', 'allow-forms', 'allow-popups', 'allow-modals', 'allow-downloads'],
  /** 给预览内容的 Content-Security-Policy：整体当成沙箱，不加载任何外部资源，不提交表单。 */
  csp: "default-src 'none'; sandbox; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src data:; form-action 'none'; base-uri 'none'",
  /** 不让浏览器猜类型：说是纯文本就按纯文本处理。 */
  contentTypeOptions: 'nosniff',
  referrerPolicy: 'no-referrer',
  /** 取预览内容时不带应用的凭据。 */
  credentials: 'omit',
} as const;

/** 直接打开或下载一个预览时要带的响应头。类型不看文件自己声明的，一律按这里的判定给。 */
export function previewHeaders(verdict: PreviewVerdict): Record<string, string> {
  const base: Record<string, string> = {
    'X-Content-Type-Options': PREVIEW_ISOLATION.contentTypeOptions,
    'Referrer-Policy': PREVIEW_ISOLATION.referrerPolicy,
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };
  if (verdict.mode === 'text' || verdict.mode === 'image') {
    return { ...base, 'Content-Type': verdict.contentType, 'Content-Disposition': 'inline' };
  }
  if (verdict.mode === 'sandboxed') {
    return {
      ...base,
      'Content-Type': verdict.contentType,
      'Content-Disposition': 'inline',
      'Content-Security-Policy': PREVIEW_ISOLATION.csp,
    };
  }
  return { ...base, 'Content-Type': OCTET_STREAM, 'Content-Disposition': 'attachment' };
}

export interface BridgeFrame {
  /** 是不是应用自己的主框架。 */
  isMainFrame: boolean;
  /** 这个框架的源；拿不到时是 null。 */
  origin: string | null;
  /** 框架上 sandbox 属性的令牌；没有 sandbox 时是空数组。 */
  sandboxTokens?: readonly string[];
}

/**
 * 能不能把桌面桥接交给这个框架。只有应用自己的主框架、不带任何 sandbox 令牌、来源与应用的源完全一致时才行。
 * 预览（隔离的框架是匿名源）从构造上就够不到桥接。
 */
export function mayExposeBridge(frame: BridgeFrame, appOrigin: string): boolean {
  if (!frame.isMainFrame) return false;
  if ((frame.sandboxTokens ?? []).length > 0) return false;
  return frame.origin !== null && frame.origin === appOrigin;
}
