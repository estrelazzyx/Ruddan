import { useEffect, useId, useState } from 'react';
import { Button, Input } from '@marina/ui';
import { useLocale } from '../../lib/i18n/index.ts';
import type { UsageRow } from '../../lib/transport.ts';
import { conflicts, emptyAlias, parseAlias, providerLabel, readAliases, type Alias } from './usage-aliases.ts';

export function useUsageAliases(environmentId?: string) {
  const key = environmentId ? 'marina.usage.aliases.' + environmentId : null;
  const [saved, setSaved] = useState<{ key: string; rules: Alias[] } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    if (!key) { setSaved(null); return; }
    function read() {
      if (!key) return;
      try { setSaved({ key, rules: readAliases(localStorage.getItem(key)) }); }
      catch { setSaved({ key, rules: [] }); setFailed(true); }
    }
    function sync(event: StorageEvent) { if (event.key === key || event.key === null) read(); }
    read();
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [key]);
  if (!key || saved?.key !== key) return null;
  function save(rules: Alias[]) {
    if (!key) return false;
    try {
      if (rules.length) localStorage.setItem(key, JSON.stringify(rules));
      else localStorage.removeItem(key);
      setSaved({ key, rules });
      setFailed(false);
      return true;
    } catch {
      setFailed(true);
      return false;
    }
  }
  return { rules: saved.rules, save, failed };
}

type Props = NonNullable<ReturnType<typeof useUsageAliases>> & { rows: UsageRow[] };

export function UsageAliases({ rows, rules, save, failed }: Props) {
  const en = useLocale() === 'en';
  const [fields, setFields] = useState(emptyAlias);
  const id = useId();
  const rule = parseAlias(fields);
  const duplicate = rule && conflicts(rules, rule);
  const full = rules.length >= 256;
  const complete = fields.provider.trim() && fields.preview.trim() && fields.release.trim();
  const issue = failed ? (en ? 'Allow site storage to save display rules.' : '请允许本站使用浏览器存储，以保存合并设置。')
    : full ? (en ? 'Remove a rule to add another.' : '合并规则已满，请先移除一条。')
    : duplicate ? (en ? 'A preview can have only one release. Chained rules are not supported.' : '一个预览名只能对应一个正式名，正式名不能再用作预览名。')
    : complete && !rule ? (en ? 'Check the IDs and use two different model names.' : '请检查标识，并使用两个不同的模型名。') : '';
  const provider = fields.provider.trim();
  const matching = rows.filter(row => row.provider === provider);
  const models = matching.filter(row => row.label === providerLabel({ ...fields, provider, instance: fields.instance.trim() })).map(row => row.model);
  const field = (name: keyof Alias, title: string, options: string[], placeholder: string) =>
    <label>{title}
      <Input value={fields[name]} list={id + name} maxLength={name === 'provider' ? 64 : 128}
        required={name !== 'instance'} autoComplete="off" spellCheck={false} placeholder={placeholder}
        onChange={event => setFields({ ...fields, [name]: event.target.value })} />
      <datalist id={id + name}>{[...new Set(options)].filter(o => o && o !== 'unknown').map(o => <option key={o} value={o} />)}</datalist>
    </label>;
  return <details className="m-usage__section">
    <summary>{en ? 'Group model names' : '合并模型名'}<span>{rules.length}</span></summary>
    <p className="m-form__hint">{en
      ? 'Group preview usage under a release for this provider and instance. Prices stay separate. Rules are saved only in this browser.'
      : '将同一提供方和实例的预览版用量归到正式名下。各模型仍按原单价估算，合并规则仅保存在此浏览器。'}</p>
    {rules.map(r => <div className="m-usage__item" key={JSON.stringify(r)}>
      <div><strong>{providerLabel(r)}</strong><code>{r.preview} → {r.release}</code></div>
      <Button size="sm" onClick={() => save(rules.filter(other => other !== r))}>{en ? 'Ungroup' : '取消合并'}</Button>
    </div>)}
    <form className="m-usage__form m-usage__aliases" onSubmit={event => {
      event.preventDefault();
      if (rule && !duplicate && !full && save([...rules, rule])) setFields(emptyAlias);
    }}>
      {field('provider', en ? 'Provider ID' : '提供方标识', rows.map(r => r.provider ?? ''), 'codex')}
      {field('instance', en ? 'Instance ID (optional)' : '实例标识（可选）', matching.filter(r => r.label.startsWith(provider + ' · ')).map(r => r.label.slice(provider.length + 3)),
        en ? 'Leave blank for default only' : '留空仅匹配默认实例')}
      {field('preview', en ? 'Preview name' : '预览名', models, 'model-v1-preview')}
      {field('release', en ? 'Release name' : '正式名', models, 'model-v1')}
      {issue && <span role="alert" className="m-error">{issue}</span>}
      <Button size="sm" type="submit" disabled={!rule || !!duplicate || full}>{en ? 'Group names' : '合并显示'}</Button>
    </form>
  </details>;
}
