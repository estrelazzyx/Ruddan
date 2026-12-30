import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { AgentMark, Icon, ProjectMark } from '../../../app/shell/Icon.tsx';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { ThreadSummary } from '../../../lib/transport.ts';
import { listModels } from '../models/catalog.ts';
import { driverName, fromThread, type ModelChoice } from '../models/choice.ts';
import { useThreadDirectory } from '../shared/useThreadDirectory.ts';
import { clearMention, mentionRange, type MentionRange } from './mentions.ts';

interface Props {
  area: RefObject<HTMLTextAreaElement | null>;
  thread: ThreadSummary | null;
  enabled: boolean;
  offerModels: boolean;
  references: ThreadSummary[];
  value: string;
  edit: (value: string) => void;
  reference: (thread: ThreadSummary) => void;
  pick: (choice: ModelChoice) => void;
}
type Suggestion =
  | { kind: 'thread'; key: string; title: string; item: ThreadSummary }
  | { kind: 'model'; key: string; title: string; item: ModelChoice };

export function useMentions(props: Props) {
  const { area, thread, enabled, value, references, edit } = props;
  const transport = useTransport();
  const en = useLocale() === 'en';
  const uid = useId();
  const [range, setRange] = useState<MentionRange | null>(null);
  const [manual, setManual] = useState(false);
  const [highlight, setHighlight] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const opened = Boolean(enabled && (range || manual));
  const canUseThread = references.length < 5 && transport.supports('thread.list');
  const offerModels = props.offerModels && thread?.provider.capabilities.supportsTurnModel;
  const result = useThreadDirectory(opened && canUseThread);
  const term = range?.query.toLowerCase() ?? '';
  const models: Suggestion[] = [];
  if (opened && offerModels && thread) {
    const { capabilities, instanceId, label } = thread.provider;
    const source = { capabilities, instanceId, label, driverId: thread.driverId };
    for (const row of listModels(source, fromThread(thread), [], en, term)) {
      if (row.custom || !row.model) continue;
      models.push({ kind: 'model', key: 'model-' + row.key, item: row, title: row.name });
    }
  }
  const threads = (result.data?.threads ?? []).flatMap((item): Suggestion[] => {
    if (item.id === thread?.id || item.isArchived || item.provider.capabilities.output === 'terminal' ||
        references.some(ref => ref.id === item.id)) return [];
    if (term && ![item.title, item.projectTitle, item.branch, item.id].some(s => s?.toLowerCase().includes(term))) return [];
    return [{ kind: 'thread', key: 'thread-' + item.id, title: item.title, item }];
  });
  const rows = term ? [...models, ...threads] : [...threads.slice(0, 5), ...models.slice(0, 4), ...threads.slice(5)];
  const index = rows.findIndex(row => row.key === highlight);
  const id = index < 0 ? undefined : uid + '-' + index;
  const label = offerModels ? en ? 'Models and threads' : '模型与线程' : en ? 'Reference thread' : '引用线程';
  const close = () => { setManual(false); setRange(null); setHighlight(null); };
  const toggle = () => {
    if (opened) { close(); return; }
    setManual(true);
    area.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!enabled) close();
    if (!opened) return;
    const outside = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (el === area.current || panel.current?.contains(el) || el?.closest?.('[data-mention-open]')) return;
      close();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [opened, enabled, area]);
  useLayoutEffect(() => {
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
    else if (panel.current) panel.current.scrollTop = 0;
  }, [id, term]);
  function choose(row: Suggestion) {
    const input = area.current;
    if (!input || input.value !== value || !opened) return;
    if (row.kind === 'thread') props.reference(row.item);
    else props.pick(row.item);
    const { value: clean, cursor } = clearMention(value, range);
    const position = range ? cursor : input.selectionStart;
    if (clean !== value) edit(clean);
    close();
    requestAnimationFrame(() => {
      if (!input.isConnected || input.value !== clean) return;
      input.focus({ preventScroll: true });
      input.setSelectionRange(position, position);
    });
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!opened || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false;
    if (event.key === 'Escape') {
      event.preventDefault(); close(); return true;
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'End') close();
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || !rows.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const down = event.key === 'ArrowDown';
      const n = index === -1 ? down ? 0 : rows.length - 1 : (index + (down ? 1 : -1) + rows.length) % rows.length;
      setHighlight(rows[n]!.key);
      return true;
    }
    // 不把普通回车解释成向另一线程索取上下文。需显式点选、Tab 或先用方向键。
    if (event.key === 'Tab' && (range || highlight) || event.key === 'Enter' && index >= 0) {
      event.preventDefault();
      choose(rows[Math.max(0, index)]!);
      return true;
    }
    return false;
  }
  function update(el: HTMLTextAreaElement) {
    edit(el.value);
    if (!enabled) return;
    setManual(false);
    setHighlight(null);
    setRange(mentionRange(el.value, el.selectionStart, el.selectionEnd));
  }
  const menu = opened && <div className="m-context__menu" ref={panel} onKeyDown={e => {
    if (e.key === 'Escape') { e.preventDefault(); close(); area.current?.focus({ preventScroll: true }); }
  }}>
    <div>
      <strong>{label}</strong>
      <button type="button" onClick={close} className="m-icon-button" aria-label={en ? 'Close' : '关闭'}><Icon name="close" size={14} /></button>
    </div>
    {result.error && <button type="button" onClick={result.reload}>{en ? 'Reload threads' : '重新加载线程'}</button>}
    {!rows.length && <span>{result.loading ? (en ? 'Loading…' : '正在加载…') : (en ? 'No matches' : '没有匹配项')}</span>}
    <section id={uid} role="listbox" aria-label={label}>
      {rows.map((row, i) => <button type="button" role="option" key={row.key} title={row.title}
        aria-selected={i === index} id={uid + '-' + i} data-mention-kind={row.kind}
        onMouseDown={e => e.preventDefault()} onClick={() => choose(row)}>
        {row.kind === 'thread' ? <ProjectMark title={row.item.projectTitle} /> : <AgentMark id={row.item.driverId} />}
        <span>{row.title}</span>
        <small>{row.kind === 'thread' ? (row.item.projectTitle ?? row.item.id.slice(0, 6)) : driverName(row.item.driverId, en)}</small>
      </button>)}
    </section>
  </div>;
  return { menu, toggle, available: canUseThread || !!offerModels, opened, close, keyDown, update,
    controls: opened ? uid : undefined, active: id, label, offerModels };
}
