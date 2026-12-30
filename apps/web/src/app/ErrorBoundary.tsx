/**
 * 错误边界：界面某一部分渲染出错时，给出能看懂、能恢复的提示，而不是整页白屏。
 * 换到别的页面（resetKey 变了）会自动再试一次。
 *
 * 相对路径 import 一律带扩展名。
 */
import { Component, type ErrorInfo, type JSX, type ReactNode } from 'react';
import { Button } from '@marina/ui';
import { defineMessages, useT } from '../lib/i18n/index.ts';

const boundaryMessages = defineMessages({
  'zh-CN': {
    title: '这一块界面出错了',
    body: '别的部分还能用。可以重新加载，或者先去别的页面。',
    reload: '重新加载',
    detail: '错误信息',
  },
  en: {
    title: 'This part of the screen ran into an error',
    body: 'The rest still works. Reload, or go to another page for now.',
    reload: 'Reload',
    detail: 'Error',
  },
});

interface BoundaryProps {
  children: ReactNode;
  /** 变了就清掉错误重新渲染，一般传当前路径。 */
  resetKey?: string;
}

interface BoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // 组件栈打到控制台，方便定位是哪一块出的问题。
    console.error('界面渲染出错', error, info.componentStack);
  }

  override componentDidUpdate(previous: Readonly<BoundaryProps>): void {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return <ErrorFallback error={this.state.error} />;
  }
}

function ErrorFallback(props: { error: Error }): JSX.Element {
  const t = useT();
  return (
    <div className="m-error" role="alert">
      <strong>{t(boundaryMessages, 'title')}</strong>
      <p className="m-error__detail">{t(boundaryMessages, 'body')}</p>
      <p className="m-error__detail">
        {t(boundaryMessages, 'detail')}：{props.error.message}
      </p>
      <Button variant="primary" onClick={() => window.location.reload()}>
        {t(boundaryMessages, 'reload')}
      </Button>
    </div>
  );
}
