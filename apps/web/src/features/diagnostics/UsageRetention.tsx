import { useId, useState } from 'react';
import { Button, Input } from '@marina/ui';
import { useLocale } from '../../lib/i18n/index.ts';
import type { UsageChange } from '../../lib/transport.ts';
import { MAX_RETENTION, retentionEdit } from './usage-period.ts';

interface Props {
  current: number;
  busy: boolean;
  change: (change: UsageChange) => Promise<void>;
}

export function UsageRetention({ current, busy, change }: Props) {
  const en = useLocale() === 'en';
  const [text, setText] = useState(String(current));
  const [acknowledged, setAcknowledged] = useState(false);
  const { days, shorter, canSave } = retentionEdit(current, text, acknowledged);
  const warning = useId();
  return <details className="m-usage__section">
    <summary>{en ? 'Usage retention' : '用量统计保留期'}
      <span>{current}{en ? (current === 1 ? ' day' : ' days') : ' 天'}</span>
    </summary>
    <p className="m-form__hint">{en
      ? 'Ruddan keeps usage statistics for 92 days by default. This period also limits on-demand reads of agent history. Conversations and agent logs stay unchanged.'
      : 'Ruddan 默认保留 92 天用量统计。按需读取智能体历史时也只统计这段时间。原始对话和智能体日志保持不变。'}</p>
    <form className="m-usage__retention" onSubmit={event => {
      event.preventDefault();
      if (canSave && days !== null && !busy) void change({ kind: 'retention', days });
    }}>
      <label>{en ? 'Days to keep (1–365)' : '保留天数（1–365）'}
        <Input type="number" inputMode="numeric" step={1} required min={1} max={MAX_RETENTION} value={text}
          disabled={busy} aria-invalid={days === null} onChange={event => {
            setText(event.target.value);
            setAcknowledged(false);
          }} />
      </label>
      {days === null && <span className="m-error" role="alert">{en ? 'Enter a whole number from 1 to 365.' : '请输入 1 到 365 之间的整数。'}</span>}
      {shorter && <div className="m-form__warning">
        <p id={warning} role="alert">{en
          ? 'Ruddan will permanently remove usage index entries older than ' + days + (days === 1 ? ' day.' : ' days.') + ' Extending retention later cannot restore them.'
          : '将永久清理 ' + days + ' 天前的 Ruddan 用量统计索引，今后延长保留期也无法恢复已清理的统计。'}</p>
        <label><input type="checkbox" checked={acknowledged} required disabled={busy} aria-describedby={warning}
          onChange={event => setAcknowledged(event.target.checked)} />{en ? 'I understand and agree to remove older statistics.' : '我已了解并同意清理旧统计。'}</label>
      </div>}
      <Button type="submit" size="sm" variant={shorter ? 'danger' : 'primary'} disabled={busy || !canSave}>
        {shorter ? (en ? 'Shorten and clear' : '缩短并清理') : (en ? 'Save retention' : '保存保留期')}
      </Button>
    </form>
  </details>;
}
