import { ConnectionHelp } from '../diagnostics/ConnectionHelp.tsx';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Switch, Dialog, useToast } from '@marina/ui';
import { useTransportStatus } from '../../app/transport.tsx';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link, matchPath, navigate, useLocation } from '../../lib/router.ts';
import type { ThreadEvent, ThreadSummary, DiffSource, RpcResult } from '../../lib/transport.ts';
import type { CredentialStore } from '../../lib/device-credential.ts';
import type { LiveTransport } from '../../lib/live-transport.ts';
import { MAX_AGE, forReading, library, mergeSnapshot, sameOwner, snapshot, type Library, type Owner } from './cache.ts';
import { ReviewCopy, reviewLabel } from './ReviewCopy.tsx';
import { reviewPath, reviewSource, reviewSnapshot, withReview, type SavedReview } from './reviews.ts';
import './offline.css';

type Options = {
  reviews: SavedReview[];
  saveReview: (entry: SavedReview) => Promise<void>;
  removeReview: (path: string) => Promise<void>;
  owner: Owner; enabled: boolean; busy: boolean; error: boolean; toggle: (on: boolean) => void; failed: () => void };
const Context = createContext<Options | null>(null);
/** 附加环境不读写主连接的离线副本。 */
export function WithoutOffline({ children }: { children: ReactNode }) {
  return <Context.Provider value={null}>{children}</Context.Provider>;
}

const CHANNEL = 'marina.offline.changes';

function notifyOffline(change: 'clear' | 'changed') {
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(change);
    channel.close();
  }
}

export async function clearOffline() {
  await library(() => null);
  notifyOffline('clear');
}

async function installShell() {
  const registration = await navigator.serviceWorker.register('/marina-sw.js', { updateViaCache: 'none' });
  if (!registration.active) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([navigator.serviceWorker.ready, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('安装超时')), 15000);
      })]);
    } finally { clearTimeout(timer); }
  }
}

export function OfflineProvider({ live, children }: { live: LiveTransport; children: ReactNode }) {
  const session = live.session;
  const id = session?.id ?? null;
  const environmentId = live.environmentId;
  const allowed = !!environmentId && live.supports('thread.history') && (!session || session.kind === 'device');
  const expiresAt = session?.idleExpiresAt ?? Number.MAX_SAFE_INTEGER;
  const owner = useMemo(() => ({ environmentId: environmentId ?? '', sessionId: id }), [environmentId, id]);
  const [reviews, setReviews] = useState<SavedReview[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL);
    if (channel) channel.onmessage = event => {
      if (event.data === 'clear') { setEnabled(false); setReviews([]); return; }
      void library().then(data => {
        if (!active) return;
        const current = forReading(data, owner, Date.now());
        setEnabled(!!current && current.saveMessages !== false);
        setReviews(current?.reviews ?? []);
      }).catch(() => setReviews([]));
    };
    void library(data => {
      if (!allowed || !data || !sameOwner(data, owner)) return null;
      const available = forReading(data, owner, Date.now());
      return available ? { ...available, expiresAt } : null;
    }).then(data => {
      if (!active) return;
      setEnabled(!!data && data.saveMessages !== false);
      setReviews(data?.reviews ?? []);
    }, () => { if (active) setError(true); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; channel?.close(); };
  }, [owner, allowed, expiresAt]);

  useEffect(() => {
    if (!reviews.length) return;
    const until = Math.min(expiresAt, ...reviews.map(r => r.savedAt + MAX_AGE));
    const timer = setTimeout(() => setReviews(list => list.filter(r => Math.min(r.savedAt + MAX_AGE, expiresAt) > Date.now())), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [reviews, expiresAt]);

  async function toggle(on: boolean) {
    setBusy(true);
    setError(false);
    try {
      if (on) {
        await installShell();
        if (live.connectionState !== 'online' || !live.supports('thread.history') ||
            live.environmentId !== owner.environmentId || (live.session?.id ?? null) !== id) throw new Error('连接已改变');
      }
      await library(data => {
        const previous = data && sameOwner(data, owner) ? data : null;
        if (!on) return previous?.reviews?.length ? { ...previous, threads: [], saveMessages: false } : null;
        return { ...owner, threads: [], ...previous, expiresAt, saveMessages: true };
      });
      notifyOffline('changed');
      setEnabled(on);
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  async function saveReview(entry: SavedReview) {
    await installShell();
    const data = await library(current => {
      if (live.connectionState !== 'online' || !live.supports('change.get') || live.environmentId !== owner.environmentId ||
          (live.session?.id ?? null) !== id || expiresAt <= Date.now() || (current && !sameOwner(current, owner))) return current;
      const old: Library = forReading(current, owner, Date.now()) ?? { ...owner, threads: [], saveMessages: false, expiresAt };
      return { ...old, expiresAt, reviews: withReview(old.reviews ?? [], entry) };
    });
    if (!data || !sameOwner(data, owner) || !data.reviews?.some(r => r.path === entry.path && r.savedAt === entry.savedAt)) throw new Error('未保存');
    notifyOffline('changed');
    setReviews(data.reviews);
  }
  async function removeReview(path: string) {
    const data = await library(current => {
      if (!current || !sameOwner(current, owner)) return current;
      const reviews = current.reviews?.filter(r => r.path !== path);
      return !reviews?.length && current.saveMessages === false ? null : { ...current, reviews };
    });
    notifyOffline('changed');
    setReviews(data && sameOwner(data, owner) ? data.reviews ?? [] : []);
  }
  return <Context.Provider value={allowed ? { reviews, saveReview, removeReview, owner, enabled, busy, error, toggle, failed: () => setError(true) } : null}>
    {children}
  </Context.Provider>;
}

export function OfflineSetting() {
  const options = useContext(Context);
  const en = useLocale() === 'en';
  if (!options) return null;
  return <>
    <Switch checked={options.enabled} disabled={options.busy} onChange={options.toggle}
      label={en ? 'Read conversations offline' : '离线阅读会话'}
      description={en ? 'On a trusted browser only. Keep text from up to 12 viewed conversations for 24 hours. Anyone using this browser profile may read it offline. Turning this off clears saved text.' :
        '仅在可信设备上开启。保留最近浏览的 12 个会话的部分文字，最多可读 24 小时。使用此浏览器配置的其他人也能离线阅读。关闭即清除已保存文字。'} />
    {options.reviews.length > 0 && <details>
      <summary>{en ? 'Saved code changes' : '已保存的代码差异'} · {options.reviews.length}</summary>
      {options.reviews.map(r => <div key={r.path} className="m-set-row m-offline__saved">
        <div className="m-set-row__text"><strong>{r.title}</strong><small>{reviewLabel(r, en)} · {new Date(r.savedAt).toLocaleString()}</small></div>
        <Button size="sm" onClick={() => void options.removeReview(r.path).catch(options.failed)}>{en ? 'Remove copy' : '移除副本'}</Button>
      </div>)}
    </details>}
    {options.busy && <span role="status" className="m-form__hint">{en ? 'Checking offline storage…' : '正在检查离线存储…'}</span>}
    {options.error && <span role="alert" className="m-form__error">{en ? 'Offline storage failed. Check site storage and HTTPS. Clear site data to remove any saved copies.' :
      '离线存储操作失败，请检查站点存储权限和 HTTPS 连接。可清除本站数据来移除残留副本。'}</span>}
  </>;
}

export function useSaveConversation(thread: ThreadSummary | undefined, events: ThreadEvent[], ready: boolean) {
  const options = useContext(Context);
  const owner = options?.enabled ? options.owner : null;
  // 连续输出时批量写入，切走会话时提交最后一批，避免每个增量都重建整份副本。
  const pending = useRef<(() => void) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const save = pending.current;
    pending.current = null;
    save?.();
  };
  useEffect(() => {
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [owner, thread?.id]);
  useEffect(() => {
    if (!owner || !ready || !thread || thread.environmentId !== owner.environmentId || !events.length) return;
    const now = Date.now();
    pending.current = () => {
      const entry = snapshot(thread, events, now);
      if (entry) void library(data => mergeSnapshot(data, owner, entry)).catch(() => options?.failed());
    };
    timer.current ??= setTimeout(flush, 350);
  }, [thread, events, ready, owner]);
}

/** 只在主连接尚未建立时挂载。重连成功后整个只读页面被替换，不向实时订阅写入缓存。 */
export function OfflineReader({ store, fallback }: { store: CredentialStore; fallback: ReactNode }) {
  const en = useLocale() === 'en';
  const { path, query } = useLocation();
  const [data, setData] = useState<Library | null>(null);
  const [failed, setFailed] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  useEffect(() => {
    let active = true;
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL);
    if (channel) channel.onmessage = event => {
      if (event.data === 'clear') { active = false; setData(null); }
      else void load().catch(() => setData(null));
    };
    async function load() {
      const device = await store.load();
      if (!active) return;
      const result = await library(previous => forReading(previous, device, Date.now()));
      if (active) setData(result);
    }
    const timer = setTimeout(() => void load().catch(() => {}), 1200);
    const refresh = () => { if (document.visibilityState === 'visible') void load().catch(() => setData(null)); };
    document.addEventListener('visibilitychange', refresh);
    return () => { active = false; clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); channel?.close(); };
  }, [store]);
  useEffect(() => {
    if (!data || (!data.threads.length && !data.reviews?.length)) return;
    const until = Math.min(data.expiresAt, ...[...data.threads, ...(data.reviews ?? [])].map(t => t.savedAt + MAX_AGE));
    const timer = setTimeout(() => {
      setData(forReading(data, data, Date.now()));
      void library(old => old && sameOwner(old, data) ? forReading(old, data, Date.now()) : old).catch(() => {});
    }, Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [data]);
  if (query.has('env') || !data || (!data.threads.length && !data.reviews?.length)) return <>{fallback}</>;
  const reviewId = matchPath('/review/:threadId', path)?.threadId;
  const review = reviewId && data.reviews?.find(r => r.path === reviewPath(reviewId, reviewSource(query), query.get('base')));
  const id = matchPath('/threads/:threadId', path)?.threadId;
  const selected = data.threads.find(t => t.id === id);
  return <main className="m-offline">
    <div className="m-offline__inner">
      <header>
        <strong role="status">{en ? 'Offline · Read only · Reconnecting…' : '离线副本 · 只读 · 正在重连…'}</strong>
        <Button size="sm" onClick={() => setConfirmClear(true)}>
          {en ? 'Clear offline data' : '清除全部离线副本'}
        </Button>
      </header>
      <ConnectionHelp />
      {confirmClear && <Dialog open onClose={() => setConfirmClear(false)}
        title={en ? 'Clear offline copies?' : '清除全部离线副本？'}
        footer={<><Button onClick={() => setConfirmClear(false)}>{en ? 'Cancel' : '取消'}</Button>
          <Button variant="danger" onClick={() => {
            setConfirmClear(false);
            void clearOffline().then(() => setData(null), () => setFailed(true));
          }}>{en ? 'Clear copies' : '确认清除'}</Button></>}>
        <p>{en ? 'Removes saved conversations and code changes from this browser and turns off offline reading. Files on the host are unchanged.' :
          '这会移除此浏览器里的会话和代码副本，并关闭离线阅读。主机上的文件保持不变。'}</p>
      </Dialog>}
      {failed && <p role="alert">{en ? 'Could not clear saved data.' : '清除失败，请检查站点存储权限。'}</p>}
      {review ? <ReviewCopy key={review.path} review={review} /> : selected ? <>
        <Link to="/threads">{en ? '← Saved items' : '← 离线内容'}</Link>
        <h1>{selected.title}</h1>
        <small>{en ? 'Saved ' : '保存于 '}{new Date(selected.savedAt).toLocaleString()} · {en ? 'Text excerpts only' : '仅含消息文字节选'}</small>
        {selected.messages.map((m, i) => <article key={i}>
          <strong>{m.role === 'user' ? (en ? 'You' : '你') : (en ? 'Assistant' : '助手')}</strong>
          <p>{m.text}</p>
        </article>)}
      </> : <>
        <h1>{en ? 'Saved items' : '离线内容'}</h1>
        {reviewId && <p>{en ? 'This comparison was not saved.' : '当前对比范围没有离线副本。'}</p>}
        {!!data.reviews?.length && <h2>{en ? 'Code changes' : '代码差异'}</h2>}
        <ReviewLinks reviews={data.reviews ?? []} />
        {!!data.threads.length && <h2>{en ? 'Conversations' : '已保存的会话'}</h2>}
        {id && <p>{en ? 'This conversation was not saved.' : '当前会话没有离线副本。'}</p>}
        {data.threads.map(t => <Link className="m-offline__item" key={t.id} to={'/threads/' + encodeURIComponent(t.id)}>
          <strong>{t.title}</strong><small>{new Date(t.savedAt).toLocaleString()}</small>
        </Link>)}
      </>}
    </div>
  </main>;
}

function ReviewLinks({ reviews }: { reviews: SavedReview[] }) {
  const en = useLocale() === 'en';
  return <>{reviews.map(r => <Link className="m-offline__item" key={r.path} to={r.path}>
    <strong>{r.title}</strong><small>{reviewLabel(r, en)} · {new Date(r.savedAt).toLocaleString()}</small>
  </Link>)}</>;
}

export function useOfflineReviews() {
  const status = useTransportStatus();
  const options = useContext(Context);
  return status !== 'online' && options?.reviews.length ? options.reviews : null;
}

export function OfflineReviews({ reviews }: { reviews: SavedReview[] }) {
  const { path, query } = useLocation();
  const en = useLocale() === 'en';
  const id = matchPath('/review/:threadId', path)?.threadId;
  const review = id && reviews.find(r => r.path === reviewPath(id, reviewSource(query), query.get('base')));
  return <section className="m-page m-review">
    <strong role="status">{en ? 'Offline · Saved changes only' : '离线 · 只读差异副本'}</strong>
    {review ? <ReviewCopy key={review.path} review={review} /> : <>
      <h1>{en ? 'Saved code changes' : '已保存的代码差异'}</h1>
      {id && <p>{en ? 'This comparison was not saved.' : '当前对比范围没有离线副本。'}</p>}
      <ReviewLinks reviews={reviews} />
    </>}
  </section>;
}

export function SaveReview({ data, source, title, disabled }: {
  data: RpcResult<'change.get'>; source: DiffSource; title: string; disabled: boolean;
}) {
  const options = useContext(Context);
  const en = useLocale() === 'en';
  const { toast } = useToast();
  const [copy, setCopy] = useState<SavedReview | null>(null);
  const [saving, setSaving] = useState(false);
  if (!options || !data.pkg.diff.length) return null;
  const path = reviewPath(data.pkg.threadId, source, data.baseBranch);
  const stored = options.reviews.find(r => r.path === path && r.savedAt + MAX_AGE > Date.now());
  const prepare = () => {
    const next = reviewSnapshot(data, title, source, Date.now());
    if (!next) toast({ title: en ? 'This diff exceeds the 1 MiB limit.' : '差异超过 1 MiB，无法完整保存。', tone: 'danger' });
    else setCopy(next);
  };
  const save = async () => {
    if (!copy || saving) return;
    setSaving(true);
    try {
      await options.saveReview(copy);
      if (copy.source === 'branch' && !new URLSearchParams(location.hash.split('?')[1]).has('base')) {
        navigate(copy.path, { replace: true });
      }
      toast({ title: en ? 'Saved for offline reading' : '已保存离线差异', tone: 'success' });
      setCopy(null);
    } catch {
      toast({ title: en ? 'Could not save. Check your connection and site storage.' : '保存失败，请检查连接和站点存储权限。', tone: 'danger' });
    } finally { setSaving(false); }
  };
  return <>
    <Button size="sm" disabled={disabled || options.busy || saving} onClick={prepare}>
      {stored ? (en ? 'Update offline copy' : '更新离线副本') : (en ? 'Save diff offline' : '保存当前差异')}
    </Button>
    {copy && <Dialog open title={en ? 'Save code on this device?' : '在此设备保存代码差异？'}
      onClose={() => { if (!saving) setCopy(null); }}
      footer={<><Button disabled={saving} onClick={() => setCopy(null)}>{en ? 'Cancel' : '取消'}</Button>
        <Button variant="primary" disabled={saving || disabled || copy.hash !== data.hash || copy.path !== path}
          onClick={() => void save()}>{en ? 'Save offline' : '保存离线副本'}</Button></>}>
      <strong>{reviewLabel(copy, en)} · {copy.files.length} {en ? 'files' : '个文件'}</strong>
      <p>{en ? 'File paths and code are stored as plain text in this browser for 24 hours. Only use a trusted device. Keeps the last five comparisons. Manage copies in Settings.' :
        '文件路径和代码会以明文保存在此浏览器中，可离线阅读 24 小时。请只在可信设备上使用。保留最近 5 份对比，可在设置中移除。'}</p>
      {copy.hash !== data.hash && <p role="alert">{en ? 'Changes updated. Close and try again.' : '差异已变化，请关闭后重新选择。'}</p>}
    </Dialog>}
  </>;
}
