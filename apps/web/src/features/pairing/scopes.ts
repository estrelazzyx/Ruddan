/**
 * 「共享与访问」页的纯逻辑：角色预设、要授予哪些作用域、配对链接与访客链接怎么拼。
 * 不依赖 React 与 DOM，可以用 `node --test` 跑测试。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { DeviceRole, Scope } from '../../lib/transport.ts';

/** 三个角色各自的作用域预设（FR-RMT-19），与服务端远程鉴权包里的预设逐项相同。 */
export const ROLE_PRESETS: Readonly<Record<DeviceRole, readonly Scope[]>> = {
  viewer: ['env:read', 'thread:read'],
  responder: ['env:read', 'thread:read', 'thread:write'],
  controller: ['env:read', 'provider:read', 'thread:read', 'thread:write', 'terminal:operate'],
};

/** 不在任何角色预设里、要在配对时单独勾选的作用域。管理类权限不随“能操作智能体”一起送出去。 */
export const EXTRA_SCOPES: readonly Scope[] = ['settings:write', 'session:manage', 'guest:create', 'relay:configure'];

/** 配对时要授予的作用域：角色的预设加上单独勾选的几项，去重。 */
export function scopesFor(role: DeviceRole, extras: readonly Scope[]): Scope[] {
  return [...new Set([...ROLE_PRESETS[role], ...extras])];
}

/** 换一个角色：预设部分换成新角色的，单独勾选的那几项留着。 */
export function extrasOf(scopes: readonly Scope[]): Scope[] {
  const inPresets = new Set<Scope>(Object.values(ROLE_PRESETS).flat());
  return scopes.filter((scope) => !inPresets.has(scope));
}

/** 这组作用域正好是哪个角色的预设；与哪个都对不上时返回 null（界面上显示为“自定义”）。 */
export function roleOfScopes(scopes: readonly Scope[]): DeviceRole | null {
  const wanted = [...scopes].sort().join(' ');
  return (Object.keys(ROLE_PRESETS) as DeviceRole[]).find((role) => [...ROLE_PRESETS[role]].sort().join(' ') === wanted) ?? null;
}

/** 配对码分两段显示，方便照着输入。服务端对手输的大小写、连字符和空格都不敏感。 */
export function formatCode(code: string): string {
  const flat = code.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  return flat.length === 10 ? `${flat.slice(0, 5)}-${flat.slice(5)}` : code;
}

// security-allow(public-bind): 正则只是在判断一个地址是不是“只有本机能用”，这里不监听任何地址
const LOOPBACK = /^(localhost|::1|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)$/;

/** 这个地址是不是只有本机能用：回环地址，或浏览器在“监听所有地址”的宿主上显示的那个全零地址。 */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.test(hostname.trim().toLowerCase().replace(/^\[|\]$/g, ''));
}

/**
 * 起始地址：只认 http 与 https 的绝对地址，不带用户名密码。
 * 配对链接和访客链接都以它开头；认不出来时返回 null，界面上如实说“还不知道别的设备用什么地址能连上来”。
 */
export function parseBase(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  url.hash = '';
  url.search = '';
  return url;
}

/**
 * 配对链接（FR-RMT-04）：配对码只放在片段（# 之后）里。片段不会随请求发给任何服务器，也不进访问日志。
 * 起始地址不合法时返回 null。
 */
export function pairingLink(baseUrl: string, code: string): string | null {
  const base = parseBase(baseUrl);
  if (!base || !/^[0-9A-Za-z-]{4,40}$/.test(code)) return null;
  base.hash = new URLSearchParams({ pair: code }).toString();
  return base.toString();
}

/** 访客链接（FR-RMT-10）：令牌同样只放在片段里。 */
export function guestLink(baseUrl: string, token: string): string | null {
  const base = parseBase(baseUrl);
  if (!base || token.length === 0) return null;
  base.hash = new URLSearchParams({ guest: token }).toString();
  return base.toString();
}

/**
 * 按当前页面的地址给起始地址填一个默认值。
 * 页面是从回环地址打开时，这个地址别的设备用不了，所以只给出提示、不替用户猜局域网地址。
 */
export function baseFromLocation(href: string): { base: string; loopback: boolean } | null {
  const base = parseBase(href);
  if (!base) return null;
  return { base: base.toString(), loopback: isLoopbackHost(base.hostname) };
}
