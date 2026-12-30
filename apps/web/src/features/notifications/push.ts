import type { Transport } from '../../lib/transport.ts';

export const PUSH_CHANGE = 'marina-push-change';
export const pushSupported = () => window.isSecureContext && 'serviceWorker' in navigator &&
  typeof PushManager !== 'undefined' && typeof Notification !== 'undefined';

function storageKey(transport: Transport) {
  return 'marina.push.id.' + (transport.session?.deviceId ?? 'local');
}
// 仅保存主机发放的随机记录号。订阅地址和密钥由浏览器管理。
export function registrationId(transport: Transport) {
  try { return localStorage.getItem(storageKey(transport)) ?? undefined; }
  catch { return undefined; }
}
export function rememberPush(transport: Transport, id?: string) {
  if (id) localStorage.setItem(storageKey(transport), id);
  else localStorage.removeItem(storageKey(transport));
  window.dispatchEvent(new Event(PUSH_CHANGE));
}

function publicKey(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
}

export async function enablePush(transport: Transport, applicationServerKey: string, en: boolean) {
  const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
  if (permission !== 'granted') throw new Error(en ? 'Allow notifications in browser settings.' : '请在浏览器的站点设置中允许通知。');
  const registration = await navigator.serviceWorker.register('/marina-sw.js', { updateViaCache: 'none' });
  if (!registration.active) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([navigator.serviceWorker.ready, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(en ? 'Worker not ready.' : '浏览器后台服务尚未就绪。')), 15000);
      })]);
    } finally { clearTimeout(timer); }
  }
  const key = publicKey(applicationServerKey);
  let sub = await registration.pushManager.getSubscription();
  const prior = sub?.options.applicationServerKey;
  if (sub && prior && (prior.byteLength !== key.length || new Uint8Array(prior).some((v, i) => key[i] !== v))) {
    await sub.unsubscribe();
    sub = null;
  }
  const current = sub ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  try {
    const { keys } = current.toJSON();
    if (!keys?.p256dh || !keys.auth) throw new Error(en ? 'Missing subscription keys.' : '浏览器没有返回订阅密钥。');
    const { id, created } = await transport.call('push.subscribe', { endpoint: current.endpoint,
      keys: { auth: keys.auth, p256dh: keys.p256dh }, expiresAt: current.expirationTime, applicationServerKey });
    try { rememberPush(transport, id); }
    catch {
      if (created) await transport.call('push.unsubscribe', { id });
      throw new Error(en ? 'Allow site storage to enable push.' : '请允许本站保存订阅编号。');
    }
  } catch (error) {
    // 只回滚这次创建的订阅。重连时复用的订阅可能仍被其他标签页使用。
    if (!sub) await current.unsubscribe().catch(() => false);
    throw error;
  }
}

export async function disablePush(transport: Transport, id: string) {
  await transport.call('push.unsubscribe', { id });
  rememberPush(transport);
  const registration = await navigator.serviceWorker?.getRegistration('/');
  const sub = await registration?.pushManager?.getSubscription();
  await sub?.unsubscribe();
}
