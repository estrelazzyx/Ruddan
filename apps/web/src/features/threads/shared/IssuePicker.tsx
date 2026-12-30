import { useState } from 'react';
import { Button, Input } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { LinkedIssue, RpcResult } from '../../../lib/transport.ts';
import { Link } from '../../../lib/router.ts';
import { toTransportError, useTransportCall } from './hooks.ts';
import { providers, IssueLink } from './IssueLink.tsx';
import type { PickerProps } from './Issues.tsx';

function RemoteIssues({ pick, disabled, start }: PickerProps) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const [provider, setProvider] = useState<LinkedIssue['provider']>('github');
  const [project, setProject] = useState('');
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState<RpcResult<'issue.search'> | null>(null);
  const locked = pending || disabled;
  const placeholder = { github: 'owner/repo', gitlab: 'group/project', jira: 'site.atlassian.net/PROJ', linear: 'TEAM' };
  const reset = () => { setData(null); setError(''); };
  const search = async (cursor?: string) => {
    if (locked || !project.trim()) return;
    setPending(true);
    setError('');
    if (!cursor) setData(null);
    try {
      const result = await transport.call('issue.search', { provider, project: project.trim(), query: query.trim(), ...(cursor ? { cursor } : {}) });
      const entries = new Map((cursor ? data?.issues ?? [] : []).map(item => [item.url, item]));
      for (const item of result.issues) entries.set(item.url, item);
      setData({ ...result, issues: [...entries.values()], incomplete: result.incomplete || (!!cursor && !!data?.incomplete) });
    } catch (err) { setError(toTransportError(err).message); }
    finally { setPending(false); }
  };
  return <div className="m-issues" onKeyDown={e => {
    if (e.key === 'Enter' && e.target instanceof HTMLInputElement && !e.nativeEvent.isComposing) { e.preventDefault(); void search(); }
  }}>
    <label>{en ? 'Issue provider' : '工单平台'}
      <select className="m-select m-select--block" disabled={locked} value={provider} onChange={e => {
        reset(); setProvider(e.target.value as LinkedIssue['provider']); setProject(''); setQuery('');
      }}>{Object.entries(providers).map(([key, name]) => <option value={key} key={key}>{name}</option>)}</select>
    </label>
    <label>{provider === 'linear' ? (en ? 'Team key' : '团队编号前缀') : (en ? 'Repository or project' : '仓库或项目')}
      <Input disabled={locked} value={project} maxLength={200} placeholder={placeholder[provider]}
        onChange={e => { reset(); setProject(e.target.value); }} />
    </label>
    <Input disabled={locked} value={query} maxLength={100} aria-label={en ? 'Issue title' : '工单标题关键词'}
      placeholder={en ? 'Title keywords (optional)' : '标题关键词（可选）'} onChange={e => { reset(); setQuery(e.target.value); }} />
    <small>{en ? 'Search sends the project and query to the selected platform using local credentials.'
      : '点击搜索会使用本机登录凭据，将项目和关键词发送到所选平台。'}</small>
    <Button type="button" size="sm" disabled={locked || !project.trim()} onClick={() => void search()}>
      {pending ? (en ? 'Searching…' : '查询中…') : (en ? 'Search' : '搜索工单')}
    </Button>
    {error && <div role="alert">{error}</div>}
    {data && <>
      <small role="status">{data.issues.length} {en ? 'issues' : '条工单'}{data.incomplete && (en ? ' · Partial results' : ' · 结果可能不完整')}</small>
      <div className="m-issues__list">{data.issues.map(item => <div className="m-issues__row" key={item.url}>
        <div><IssueLink issue={item} /><small>{item.state}</small><bdi>{item.title}</bdi></div>
        <div className="m-issues__actions">
          {start && <Button size="sm" type="button" disabled={locked} onClick={() => start(item.url)}>{en ? 'New thread' : '新建线程'}</Button>}
          <Button size="sm" type="button" disabled={locked} onClick={() => pick(item.url)}>{en ? 'Use issue' : '选用工单'}</Button>
        </div>
      </div>)}</div>
      {data.next && <Button size="sm" type="button" disabled={locked} onClick={() => void search(data.next)}>
        {en ? 'Load more' : '加载更多'}
      </Button>}
    </>}
  </div>;
}

function Recent({ pick, disabled, start }: PickerProps) {
  const en = useLocale() === 'en';
  const recent = useTransportCall('issue.list', {}, []);
  const [query, setQuery] = useState('');
  const matches = (recent.data?.issues ?? []).filter(item =>
    (item.url + ' ' + item.title + ' ' + item.key + ' ' + item.provider).toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="m-issues">
    <Input aria-label={en ? 'Search linked issues' : '搜索关联工单'} value={query} onChange={e => setQuery(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}
      placeholder={en ? 'Issue, host or thread title' : '工单编号、站点或线程标题'} />
    {recent.error && <small role="alert">{recent.error.message}</small>}
    {!matches.length && recent.data && <small>{en ? 'No matching issues.' : '没有匹配的工单。'}</small>}
    <div className="m-issues__list">{matches.map(item => <div className="m-issues__row" key={item.threadId + item.url}>
      <div><IssueLink issue={item} /><small>{item.url}</small>
        <Link to={'/threads/' + encodeURIComponent(item.threadId)}>{item.title}</Link></div>
      {start && <Button size="sm" type="button" disabled={disabled} onClick={() => start(item.url)}>{en ? 'New thread' : '新建线程'}</Button>}
      <Button size="sm" type="button" disabled={disabled} onClick={() => pick(item.url)}>{en ? 'Use issue' : '选用工单'}</Button>
    </div>)}</div>
  </div>;
}

export function IssuePicker({kind, ...props}: PickerProps) {
  return kind === 'recent' ? <Recent kind={kind} {...props} /> : <RemoteIssues kind={kind} {...props} />;
}
