import { Badge, Button } from '@marina/ui';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import type { UsageRow, UsageSummary } from '../../lib/transport.ts';
import { formatCompact, formatRelativeTime } from '../threads/shared/format.ts';
import { diagnosticsMessages as messages } from './messages.ts';
import { dollars, limitLabel, providers, usageTotals, validModel, validProvider } from './usage.ts';
import { groupUsage, type Alias } from './usage-aliases.ts';
import type { PriceTarget } from './UsagePrices.tsx';

export function UsageReport({ summary, now, edit, rules }: {
  summary: UsageSummary; rules: Alias[]; now: number; edit?: (target: PriceTarget) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const en = locale === 'en';
  const count = (n: number) => formatCompact(n, locale);
  const { input, output, cost, unpriced } = usageTotals(summary.byProvider);
  const partial = unpriced > 0 && cost !== null;
  const withCache = summary.byProvider.some(row => row.cachedTokens || row.cacheWriteTokens);
  const cacheMetrics = (item: Pick<UsageRow, 'cachedTokens' | 'cacheWriteTokens' | 'cacheWrite1hTokens'>) => <>
    {!!item.cachedTokens && <span>{en ? 'Cache read' : '缓存读取'} {count(item.cachedTokens)}</span>}
    {!!item.cacheWriteTokens && <span>{en ? 'Cache write' : '缓存写入'} {count(item.cacheWriteTokens)}
      {!!item.cacheWrite1hTokens && (en ? ' (including ' + count(item.cacheWrite1hTokens) + ' with 1h TTL)'
        : '（其中 1 小时缓存 ' + count(item.cacheWrite1hTokens) + '）')}</span>}
  </>;
  const priceAction = (item: UsageRow) => {
    const { provider, model, priceSource } = item;
    const source = priceSource === 'custom' ? (en ? 'Custom' : '自定义')
      : priceSource === 'builtin' ? (en ? 'Reference rate' : '参考价') : null;
    return <div className="m-usage__actions">
      {source && <Badge tone={priceSource === 'custom' ? 'accent' : 'neutral'}>{source}</Badge>}
      {edit && provider && validProvider(provider) && validModel(model) &&
        <Button size="sm" title={item.label + ' · ' + model} onClick={() => edit({ provider, model })}>
          {en ? 'Set price' : '设置单价'}
        </Button>}
    </div>;
  };
  return <>
    {summary.source === 'history' && summary.drift?.length ? <div role="alert" className="m-form__warning">
      <strong>{en ? 'Usage discrepancy above 5%' : '用量记录偏差超过 5%'}</strong>
      <p>{en ? 'Ruddan recorded more tokens than the CLI log for a matched session and model. Check the records before drawing billing conclusions.'
        : '同一会话、同一模型的 Ruddan 记录高于命令行日志。请核对记录，实际费用以账单为准。'}</p>
      <ul>{summary.drift.map(({ provider, model, metric, marinaTokens, historyTokens }) =>
        <li key={provider + ':' + model + ':' + metric}>{providers[provider]} · {model} · {metric === 'input'
          ? t(messages, 'colInput') : t(messages, 'colOutput')} · Ruddan {count(marinaTokens)} / CLI {count(historyTokens)}</li>)}</ul>
    </div> : null}
    {summary.scans?.length ? <div className="m-usage__scans">
      {summary.scans.map(scan => <span key={scan.provider}>
        <strong>{providers[scan.provider]}</strong> · {scan.missing ? (en ? 'Directory unavailable' : '未找到历史目录')
          : en ? count(scan.files) + ' files' : count(scan.files) + ' 个文件'}
        {scan.skipped > 0 && (en ? ' · Skipped ' : ' · 跳过 ') + count(scan.skipped)}
        {scan.truncated && (en ? ' · Scan limit reached' : ' · 已达扫描上限')}
      </span>)}
    </div> : null}
    {(summary.truncated || summary.scans?.some(scan => scan.truncated || scan.skipped > 0)) &&
      <p className="m-form__warning" role="status">{en ? 'Some records were skipped. Totals cover the available records only.'
        : '部分记录未能读取，以下仅统计已读取的记录。'}</p>}
    {summary.byProvider.length ? <>
      <dl className="m-usage__totals">
        <div><dt>{t(messages, 'colInput')}</dt><dd>{count(input)}</dd></div>
        <div><dt>{t(messages, 'colOutput')}</dt><dd>{count(output)}</dd></div>
        <div><dt>{partial ? (en ? 'Priced subtotal' : '已定价小计') : t(messages, 'colCost')}</dt>
          <dd>{dollars(cost, locale)}</dd></div>
      </dl>
      {unpriced > 0 && <p className="m-form__hint">{en
        ? 'Models without prices are excluded from the estimate (' + unpriced + ').'
        : '有 ' + unpriced + ' 项未定价，费用估算未计入这些用量。'}</p>}
      <ul className="m-usage__rows">
        {groupUsage(summary.byProvider, rules).map((group, index) => {
          const row = group.original;
          const context = row?.contextUsedPct;
          const subtotal = group.cost !== null && group.unpriced > 0;
          return <li key={JSON.stringify([group.members[0]?.provider, group.label, group.model, index])}>
            <div className="m-usage__model">
              <strong>{group.model && group.model !== 'unknown' ? group.model : (en ? 'Unknown model' : '未知模型')}</strong>
              <span>{group.label === 'unknown' ? (en ? 'Unknown provider' : '未知提供方') : group.label}</span>
            </div>
            <dl className="m-usage__metrics">
              <div><dt>{t(messages, 'colInput')}</dt><dd>{count(group.input)}</dd></div>
              <div><dt>{t(messages, 'colOutput')}</dt><dd>{count(group.output)}</dd></div>
              <div><dt>{subtotal ? (en ? 'Priced subtotal' : '已定价小计') : t(messages, 'colCost')}</dt><dd>{dollars(group.cost, locale)}</dd></div>
            </dl>
            {row ? priceAction(row) : <div className="m-usage__actions">
              <Badge tone={subtotal ? 'warning' : 'neutral'}>{subtotal ? (en ? 'Partly priced' : '部分未定价') : (en ? 'Grouped' : '合并显示')}</Badge>
            </div>}
            {(!!group.cachedTokens || !!group.cacheWriteTokens || context != null) &&
              <div className="m-usage__meta">
                {cacheMetrics(group)}
                {context != null && <span>{en ? 'Context used' : '上下文占用'} {count(context)}%</span>}
              </div>}
            {!row && <details className="m-usage__members">
              <summary>{en ? 'Original models and prices' : '原模型与单价'} · {group.members.length}</summary>
              {group.members.map((item, i) => <div className="m-usage__item" key={item.model + i}>
                <div><strong>{item.model}</strong>
                  <div className="m-usage__meta">
                    <span>{t(messages, 'colInput')} {count(item.inputTokens)}</span>
                    <span>{t(messages, 'colOutput')} {count(item.outputTokens)}</span>
                    <span>{dollars(item.estCostUsd, locale)}</span>
                    {cacheMetrics(item)}
                    {item.contextUsedPct != null && <span>{en ? 'Context used' : '上下文占用'} {count(item.contextUsedPct)}%</span>}
                  </div>
                </div>
                {priceAction(item)}
              </div>)}
            </details>}
          </li>;
        })}
      </ul>
      {withCache && <p className="m-form__hint">{en ? 'Input counts include cache reads and writes.' : '输入量已包含缓存读取和写入。'}</p>}
    </> : <p className="m-form__hint">{t(messages, 'usageEmpty')}</p>}
    {summary.limits.length > 0 && <>
      <h3 className="m-diag__sub">{t(messages, 'limitsTitle')}</h3>
      <ul className="m-diag__limits">
        {summary.limits.map((limit, index) => <li key={limit.label + index}>
          <div className="m-diag__limit-head">
            <span>{limitLabel(limit.label, locale)}</span>
            <span>{Math.round(limit.usedPct)}%
              {limit.resetAt !== null && <time dateTime={new Date(limit.resetAt).toISOString()}>
                {' · '}{t(messages, 'limitReset', { time: formatRelativeTime(limit.resetAt, now, locale) })}
                {' · '}{new Date(limit.resetAt).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </time>}
            </span>
          </div>
          <progress className="m-diag__bar" max={100} value={Math.min(100, Math.max(0, limit.usedPct))} aria-hidden />
        </li>)}
      </ul>
    </>}
  </>;
}
