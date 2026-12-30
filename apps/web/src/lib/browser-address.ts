/** 只处理用户主动选择的网页地址。地址栏的搜索参数和锚点不写入偏好。 */
const key = 'ruddan.preview.home.v1';

export function webAddress(input: string, self: string): string | null {
  const value = input.trim();
  if (!value || value.length > 4096 || /[\u0000-\u001f\\]/.test(value)) return null;
  const local = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?=[:/?#]|$)/i.test(value);
  const qualified = /^https?:\/\//i.test(value);
  if (!qualified && !local && !/^[\w-]+(?:\.[\w-]+)+(?::\d+)?(?:[/?#]|$)/.test(value)) return null;
  try {
    const url = new URL(qualified ? value : (local ? 'http://' : 'https://') + value);
    if (url.username || url.password || url.origin === self || !/^https?:$/.test(url.protocol)) return null;
    return url.href;
  } catch { return null; }
}

export function homeAddress(input: string, self: string) {
  const address = webAddress(input, self);
  return address && !/[?#]/.test(address) ? address : null;
}

let fallback: string | undefined;
export function browserHome() {
  try { return homeAddress(fallback ?? localStorage.getItem(key) ?? '', location.origin) ?? ''; }
  catch { return fallback ?? ''; }
}

export function saveBrowserHome(address: string): boolean {
  if (address && !homeAddress(address, location.origin)) return false;
  try {
    if (address) localStorage.setItem(key, address);
    else localStorage.removeItem(key);
    fallback = undefined;
    return true;
  } catch { fallback = address; return false; }
}
