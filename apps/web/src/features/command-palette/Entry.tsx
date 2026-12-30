import { createContext } from 'react';
import { Button, Dialog } from '@marina/ui';
import { useLocale } from '../../lib/i18n/index.ts';
import { useLazyComponent } from '../../lib/useLazyComponent.ts';

export const OpenPalette = createContext<(() => void) | undefined>(undefined);

const load = () => import('./CommandPalette.tsx').then(module => module.CommandPalette);
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const en = useLocale() === 'en';
  const { Component, failed, retry } = useLazyComponent(load);
  if (Component) return <Component open onClose={onClose} />;
  if (!failed) return null;
  return <Dialog open onClose={onClose} title={en ? 'Quick find' : '快找'}>
    <p role="alert">{en ? 'Unable to load search. Check your connection.' : '暂时无法加载搜索，请检查连接。'}</p>
    <Button onClick={retry}>{en ? 'Retry' : '重试'}</Button>
  </Dialog>;
}
