import { useLayoutEffect, useState, type RefObject } from 'react';
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { ThreadFeed } from '../shared/hooks.ts';
import { attachFind } from './target.ts';

const load = () => import('./MessageFind.tsx').then(m => m.MessageFind);
export interface FindProps {
  viewport: RefObject<HTMLDivElement | null>;
  feed: ThreadFeed;
  earlier: () => void;
  request: { text?: string };
  close: () => void;
}

function FindPanel(props: FindProps) {
  const { Component, failed, retry } = useLazyComponent(load);
  const en = useLocale() === 'en';
  if (Component) return <Component {...props} />;
  if (!failed) return null;
  return <div role="alert">
    <button type="button" className="m-action-link" onClick={retry}>{en ? 'Retry loading search' : '重新加载查找'}</button>
    <button type="button" className="m-action-link" onClick={props.close}>{en ? 'Close' : '关闭'}</button>
  </div>;
}

export function useMessageFind(viewport: FindProps['viewport'], feed: ThreadFeed, earlier: () => void) {
  const [request, set] = useState<{ scope: object | undefined; text?: string }>();
  const scope = feed.readScope;
  const visible = !feed.error || !!feed.events.length;
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !visible) return;
    return attachFind(node, text => set({ scope, text }), () => set(undefined));
  }, [viewport, scope, visible]);
  return request && visible && request.scope === scope
    ? <FindPanel viewport={viewport} feed={feed} earlier={earlier} request={request} close={() => set(undefined)} /> : null;
}
