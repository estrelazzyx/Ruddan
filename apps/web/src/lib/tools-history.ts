import { useSyncExternalStore, type MouseEvent } from 'react';
import { subscribe, ordinaryClick, pushEntry, overlayChanged } from './overlay-history.ts';
import { navigate, parseHash } from './router.ts';

// 手机上的工具菜单只占一个历史位置。选中工具时用目标替换菜单，返回直接回到出发页。
// 地址不会因打开菜单变化，因此不会重新请求当前列表、丢失筛选或重建输入框。
export const MANAGE_HOSTS = '/inbox?section=hosts';
const inMenu = () => history.state?.marinaTools === true;
const inHosts = () => !!history.state?.marinaHosts;
export const useToolsDialog = () => useSyncExternalStore(subscribe, inMenu, () => false);
export const useHostsVisit = () => useSyncExternalStore(subscribe, inHosts, () => false);

export function openTools(): boolean {
  if (inMenu()) return true;
  if (!pushEntry({ ...history.state, marinaTools: true })) return false;
  overlayChanged();
  return true;
}

export function dismissTools() {
  if (inMenu()) history.back();
}

export function selectTool(event: MouseEvent<HTMLAnchorElement>) {
  if (!inMenu() || !ordinaryClick(event)) return;
  event.preventDefault();
  const hash = event.currentTarget.hash;
  if (hash === location.hash || (hash === '#' + MANAGE_HOSTS && inHosts())) {
    dismissTools();
    return;
  }
  visitTool(hash);
}

// 搜索结果没有菜单占位。初次进入时补一个历史位置，重复定位则沿用原位置。
export function openHostManager() {
  if (!inMenu() && !inHosts() && !pushEntry(history.state)) {
    navigate(MANAGE_HOSTS);
    return;
  }
  visitTool('#' + MANAGE_HOSTS);
}

function visitTool(hash: string) {
  const state = { ...history.state };
  delete state.marinaTools;
  // 定位用的 section 会被消费。仍需区分从首页展开的管理区和普通首页。
  if (hash === '#' + MANAGE_HOSTS) {
    const { path, query } = parseHash(location.hash);
    // 同页展开管理区时保留来源和定位，用户按首页才回到全部环境。
    const inline = path === '/inbox' && ['env', 'item'].every(key =>
      query.getAll(key).length <= 1 && query.get(key) !== '');
    state.marinaHosts ??= inline ? 'inline' : 'page';
    if (inline) {
      query.set('section', 'hosts');
      hash = '#/inbox?' + query;
    }
  } else delete state.marinaHosts;
  history.replaceState(state, '');
  navigate(hash, { replace: true });
}

export function returnFromHosts(event?: MouseEvent<HTMLAnchorElement>) {
  if (!inHosts() || inMenu()) return;
  if (event && (!ordinaryClick(event) || event.currentTarget.hash !== location.hash)) return;
  if (history.state.marinaHosts === 'inline') {
    history.back();
    return;
  }
  const state = { ...history.state };
  delete state.marinaHosts;
  history.replaceState(state, '');
  overlayChanged();
}
