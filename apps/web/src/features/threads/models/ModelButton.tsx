import { useEffect, useRef, useState, type ComponentType } from 'react';
import { useToast } from '@marina/ui';
import { AgentMark, Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { driverName, effortName, isClaudeAlias, modelName, type ModelChoice, type ModelSource } from './choice.ts';
import type { PickerMode } from './sources.ts';
import './ModelButton.css';

export interface ButtonProps {
  value: ModelChoice;
  current: ModelSource;
  reported?: string;
  variant: PickerMode;
  onHistory?: () => void;
  sources?: ModelSource[];
  disabled?: boolean;
  onPick: (selection: ModelChoice, source: ModelSource) => void;
}

export interface PickerProps extends ButtonProps {
  anchor: HTMLButtonElement;
  onClose: () => void;
}

export function ModelButton(props: ButtonProps) {
  const { current, disabled, value: { driverId, model, effort } } = props;
  const en = useLocale() === 'en';
  const { toast } = useToast();
  const [Picker, setPicker] = useState<ComponentType<PickerProps> | null>(null);
  const [busy, setBusy] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const auto = driverId === 'claude' && !!model && isClaudeAlias(model);
  const name = model ? modelName(model) + (auto ? (en ? ' · Auto' : ' · 自动') : '')
    : driverName(driverId, en) + (driverId === 'claude' ? (en ? ' · Default' : ' · 默认') : '');
  const last = props.reported && driverId === 'claude' && (!model || auto) ? props.reported : undefined;
  const shown = last ? modelName(last) : name;
  const level = effort && effortName(effort, en, driverId);
  const title = [(en ? 'Select model' : '选择模型'), driverName(driverId, en),
    current.instanceId && current.driverId === driverId && current.instanceId === props.value.instanceId && current.label,
    model ? name : (en ? 'App default' : '程序默认'), model && name !== model && model, level,
    last && (en ? 'Last turn · ' : '上轮实际 · ') + last].filter(Boolean).join(' · ');
  useEffect(() => { if (disabled) setPicker(null); }, [disabled]);
  const show = async () => {
    if (busy || disabled || Picker) return;
    setBusy(true);
    try {
      const module = await import('./ModelPicker.tsx');
      if (anchor.current?.isConnected && !anchor.current.disabled) setPicker(() => module.default);
    } catch {
      if (anchor.current) toast({ title: en ? 'Model list unavailable. Click to retry.' : '模型菜单加载失败，请点击重试。', tone: 'danger' });
    } finally { setBusy(false); }
  };
  return <>
    <button type="button" className="m-model-button" ref={anchor} title={title} aria-label={title} aria-haspopup="dialog"
      data-model-picker="" data-driver={driverId} data-instance={props.value.instanceId ?? ''} data-model={model ?? ''} data-current-effort={effort ?? ''} aria-expanded={!!Picker} aria-busy={busy} disabled={disabled} onClick={() => void show()}>
      <AgentMark id={driverId} size={16} /><span className="m-model-button__name">{driverId === 'claude' && (model || last) && shown.startsWith('Claude ')
        ? <><span className="m-model-button__brand">Claude </span>{shown.slice(7)}</> : shown}</span>
      {last && !level && <span className="m-model-button__effort" data-reported-model={last}>{en ? 'Auto' : '自动'}</span>}
      {level && <span className="m-model-button__effort">{level}</span>}
      <Icon name="down" size={13} />
    </button>
    {Picker && anchor.current && !disabled && <Picker {...props} anchor={anchor.current} onClose={() => setPicker(null)} />}
  </>;
}
