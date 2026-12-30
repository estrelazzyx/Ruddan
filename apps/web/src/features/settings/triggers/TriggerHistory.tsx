import { useEffect, useRef } from 'react';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import { openListedThread } from '../../../lib/thread-return.ts';
import type { TriggerRun } from '../../../lib/transport.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { FlowProgress, type GateProps } from './FlowProgress.tsx';
import { instant, stateName } from './labels.ts';

export function TriggerHistory({ runs, ...gate }: GateProps & { runs: TriggerRun[] }) {
  const en = useLocale() === 'en';
  const [last, remember] = useVisitState('triggerRun', '', 'settings.triggers');
  const returning = useRef(last);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!returning.current || !root.current) return;
    const frame = requestAnimationFrame(() => {
      const row = [...root.current?.querySelectorAll<HTMLAnchorElement>('[data-trigger-row]') ?? []]
        .find(a => a.dataset.triggerRow === returning.current);
      returning.current = '';
      remember('');
      if (!row || document.querySelector('dialog[open]')) return;
      for (let more = row.closest('details'); more; more = more.parentElement?.closest('details') ?? null) more.open = true;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [remember]);
  if (!runs.length) return null;

  function row(run: TriggerRun) {
    const label = run.kind === 'webhook' ? 'Webhook' : run.kind === 'catchUp' ? (en ? 'Catch-up' : '补跑') : (en ? 'Scheduled' : '定时');
    const time = instant(run.scheduledAt, en);
    return <div className="m-triggers__run" key={run.id} data-run-state={run.state}>
      {run.threadId ? <Link to={'/threads/' + encodeURIComponent(run.threadId) + '?from=triggers'}
        data-trigger-row={run.id} onClick={e => { if (openListedThread(e)) remember(run.id); }}>
        {run.name}<small>{label} · {time}</small>
      </Link> : <span>{run.name}<small>{label} · {time}</small></span>}
      <span className="m-triggers__state">{run.state === 'cancelled' && run.flow?.remainingCancelled
        ? (en ? 'Remaining steps cancelled' : '后续步骤已取消') : stateName(run.state, en)}</span>
      {run.flow && <FlowProgress id={run.id} flow={run.flow} remember={remember} {...gate} />}
    </div>;
  }
  // 尚待处理的步骤不应被较新的运行折叠。
  const visible = runs.filter((run, i) => i < 5 || run.flow?.pending);
  const earlier = runs.slice(5).filter(run => !run.flow?.pending);
  return <section ref={root} className="m-triggers__history">
    <h3>{en ? 'Recent runs' : '最近运行'}</h3>
    {visible.map(row)}
    {earlier.length > 0 && <details><summary>{en ? 'Earlier runs' : '更早的记录'}</summary>{earlier.map(row)}</details>}
  </section>;
}
