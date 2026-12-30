import { useMemo, useState } from 'react';
import { categorize, summarizeChanges, type ChangeCategory } from '@marina/review-core/summary';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { FileDiff } from '../../../lib/transport.ts';
import '../review.css';

const categories = {
  source: ['源码', 'Source'], test: ['测试', 'Tests'], config: ['配置', 'Config'],
  doc: ['文档', 'Docs'], mechanical: ['机械性改动', 'Mechanical'],
};
const statuses = {
  added: ['新增', 'Added'], deleted: ['删除', 'Deleted'], modified: ['修改', 'Modified'], renamed: ['重命名', 'Renamed'],
};
type Filter = { kind: 'area' | 'category' | 'status'; value: string } | { kind: 'unmentioned' };

export function ActualChanges({ files, notes = '', jump }: {
  files: FileDiff[]; notes?: string; jump: (index: number) => void;
}) {
  const en = useLocale() === 'en';
  const [expanded, setExpanded] = useState(false);
  if (!files.length) return null;
  return <details className="m-review__tour m-review__actual" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>{en ? 'Change summary' : '变更概览'} · {files.length} {en ? 'files' : '个文件'}</summary>
    {expanded && <Breakdown files={files} notes={notes} jump={jump} en={en} />}
  </details>;
}

function Breakdown({ files, notes, jump, en }: { files: FileDiff[]; notes: string; jump: (index: number) => void; en: boolean }) {
  const lang = en ? 1 : 0;
  const [filter, setFilter] = useState<Filter>();
  const stats = useMemo(() => {
    const summary = summarizeChanges(files, notes);
    const unnamed = new Set(notes ? summary.unmentioned : []);
    const counts = { added: 0, deleted: 0, modified: 0, renamed: 0 };
    const entries = files.map((f, index) => {
      counts[f.status]++;
      return { f, index, area: f.path.includes('/') ? f.path.split('/')[0] : '.', status: f.status,
        category: categorize(f.path, f.isBinary), unmentioned: unnamed.has(f.path) };
    }).sort((a, b) => b.f.additions + b.f.deletions - a.f.additions - a.f.deletions);
    return { summary, counts, entries };
  }, [files, notes]);
  const { summary, counts, entries } = stats;
  const visible = filter ? entries.filter(item => filter.kind === 'unmentioned' ? item.unmentioned : item[filter.kind] === filter.value) : entries;
  const mechanical = summary.mechanical;
  const toggle = (kind: 'area' | 'category' | 'status', value: string, label: string) => {
    const active = filter?.kind === kind && filter.value === value;
    return <button key={kind + value} type="button" aria-pressed={active}
      onClick={() => setFilter(active ? undefined : { kind, value })}>{label}</button>;
  };
  return <>
      <p>{en ? 'From Git only. Select a group to filter files by change size.' : '仅根据 Git 差异统计。点击分组筛选，文件按增删行数排序。'}</p>
      <div className="m-review__bar">{(Object.keys(counts) as FileDiff['status'][]).map(k =>
        counts[k] > 0 && toggle('status', k, statuses[k][lang] + ' ' + counts[k]))}</div>
      <div className="m-review__bar">{(Object.keys(categories) as ChangeCategory[]).map(k =>
        summary.categories[k] > 0 && toggle('category', k, categories[k][lang] + ' ' + summary.categories[k] +
          (k === 'mechanical' ? ` (+${mechanical.additions} −${mechanical.deletions})` : '')))}</div>
      <div className="m-review__bar m-review__areas">{summary.areas.map(a =>
        toggle('area', a.area, (a.area === '.' ? (en ? 'Root' : '根目录') : a.area + '/') +
          ` · ${a.files} (+${a.additions} −${a.deletions})`))}</div>
      {notes && <>
        <details><summary>{en ? 'Agent text for this turn' : '本回合智能体说明'}</summary><p>{notes}</p></details>
        <div className="m-review__bar">
          <button type="button" aria-pressed={filter?.kind === 'unmentioned'}
            onClick={() => setFilter(filter?.kind === 'unmentioned' ? undefined : { kind: 'unmentioned' })}>
            {en ? 'No filename match' : '说明中未匹配到文件名'} · {summary.unmentioned.length}
          </button>
          <small>{en ? 'Approximate path matching, excluding mechanical changes.' : '按路径或唯一文件名估算，排除机械性改动。'}</small>
        </div>
      </>}
      <div className="m-review__bar">
        <strong>{en ? 'Showing' : '当前显示'} {visible.length} / {files.length}</strong>
        {filter && <button type="button" onClick={() => setFilter(undefined)}>{en ? 'Clear filter' : '清除筛选'}</button>}
      </div>
      <ol>{visible.map(({ f, index }) => <li key={f.path}>
        <small>{statuses[f.status][lang]} · </small>
        <button type="button" onClick={() => jump(index)}>{f.oldPath && f.oldPath + ' → '}{f.path}</button>
        {f.isBinary ? <small> · {en ? 'Binary' : '二进制'}</small>
          : <small> <span className="m-review__plus">+{f.additions}</span> <span className="m-review__minus">−{f.deletions}</span></small>}
      </li>)}</ol>
  </>;
}
