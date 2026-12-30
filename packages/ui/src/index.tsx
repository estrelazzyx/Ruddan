/**
 * @marina/ui 的入口。供 Web、桌面、手机共用（FR-OPS）。
 * 引入本模块会一并引入 tokens.css 与 ui.css。
 *
 * 相对路径 import 一律带扩展名。
 */
import './tokens.css';
import './ui.css';

export {
  Badge,
  Button,
  Card,
  IconButton,
  Input,
  Spinner,
  Switch,
  Textarea,
  cx,
  type BadgeProps,
  type ButtonProps,
  type ButtonSize,
  type ButtonVariant,
  type CardProps,
  type IconButtonProps,
  type SpinnerProps,
  type SwitchProps,
  type Tone,
} from './primitives.tsx';

export { Dialog, Sheet, type OverlayProps, type SheetProps } from './overlays.tsx';

export { EmptyState, ToastProvider, useToast, type ToastApi, type ToastInput, type ToastTone } from './feedback.tsx';
