/**
 * 反馈：空状态与轻提示。
 *
 * 相对路径 import 一律带扩展名。
 */
import { createContext, createElement, useCallback, useContext, useMemo, useState, type JSX, type ReactNode } from 'react';
import { cx, type Tone } from './primitives.tsx';

export interface EmptyStateProps {
  title: ReactNode;
  description?: ReactNode;
  /** 下一步动作，例如「新建线程」。空状态要告诉人接下来做什么。 */
  action?: ReactNode;
  /** 嵌在卡片或列表项里时用紧凑版。 */
  compact?: boolean;
}

export function EmptyState(props: EmptyStateProps): JSX.Element {
  const { title, description, action, compact = false } = props;
  return (
    <div className={cx('m-empty', compact && 'm-empty--compact')}>
      <div className="m-empty__title">{title}</div>
      {description ? <p className="m-empty__description">{description}</p> : null}
      {action ? <div className="m-empty__action">{action}</div> : null}
    </div>
  );
}

export type ToastTone = Exclude<Tone, 'neutral'>;

export interface ToastInput {
  title: string;
  description?: string;
  tone?: ToastTone;
  /** 毫秒，默认 5000。错误类提示可以给长一点。 */
  durationMs?: number;
}

export interface ToastApi {
  /** 返回这条提示的 id。 */
  toast(input: ToastInput): string;
  dismiss(id: string): void;
}

interface ToastItem {
  id: string;
  title: string;
  description?: string;
  tone: ToastTone;
}

const ToastContext = createContext<ToastApi>({
  toast: (input) => {
    console.warn('useToast() 需要在 <ToastProvider> 内使用，这条提示没有显示：', input.title);
    return '';
  },
  dismiss: () => undefined,
});

let toastCounter = 0;

/** 同时最多显示 3 条，多的先移走。 */
const MAX_VISIBLE = 3;

export function ToastProvider(props: { children?: ReactNode }): JSX.Element {
  const [items, setItems] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: string) => {
    setItems((list) => list.filter((item) => item.id !== id));
  }, []);

  const api = useMemo<ToastApi>(() => {
    const toast = (input: ToastInput): string => {
      toastCounter += 1;
      const id = `toast-${toastCounter}`;
      const item: ToastItem = { id, title: input.title, description: input.description, tone: input.tone ?? 'info' };
      setItems((list) => [...list, item].slice(-MAX_VISIBLE));
      window.setTimeout(() => dismiss(id), input.durationMs ?? 5000);
      return id;
    };
    return { toast, dismiss };
  }, [dismiss]);

  return createElement(
    ToastContext.Provider,
    { value: api },
    props.children,
    createElement(
      'div',
      { className: 'm-toast-viewport', role: 'status', 'aria-live': 'polite' },
      items.map((item) =>
        createElement(
          'div',
          { key: item.id, className: cx('m-toast', `m-toast--${item.tone}`) },
          createElement('div', { className: 'm-toast__title' }, item.title),
          item.description ? createElement('div', { className: 'm-toast__description' }, item.description) : null,
        ),
      ),
    ),
  );
}

export function useToast(): ToastApi {
  return useContext(ToastContext);
}
