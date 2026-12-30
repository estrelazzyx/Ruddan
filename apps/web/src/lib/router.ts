/**
 * 极简 hash 路由（DP-15：不引路由库）。地址形如 `#/threads/abc?tab=review`。
 * parseHash、formatHref、matchPath 是纯函数，不碰 DOM，可以直接用 node:test 测。
 *
 * 相对路径 import 一律带扩展名。
 */
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type AnchorHTMLAttributes,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';

export interface ParsedLocation {
  /** 以 `/` 开头；根路径为 `/`，末尾不带多余的 `/`。保持地址栏里的编码原样。 */
  path: string;
  query: URLSearchParams;
}

/** `:name` 段对应的参数。 */
export type RouteParams = Readonly<Record<string, string>>;

export function normalizePath(path: string): string {
  const merged = `/${path}`.replace(/\/{2,}/g, '/');
  return merged.length > 1 && merged.endsWith('/') ? merged.slice(0, -1) : merged;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseHash(hash: string): ParsedLocation {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const queryIndex = raw.indexOf('?');
  const rawPath = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const rawQuery = queryIndex >= 0 ? raw.slice(queryIndex + 1) : '';
  return { path: normalizePath(rawPath || '/'), query: new URLSearchParams(rawQuery) };
}

export type QueryValue = string | number | boolean | null | undefined;

/** 生成 `#/path?query`。值为 null、undefined、false 的键不出现，true 写成 `1`。 */
export function formatHref(path: string, query?: Readonly<Record<string, QueryValue>>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    search.set(key, value === true ? '1' : String(value));
  }
  const text = search.toString();
  return `#${normalizePath(path)}${text ? `?${text}` : ''}`;
}

/** 段数相同且非参数段逐段相等时匹配；参数段的值解码后返回。 */
export function matchPath(pattern: string, path: string): RouteParams | null {
  const patternParts = normalizePath(pattern).slice(1).split('/');
  const pathParts = normalizePath(path).slice(1).split('/');
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const patternSegment = patternParts[i] ?? '';
    const pathSegment = pathParts[i] ?? '';
    if (patternSegment.startsWith(':')) {
      params[patternSegment.slice(1)] = safeDecode(pathSegment);
    } else if (patternSegment !== pathSegment) {
      return null;
    }
  }
  return params;
}

/** `to` 可以是 `/threads`、`/threads?new=1` 或完整的 `#/threads`。 */
export function navigate(to: string, options?: { replace?: boolean }): void {
  const target = to.startsWith('#') ? to : `#${normalizePath(to.split('?')[0] ?? '/')}${to.includes('?') ? to.slice(to.indexOf('?')) : ''}`;
  if (options?.replace) {
    window.history.replaceState(window.history.state, '', target);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
  if (window.location.hash === target) return;
  window.location.hash = target.slice(1);
}

function readHash(): string {
  return typeof window === 'undefined' ? '' : window.location.hash;
}

/** 当前地址。hash 变化时重渲染。 */
export function useLocation(): ParsedLocation {
  const hash = useSyncExternalStore((onChange) => {
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, readHash, () => '');
  return useMemo(() => parseHash(hash), [hash]);
}

const ParamsContext = createContext<RouteParams>({});

/** 由路由表在渲染页面时提供；页面里用 useRoute() 读取。 */
export function RouteParamsProvider(props: { params: RouteParams; children: ReactNode }): JSX.Element {
  const value = useMemo(() => props.params, [props.params]);
  return createElement(ParamsContext.Provider, { value }, props.children);
}

export function useParams(): RouteParams {
  return useContext(ParamsContext);
}

export interface Route {
  path: string;
  params: RouteParams;
  query: URLSearchParams;
}

export function useRoute(): Route {
  const location = useLocation();
  const params = useParams();
  return useMemo(() => ({ path: location.path, params, query: location.query }), [location, params]);
}

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string;
  /** 替换当前历史记录而不是压栈。 */
  replace?: boolean;
}

/** 来自其他环境的线程和审查页之间互跳时，保留来源。顶层导航不在此上下文中。 */
export const DetailEnvironment = createContext<string | null>(null);

export function inEnvironment(to: string, id: string | null): string {
  if (!id) return to;
  const { path, query } = parseHash(to);
  if (path === '/threads') return '/inbox?env=' + encodeURIComponent(id);
  if (!matchPath('/threads/:threadId', path) && !matchPath('/review/:threadId', path)) return to;
  query.set('env', id);
  return (to.startsWith('#') ? '#' : '') + path + '?' + query;
}

export function Link(props: LinkProps): JSX.Element {
  const { to: target, replace, onClick, children, ...rest } = props;
  const to = inEnvironment(target, useContext(DetailEnvironment));
  const href = to.startsWith('#') ? to : `#${to}`;

  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    navigate(to, { replace });
  };

  return createElement('a', { ...rest, href, onClick: handleClick }, children);
}

/** 渲染时跳转到 `to`。默认替换当前历史记录，这样后退不会回到空页面。 */
export function Redirect(props: { to: string; replace?: boolean }): null {
  const replace = props.replace ?? true;
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    navigate(props.to, { replace });
  }, [props.to, replace]);
  return null;
}
