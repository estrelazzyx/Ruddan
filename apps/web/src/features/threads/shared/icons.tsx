/**
 * 极简线性图标：16 × 16，线条跟随文字颜色，不引图标库（DP-15）。
 * 图标一律对读屏隐藏，含义由旁边的文字或 aria-label 给出。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { JSX, ReactNode } from 'react';
import { cx } from '@marina/ui';

function Svg(props: { name: string; className?: string; filled?: boolean; children: ReactNode }): JSX.Element {
  return (
    <svg
      className={cx('m-icon', props.className)}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill={props.filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      focusable="false"
    >
      <title>{props.name}</title>
      {props.children}
    </svg>
  );
}

export function PinIcon(props: { className?: string }): JSX.Element {
  return (
    <Svg name="置顶" className={props.className}>
      <path d="M5.5 2h5l-.8 4.2 2.8 2.3v1H8.8v4L8 14.5l-.8-1v-4H3.5v-1l2.8-2.3z" />
    </Svg>
  );
}

export function TerminalIcon(): JSX.Element {
  return (
    <Svg name="终端">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <path d="m4.5 6.5 2 2-2 2M8 10.5h3.5" />
    </Svg>
  );
}

export function HistoryIcon(): JSX.Element {
  return (
    <Svg name="检查点">
      <path d="M2.5 8a5.5 5.5 0 1 1 1.6 3.9M2.5 12V8.5H6M8 5.5V8l2 1.2" />
    </Svg>
  );
}

export function StopIcon(): JSX.Element {
  return (
    <Svg name="停止" filled>
      <rect x="4" y="4" width="8" height="8" rx="1.5" stroke="none" />
    </Svg>
  );
}

export function ArchiveIcon(): JSX.Element {
  return (
    <Svg name="归档">
      <path d="M2 3h12v3H2zM3 6v7h10V6M6.5 9h3" />
    </Svg>
  );
}

export function DiffIcon(): JSX.Element {
  return (
    <Svg name="变更">
      <path d="M5 3H3.5A1.5 1.5 0 0 0 2 4.5v9A1.5 1.5 0 0 0 3.5 15H5M11 3h1.5A1.5 1.5 0 0 1 14 4.5v9a1.5 1.5 0 0 1-1.5 1.5H11M6 8h4M8 6v4" />
    </Svg>
  );
}

export function RetryIcon(): JSX.Element {
  return (
    <Svg name="重试">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 4V8h-4" />
    </Svg>
  );
}

export function PlusIcon(): JSX.Element {
  return (
    <Svg name="新建">
      <path d="M8 3v10M3 8h10" />
    </Svg>
  );
}

export function ChevronIcon(props: { className?: string }): JSX.Element {
  return (
    <Svg name="展开" className={props.className}>
      <path d="m4 6 4 4 4-4" />
    </Svg>
  );
}

export function BackIcon(): JSX.Element {
  return (
    <Svg name="返回">
      <path d="M10 3 5 8l5 5" />
    </Svg>
  );
}

export function SnoozeIcon(): JSX.Element {
  return (
    <Svg name="稍后处理">
      <circle cx="8" cy="8.5" r="5" />
      <path d="M8 6v2.5l1.5 1M5 2 3 3.5M11 2l2 1.5" />
    </Svg>
  );
}

export function InboxIcon(): JSX.Element {
  return (
    <Svg name="收件箱">
      <path d="M2.5 9.5v3a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3M2.5 9.5h3.2l.8 1.6h3l.8-1.6h3.2M3.5 3.5h9l1 6M2.5 9.5l1-6" />
    </Svg>
  );
}
