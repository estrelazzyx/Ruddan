import { listenForResume } from '../lib/browser-resume.ts';
/**
 * 把 Transport 放进 React 上下文。组件一律用 useTransport() 取，不要自己 new。
 *
 * 上下文与钩子本身在 transportContext.ts 里；这里只是把 useTransport 转出来，调用方照旧从本文件取。
 *
 * 三种情况：显式传入的传输；地址带 demo=1 时用内存打桩；其余连同源的 /rpc。
 * 地址是访客链接（#guest=令牌）时，连 /rpc 要走远程握手，只读、只看被分享的那一个线程（FR-RMT-10）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { createContext, createElement, useContext, useEffect, useMemo, useState, type JSX, type ReactNode } from 'react';
import { createMemoryTransport, type Transport, type TransportMethodName } from '../lib/transport.ts';
import { createLiveTransport } from '../lib/live-transport.ts';
import { BrowserGate } from '../features/pairing/JoinDevice.tsx';
import { isPairingHash, pairingCodeInHash } from '../lib/pairing-link.ts';
import { guestAuthenticate } from '../lib/guest-auth.ts';
import { readGuestToken, scrubbedHash, type GuestTokenStorage } from '../lib/guest-link.ts';
import { createSeedWorld, createStub } from '../lib/stub/index.ts';
import { TransportProviderContext, useTransport } from './transportContext.ts';

export { useTransport } from './transportContext.ts';

export interface TransportProviderProps {
  /** 不传时连接同源 /rpc；只有 URL 显式带 demo=1 时使用演示数据。 */
  transport?: Transport;
  children?: ReactNode;
}

/** 会话存储在禁用站点数据的浏览器里连读属性都会抛错；拿不到就当作没有。 */
function sessionStore(): GuestTokenStorage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function TransportProvider(props: TransportProviderProps): JSX.Element {
  const demo = props.transport === undefined && new URLSearchParams(window.location.search).get('demo') === '1';
  // 地址里的访客令牌只在这里读一次：之后它待在会话存储里，地址栏里的那一段会被去掉。
  const guest = useMemo(() => (demo || isPairingHash(window.location.hash) ? null : readGuestToken(window.location.hash, sessionStore())), [demo]);
  const url = new URL('/rpc', window.location.href);
  url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const transport = useMemo<Transport | null>(() => {
    if (props.transport) return props.transport;
    if (demo) {
      const world = createSeedWorld();
      return createMemoryTransport(createStub(world), world);
    }
    return guest ? createLiveTransport({ url: url.href, monitor: {}, authenticate: guestAuthenticate(guest) }) : null;
  }, [props.transport, demo, guest]);

  useEffect(() => {
    if (!transport) return;
    const stop = guest ? listenForResume(() => transport.resume?.()) : undefined;
    transport.connect?.();
    // 令牌已经记进这个标签页的会话存储：把地址里那一段换成 #guest，免得留在地址栏、历史记录与截图里。
    const scrubbed = guest ? scrubbedHash(window.location.hash) : null;
    if (scrubbed !== null) {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${scrubbed}`);
    }
    return () => { stop?.(); transport.close?.(); };
  }, [transport, guest]);

  if (!transport) return <BrowserGate url={url.href} initial={pairingCodeInHash(window.location.hash)}>
    {props.children}
  </BrowserGate>;
  return createElement(
    TransportProviderContext.Provider,
    { value: transport },
    createElement(GuestIntentContext.Provider, { value: guest !== null }, props.children),
  );
}

/**
 * 这个服务端接没接某个方法，连上之后会重新读一次。真实传输在收到第一次 hello 之前还不知道方法表，
 * 所以不能只在渲染时读一次：那样握手完成后界面不会跟着变。
 */
export function useTransportSupports(method: TransportMethodName): boolean {
  const transport = useTransport();
  const [supported, setSupported] = useState(transport.kind !== 'live' || transport.supports(method));
  useEffect(() => transport.subscribe((event) => {
    if (event.type === 'connection.health') setSupported(transport.supports(method));
  }), [transport, method]);
  return supported;
}

/** 这个标签页是不是通过访客链接打开的。一打开就知道，不用等握手。 */
const GuestIntentContext = createContext(false);

export function useGuestIntent(): boolean {
  return useContext(GuestIntentContext);
}

/**
 * 这条连接握手用的会话（FR-RMT-07）。undefined 是还没握手完；null 是这条连接不走握手（本机连接），
 * 或者握手用的不是访客会话；其余是访客会话，只能看被分享的那一个线程。
 */
export function useRemoteSession(): Transport['session'] {
  const transport = useTransport();
  const [session, setSession] = useState<Transport['session']>(transport.session);
  useEffect(() => transport.subscribe((event) => {
    if (event.type === 'connection.health') setSession(transport.session ?? null);
  }), [transport]);
  return session;
}

export type TransportStatus = 'online' | 'offline' | 'reconnecting';

/**
 * 连接现在的状况。握手完成后才挂上来的组件也拿得到当前值，不用等下一次变化（访客视图的页头就是这样）。
 */
export function useTransportStatus(): TransportStatus {
  const transport = useTransport();
  // 演示打桩没有连接这回事，一上来就是连着的。
  const [status, setStatus] = useState<TransportStatus>(transport.kind !== 'live' ? 'online' : transport.connectionState ?? 'reconnecting');
  useEffect(() => transport.subscribe((event) => {
    if (event.type === 'connection.health') setStatus(event.state);
  }), [transport]);
  return status;
}
