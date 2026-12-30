/**
 * 访客链接（FR-RMT-10）：地址的片段里带 `#guest=<令牌>`。片段不会随请求发给任何服务器，
 * 所以令牌只留在拿到链接的这个浏览器里。
 *
 * 令牌读过一次就记进这个标签页的会话存储，并把地址里的那一段去掉：之后刷新从会话存储里取，
 * 地址栏、历史记录与截图里都不再留着它。关掉标签页会话存储就清空，原来的链接仍然能用。
 *
 * 本文件不依赖 React，可以直接用 node:test 测。相对路径 import 一律带扩展名。
 */

export const GUEST_PATH = 'guest';
/** 会话存储里的键。 */
export const GUEST_TOKEN_KEY = 'marina.guest.token';
/** 令牌是 base64url；长度给宽一点，服务端换更长的随机数也不用改这里。 */
const TOKEN = /^[A-Za-z0-9_-]{16,512}$/;

export interface GuestTokenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 会话存储在隐私模式或配额满时会抛错；拿不到就当作没有，页面照样能靠地址里的令牌工作。 */
function safeStorage(storage: GuestTokenStorage | null | undefined): GuestTokenStorage | null {
  if (!storage) return null;
  try {
    const probe = '__marina_probe__';
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    return storage;
  } catch {
    return null;
  }
}

/** 地址片段里带着的那个令牌；没有就返回 null。 */
export function tokenInHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw.startsWith(`${GUEST_PATH}=`)) return null;
  const value = raw.slice(GUEST_PATH.length + 1);
  return TOKEN.test(value) ? value : null;
}

/** 这个地址是不是访客链接（带不带令牌都算）。 */
export function isGuestHash(hash: string): boolean {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  return raw === GUEST_PATH || raw.startsWith(`${GUEST_PATH}=`);
}

/**
 * 现在该用哪个访客令牌：地址里的优先，读到就记下来；地址里没有再看会话存储。
 * 两个地方都没有就返回 null，页面按平常的方式工作。
 */
export function readGuestToken(hash: string, storage?: GuestTokenStorage | null): string | null {
  const store = safeStorage(storage);
  const fromHash = tokenInHash(hash);
  if (fromHash !== null) {
    try {
      store?.setItem(GUEST_TOKEN_KEY, fromHash);
    } catch {
      // 记不下就只在这一次打开期间有效。
    }
    return fromHash;
  }
  try {
    const saved = store?.getItem(GUEST_TOKEN_KEY) ?? null;
    return saved !== null && TOKEN.test(saved) ? saved : null;
  } catch {
    return null;
  }
}

/** 去掉地址里的令牌：`#guest=<令牌>` 换成 `#guest`。地址里本来就没有令牌时返回 null。 */
export function scrubbedHash(hash: string): string | null {
  return tokenInHash(hash) === null ? null : `#${GUEST_PATH}`;
}

/** 测试与“离开只读视图”时用：忘掉这个标签页记住的令牌。 */
export function forgetGuestToken(storage?: GuestTokenStorage | null): void {
  const store = safeStorage(storage);
  if (!store) return;
  try {
    store.removeItem(GUEST_TOKEN_KEY);
  } catch {
    // 删不掉也不影响：下一次读不到合法的令牌就不会进只读视图。
  }
}
