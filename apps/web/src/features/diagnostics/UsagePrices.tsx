import { useId, useState } from 'react';
import { Button, Dialog, Input } from '@marina/ui';
import { useLocale } from '../../lib/i18n/index.ts';
import type { UsageChange, UsagePrice } from '../../lib/transport.ts';
import { parsePrice, priceFields, validModel, validProvider } from './usage.ts';

export type PriceTarget = Pick<UsagePrice, 'provider' | 'model'>;

export function PriceList({ prices, edit, busy }: {
  prices: UsagePrice[]; edit: (target: PriceTarget) => void; busy: boolean;
}) {
  const en = useLocale() === 'en';
  return <details className="m-usage__section">
    <summary>{en ? 'Custom model prices' : '自定义模型单价'}<span>{prices.length}</span></summary>
    <div className="m-usage__item">
      <span className="m-form__hint">{en ? 'Prices in USD per million tokens apply to both views.' : '按每百万 token 的美元单价估算，两个视图都使用此设置。'}</span>
      <Button size="sm" disabled={busy} onClick={() => edit({ provider: '', model: '' })}>
        {en ? 'Add price' : '添加单价'}
      </Button>
    </div>
    {prices.map(rate => <div className="m-usage__item" key={JSON.stringify([rate.provider, rate.model])}>
      <div><strong>{rate.provider} · {rate.model}</strong>
        <div className="m-usage__meta">
          <span>{en ? 'Input' : '输入'} ${rate.input}</span>
          <span>{en ? 'Output' : '输出'} ${rate.output}</span>
          {rate.cached != null && <span>{en ? 'Cache read' : '缓存读取'} ${rate.cached}</span>}
          {rate.cacheWrite != null && <span>{en ? 'Cache write' : '缓存写入'} ${rate.cacheWrite}</span>}
        </div>
      </div>
      <Button size="sm" disabled={busy} onClick={() => edit(rate)}>{en ? 'Edit' : '编辑'}</Button>
    </div>)}
  </details>;
}

export function PriceDialog({ target, prices, change, close, busy, error }: {
  target: PriceTarget; prices: UsagePrice[]; change: (change: UsageChange) => Promise<void>; close: () => void;
  busy: boolean; error: string;
}) {
  const en = useLocale() === 'en';
  const form = useId();
  const entry = prices.find(p => p.provider === target.provider && p.model === target.model);
  const [fields, setFields] = useState(() => priceFields(target.provider, target.model, entry));
  const locked = !!target.provider;
  const duplicate = !locked && prices.some(p => p.provider === fields.provider.trim() && p.model === fields.model.trim());
  const value = parsePrice(fields);
  const full = !entry && prices.length >= 256;
  const invalidName = (fields.provider && !validProvider(fields.provider.trim())) || (fields.model && !validModel(fields.model.trim()));
  const issue = error || (duplicate ? (en ? 'This model already has a custom price. Edit it in the price list.' : '此模型已有自定义单价，请在单价列表中编辑。')
    : full ? (en ? 'The 256-price limit has been reached. Restore an existing price first.' : '已有 256 条自定义单价。请先将一项恢复默认。')
    : invalidName ? (en ? 'Enter valid provider and model IDs. Missing IDs cannot be priced.' : '请使用有效的提供方和模型标识。不能为未知型号设置统一单价。')
    : '');
  const rows = [
    ['input', en ? 'Input' : '输入'], ['output', en ? 'Output' : '输出'],
    ['cached', en ? 'Cache read' : '缓存读取'], ['cacheWrite', en ? 'Cache write' : '缓存写入'],
  ] as const;
  const field = (key: keyof typeof fields) => ({
    value: fields[key], onChange: (event: React.ChangeEvent<HTMLInputElement>) => setFields({ ...fields, [key]: event.target.value }),
    disabled: busy, autoComplete: 'off',
  });
  return <Dialog open className="m-usage__dialog" title={en ? 'Custom model price' : '自定义模型单价'} onClose={close} footer={<>
    {entry && <Button variant="ghost" disabled={busy} onClick={() => void change({
      kind: 'price', provider: entry.provider, model: entry.model, price: null,
    })}>{en ? 'Restore default' : '恢复默认'}</Button>}
    <Button disabled={busy} onClick={close}>{en ? 'Cancel' : '取消'}</Button>
    <Button type="submit" form={form} variant="primary" loading={busy} disabled={!value || duplicate || full}>
      {en ? 'Save price' : '保存单价'}
    </Button>
  </>}>
    <form id={form} className="m-usage__form" onSubmit={event => {
      event.preventDefault();
      if (!value || duplicate || full || busy) return;
      const { provider, model, ...price } = value;
      void change({ kind: 'price', provider, model, price });
    }}>
      <label>{en ? 'Provider ID' : '提供方标识'}
        <Input {...field('provider')} required readOnly={locked} maxLength={64} placeholder="codex"
          aria-invalid={!!fields.provider && !validProvider(fields.provider.trim())} />
      </label>
      <label>{en ? 'Model ID' : '模型标识'}
        <Input {...field('model')} required readOnly={locked} maxLength={128} placeholder="model-v1"
          aria-invalid={!!fields.model && !validModel(fields.model.trim())} />
      </label>
      {!locked && <p className="m-form__hint">{en
        ? 'Start with a letter or digit. Use lowercase letters, digits and . _ - for provider IDs. Model IDs also accept capitals and : / +.'
        : '标识以英文字母或数字开头。提供方可用小写英文、数字和 . _ -，模型还支持大写英文和 : / +。'}</p>}
      <p className="m-form__hint">{en
        ? 'USD per million tokens, from 0 to 1,000,000. Blank cache rates use the input price.'
        : '每百万 token 的美元单价，范围 0 到 1,000,000。缓存单价留空时按输入单价估算。'}</p>
      {rows.map(([key, label]) => {
        const optional = key === 'cached' || key === 'cacheWrite';
        return <label key={key}>{label}{optional ? (en ? ' (optional)' : '（可选）') : ''}
          <Input {...field(key)} type="number" inputMode="decimal" step="any" min={0} max={1000000} required={!optional} />
        </label>;
      })}
      {entry && <p className="m-form__hint">{en ? 'Restoring removes this price. Models without a reference price will show as unpriced.'
        : '恢复默认会移除这条单价。没有参考价的模型会显示为未定价。'}</p>}
      {issue && <span className="m-error" role="alert">{issue}</span>}
    </form>
  </Dialog>;
}
