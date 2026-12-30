/**
 * 设置页里的两种小件：一行设置（左边名称与说明、右边控件）与一条失败提示。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useId, type JSX, type ReactNode } from 'react';
import { Button } from '@marina/ui';
import type { TransportError } from '../../lib/transport.ts';

/** children 是一个函数：拿到这一行的 id，交给控件，名称与说明就能被读屏软件念出来。 */
export function SettingRow(props: { setting?: string; label: string; hint?: string; children: (id: string) => ReactNode }): JSX.Element {
  const id = useId();
  return (
    <div className="m-set-row" data-setting={props.setting}>
      <div className="m-set-row__text">
        <span className="m-set-row__label" id={`${id}-label`}>
          {props.label}
        </span>
        {props.hint ? (
          <span className="m-set-row__hint" id={`${id}-hint`}>
            {props.hint}
          </span>
        ) : null}
      </div>
      <div className="m-set-row__control">{props.children(id)}</div>
    </div>
  );
}

/** 设给 SettingRow 里的 select，让名称与说明跟着控件走。 */
export function rowSelectProps(id: string, hasHint: boolean): { id: string; 'aria-labelledby': string; 'aria-describedby'?: string } {
  return { id, 'aria-labelledby': `${id}-label`, ...(hasHint ? { 'aria-describedby': `${id}-hint` } : {}) };
}

/** 保存没成功时显示服务端给的原因；给不出原因的那一步（比如取数）带上重试。 */
export function FailureNotice(props: {
  error: TransportError | null;
  label: string;
  retryLabel?: string;
  onRetry?: () => void;
}): JSX.Element | null {
  if (!props.error) return null;
  return (
    <div className="m-error" role="alert">
      <span>{props.label}</span>
      <p className="m-error__detail">{props.error.message}</p>
      {props.onRetry ? <Button onClick={props.onRetry}>{props.retryLabel}</Button> : null}
    </div>
  );
}
