/**
 * 基础组件：按钮、徽标、卡片、开关、输入框、转圈。
 * 样式在 ui.css，只用 tokens.css 里的令牌。
 *
 * 相对路径 import 一律带扩展名。
 */
import {
  useId,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type JSX,
  type ReactNode,
  type Ref,
  type TextareaHTMLAttributes,
} from 'react';

/** 把非空的类名拼起来。 */
export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 进行中：按钮禁用并转圈，文案保持可见，宽度不跳。 */
  loading?: boolean;
  /** 撑满父容器，手机底部的操作栏用。 */
  fullWidth?: boolean;
}

/** 默认 type="button"，避免在表单里误触发提交。 */
export function Button(props: ButtonProps): JSX.Element {
  const { variant = 'secondary', size = 'md', loading = false, fullWidth = false, className, children, disabled, type = 'button', ...rest } = props;
  return (
    <button
      {...rest}
      type={type}
      className={cx('m-btn', `m-btn--${variant}`, `m-btn--${size}`, fullWidth && 'm-btn--block', loading && 'is-loading', className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
    >
      {loading ? <Spinner /> : null}
      {children}
    </button>
  );
}

export interface IconButtonProps extends ButtonProps {
  /** 必填：读屏软件靠它知道这个图标按钮是干什么的。 */
  label: string;
}

export function IconButton(props: IconButtonProps): JSX.Element {
  const { label, className, children, ...rest } = props;
  return (
    <Button {...rest} className={cx('m-btn--icon', className)} aria-label={label}>
      {children}
    </Button>
  );
}

export interface BadgeProps {
  tone?: Tone;
  className?: string;
  children: ReactNode;
}

export function Badge(props: BadgeProps): JSX.Element {
  const { tone = 'neutral', className, children } = props;
  return <span className={cx('m-badge', `m-badge--${tone}`, className)}>{children}</span>;
}

export interface CardProps {
  className?: string;
  /** 默认带内边距。 */
  padded?: boolean;
  children: ReactNode;
}

export function Card(props: CardProps): JSX.Element {
  const { className, padded = true, children } = props;
  return <section className={cx('m-card', padded && 'm-card--padded', className)}>{children}</section>;
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** 必填：读屏软件靠它知道这个开关管什么。 */
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}

/** 用 role="switch" 的按钮实现，键盘与读屏都能用。 */
export function Switch(props: SwitchProps): JSX.Element {
  const { checked, onChange, label, description, disabled = false } = props;
  const id = useId();
  return (
    // 包一层 label，点文字也能切换。
    <label className="m-switch">
      <button
        type="button"
        role="switch"
        className="m-switch__control"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={description ? `${id}-desc` : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span className="m-switch__thumb" />
      </button>
      <span className="m-switch__text">
        <span id={`${id}-label`} className="m-switch__label">
          {label}
        </span>
        {description ? (
          <span id={`${id}-desc`} className="m-switch__desc">
            {description}
          </span>
        ) : null}
      </span>
    </label>
  );
}

/** ref 会原样交给 input（React 19 里 ref 就是普通属性），调用方可以自己聚焦或量高度。 */
export function Input(props: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }): JSX.Element {
  const { className, ...rest } = props;
  return <input {...rest} className={cx('m-input', className)} />;
}

export function Textarea(
  props: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> },
): JSX.Element {
  const { className, ...rest } = props;
  return <textarea {...rest} className={cx('m-textarea', className)} />;
}

export interface SpinnerProps {
  /** 读屏软件读到的说明；不传时对读屏隐藏。 */
  label?: string;
}

export function Spinner(props: SpinnerProps): JSX.Element {
  const { label } = props;
  return <span className="m-spinner" role={label ? 'status' : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;
}
