/**
 * 配对链接（FR-RMT-04）：主机给出的链接是 `<地址>/#pair=<配对码>`。片段不会随请求发给任何服务器。
 *
 * 配对码等同于密码：读一次就从地址栏里去掉，不进会话存储，也不渲染到页面上——刷新之后要重新输入。
 * 手输的配对码在这里归一化，规则与服务端相同（忽略空白与连字符、大小写不敏感、O 当 0、I 与 L 当 1），
 * 另外先把全角字符换成半角。
 *
 * 本文件不依赖 React，可以直接用 node:test 测。相对路径 import 一律带扩展名。
 */

export const PAIR_KEY = 'pair';
/** 链接里的配对码：大写的字母数字，可能带着显示用的连字符。长度给宽一点，服务端换更长的码也不用改这里。 */
const CODE_IN_LINK = /^[0-9A-Za-z-]{4,40}$/;
/** 归一化之后发给服务端的样子。 */
const CODE = /^[0-9A-Z-]{4,40}$/;
/** 配对码是五位一组、用连字符分开显示的。 */
const GROUP = 5;

export function normalizePairingCode(typed: string): string {
  // 先把全角的数字与字母换成半角的：中文输入法在手机上常打出全角，服务端那边不认全角。
  return typed
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

export function validPairingCode(code: string): boolean {
  return CODE.test(code);
}

/** 配对码分两段显示，方便照着输入；归一化之后按五位一组插连字符。 */
export function formatPairingCode(code: string): string {
  const flat = normalizePairingCode(code);
  return flat.length <= GROUP ? flat : `${flat.slice(0, GROUP)}-${flat.slice(GROUP)}`;
}

/** 地址片段里带着的那个配对码（归一化之后的样子）；没有或格式不对就返回 null。 */
export function pairingCodeInHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw.startsWith(`${PAIR_KEY}=`)) return null;
  const value = raw.slice(PAIR_KEY.length + 1);
  return CODE_IN_LINK.test(value) ? normalizePairingCode(value) : null;
}

/** 这个地址是不是配对链接（带不带配对码都算）。 */
export function isPairingHash(hash: string): boolean {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  return raw === PAIR_KEY || raw.startsWith(`${PAIR_KEY}=`);
}

/**
 * 去掉地址里的配对码之后该用的片段：就是空（回到根路径）。
 * 地址里没有配对码时返回 null，表示不用改。
 */
export function scrubbedPairingHash(hash: string): string | null {
  if (pairingCodeInHash(hash) === null) return null;
  return '';
}

/**
 * 给这台设备起个默认名字，配对之后显示在主机的设备列表里。认不出就笼统地叫「这个浏览器」。
 * 名字是这台设备自报的，只用于给人看。
 */
const DEVICE_NAMES: readonly (readonly [RegExp, string, string])[] = [
  [/iPhone/i, 'iPhone 上的浏览器', 'Browser on iPhone'],
  [/iPad/i, 'iPad 上的浏览器', 'Browser on iPad'],
  [/Android/i, 'Android 设备上的浏览器', 'Browser on Android'],
  [/Macintosh|Mac OS X/i, 'Mac 上的浏览器', 'Browser on Mac'],
  [/Windows/i, 'Windows 电脑上的浏览器', 'Browser on a Windows PC'],
  [/Linux|X11/i, 'Linux 电脑上的浏览器', 'Browser on Linux'],
];

export function guessDeviceName(userAgent: string, locale: 'zh-CN' | 'en'): string {
  const match = DEVICE_NAMES.find(([pattern]) => pattern.test(userAgent));
  if (!match) return locale === 'zh-CN' ? '这个浏览器' : 'This browser';
  return locale === 'zh-CN' ? match[1] : match[2];
}
