import { useSyncExternalStore, type MouseEvent } from 'react';
import { navigate, parseHash, useLocation } from '../../../lib/router.ts';
import { ordinaryClick, overlayChanged, pushEntry, subscribe } from '../../../lib/overlay-history.ts';

export const NEW_CHAT = '/threads?new=1';
let nextForm = 0;
const page = performance.timeOrigin;

/** 新建只占用一个历史位置。保留原页面、滚动、输入和筛选，不把草稿写进历史。 */
function launch(): string | null {
  const state = history.state?.marinaChat;
  return state?.page === page && typeof state.target === 'string' &&
    state.target.startsWith(NEW_CHAT) ? state.target : null;
}

export function startChat(target = NEW_CHAT) {
  if (launch()) return;
  if (!pushEntry({ ...history.state, marinaChat: { page, target, form: ++nextForm } })) {
    navigate(target);
    return;
  }
  overlayChanged();
}

/** 普通点击在原页打开。复制地址、在新标签打开仍可用独立的新建链接。 */
export function openChatLink(event: MouseEvent<HTMLAnchorElement>) {
  if (!ordinaryClick(event)) return;
  const target = event.currentTarget.hash.slice(1);
  if (!target.startsWith(NEW_CHAT)) return;
  event.preventDefault();
  startChat(target);
}

export function useChatEntry() {
  const { path, query } = useLocation();
  const target = useSyncExternalStore(subscribe, launch, () => null);
  const params = target ? parseHash(target).query : path === '/threads' && query.get('new') === '1' ? query : null;
  const close = () => {
    if (!params) return;
    if (target) {
      if (launch() === target) history.back();
    } else if (parseHash(location.hash).query.get('new') === '1') {
      navigate(params.get('worktree') === '1' ? '/worktrees' : '/threads', { replace: true });
    }
  };
  const created = (id: string) => {
    if (target && launch() !== target) return;
    // 新对话替代临时弹窗。旧页的工具/环境历史标记不得跟着进入新对话。
    const { marinaChat, marinaTools, marinaHosts, ...rest } = history.state ?? {};
    history.replaceState(rest, '');
    navigate('/threads/' + encodeURIComponent(id), { replace: true });
  };
  return { params, close, created };
}
