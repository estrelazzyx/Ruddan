/**
 * 浮层：右滑面板（手机）与居中对话框。
 * 两者都基于原生 <dialog>.showModal()：焦点圈在层内、Esc 关闭、关闭后焦点回到原处，浏览器原生提供。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useId, useRef, type JSX, type MouseEvent, type ReactNode } from 'react';
import { cx } from './primitives.tsx';

export interface OverlayProps {
  open: boolean;
  /** 用户按 Esc 或点遮罩时调用；由父组件决定要不要真的关。 */
  onClose: () => void;
  /** 等父级完成浏览器历史切换再关窗，确保焦点回到入口时可立即重新打开。 */
  historyBacked?: boolean;
  /** 必填：读屏软件靠它念出这一层是什么。 */
  title: ReactNode;
  /** 标题旁的操作，避免把按钮文字一并读成对话框名称。 */
  headerAction?: ReactNode;
  /** 底部操作区，一般放「取消」「确定」。 */
  footer?: ReactNode;
  className?: string;
  children?: ReactNode;
}

interface BaseDialogProps extends OverlayProps {
  kind: 'dialog' | 'sheet';
  extraClassName?: string;
}

function BaseDialog(props: BaseDialogProps): JSX.Element {
  const { kind, open, onClose, title, footer, extraClassName, className, children } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);

  // 只有点在盒子外面（也就是遮罩上）才关闭；面板内的空白处点了不关。
  const handleBackdropClick = (event: MouseEvent<HTMLDialogElement>): void => {
    // 键盘激活子控件时点击坐标可能是 (0, 0)。原生遮罩的点击目标是 dialog 自己。
    if (event.target !== event.currentTarget) return;
    const box = event.currentTarget.getBoundingClientRect();
    const inside =
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (!inside) onClose();
  };

  return (
    <dialog
      ref={ref}
      className={cx(`m-${kind}`, extraClassName, className)}
      aria-labelledby={titleId}
      onCancel={event => {
        // 连续按 Esc 时，浏览器可能不允许阻止关闭。此时只在原生 close 中后退一次。
        if (!props.historyBacked || !event.cancelable || event.defaultPrevented || event.target !== event.currentTarget) return;
        event.preventDefault();
        if (open) onClose();
      }}
      onClose={event => {
        // 原生 close 是异步事件。快速后退再前进可能已经在同一节点重新打开面板。
        if (open && event.target === event.currentTarget && !event.currentTarget.open) onClose();
      }}
      onClick={handleBackdropClick}
    >
      {open ? (
        <>
          <header className={`m-${kind}__header`}>
            <h2 id={titleId} className={`m-${kind}__title`}>
              {title}
            </h2>
            {props.headerAction}
          </header>
          <div className={`m-${kind}__body`}>{children}</div>
          {footer ? <footer className={`m-${kind}__footer`}>{footer}</footer> : null}
        </>
      ) : null}
    </dialog>
  );
}

export function Dialog(props: OverlayProps): JSX.Element {
  return <BaseDialog {...props} kind="dialog" />;
}

export interface SheetProps extends OverlayProps {
  /** 手机默认从底部弹出；平板与桌面从右侧滑入。 */
  side?: 'right' | 'bottom';
}

export function Sheet(props: SheetProps): JSX.Element {
  const { side, className, ...rest } = props;
  return <BaseDialog {...rest} kind="sheet" extraClassName={cx(side === 'bottom' && 'm-sheet--bottom', className)} />;
}
