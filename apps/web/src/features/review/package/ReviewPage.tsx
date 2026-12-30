import { ActualChanges } from './ActualChanges.tsx';
import { Guide, type GuideData } from './Guide.tsx';
import { OfflineReviews, SaveReview, useOfflineReviews } from '../../offline/Offline.tsx';
import { FileChanges } from './FileChanges.tsx';
import { reviewPath, reviewSource, sources } from '../../offline/reviews.ts';
import { PrStatus } from './PrStatus.tsx';
import { Publish } from './Publish.tsx';
import { Draft } from './Draft.tsx';
import { Verification } from './Verification.tsx';
import { Comments, CommentEditor, type Selection } from './Comments.tsx';
import { useState } from 'react';
import { Button, Input, Textarea, useToast } from '@marina/ui';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { inEnvironment, Link, navigate, useLocation, useRoute } from '../../../lib/router.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { Annotation, AnnotationSide, DiffSource, FileDiff, ReviewTarget, RpcResult } from '../../../lib/transport.ts';
import { toTransportError, useDebouncedCallback, useTransportEvents, useTransportCall } from '../../threads/shared/hooks.ts';
import '../review.css';
import './change-layout.css';

type Snapshot = RpcResult<'change.get'>;

export default function ReviewPage() {
  const { params } = useRoute();
  const id = params.threadId ?? '';
  return <Review key={id} threadId={id} />;
}

function Review({ threadId }: { threadId: string }) {
  const en = useLocale() === 'en';
  const { query } = useLocation();
  const fromQueue = query.get('from') === 'queue' && !query.has('env');
  const source = reviewSource(query);
  const base = source === 'branch' ? query.get('base') ?? '' : '';
  const [entry, setEntry] = useState(base);
  const setSource = (next: DiffSource) => navigate(inEnvironment(
    reviewPath(threadId, next, next === 'branch' ? entry.trim() : null) + (fromQueue ? '&from=queue' : ''),
    query.get('env')), { replace: true });
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  const [draftHash, setDraftHash] = useState('');
  const [commitHash, setCommitHash] = useState('');
  const [message, setMessage] = useState('');
  const { toast } = useToast();
  const transport = useTransport();
  const summary = useTransportCall('thread.get', { threadId }, [threadId]);
  const review = useTransportCall('change.get', { threadId, source, ...(source === 'branch' && base ? { baseBranch: base } : {}) }, [threadId, source, base]);
  const data = review.data;
  const refresh = useDebouncedCallback(review.reload, 350);
  useTransportEvents(event => {
    if (event.type === 'thread.changed' && (event.threadId === threadId || data?.pkg.overlap?.threads.some(t => t.id === event.threadId))) refresh();
  });
  const disabled = busy || review.refreshing || !!summary.data?.thread.isArchived;
  const write = async (snapshot: Snapshot, paths?: string[]) => {
    if (disabled) return;
    const unstage = !!paths && source === 'staged';
    const question = paths
      ? (unstage
        ? (en ? 'Unstage the selected files? Working files stay unchanged. Any partial staging for them will be lost.'
          : '撤销所选文件的暂存？工作目录中的文件保持原样，所选文件的部分暂存会清除。')
        : (en ? 'Stage all changes in these files? This replaces partial staging.' : '暂存以下文件的全部改动？这会覆盖这些文件原有的部分暂存。')) +
        '\n' + paths.map(path => /[\t\r\n]/.test(path) ? JSON.stringify(path) : path).join('\n')
      : (en ? 'Commit the entire index? Git hooks may run.' : '提交暂存区中的全部文件？这可能运行仓库的 Git 钩子。') + '\n' + message;
    if (!window.confirm(snapshot.root + '\n' + question)) return;
    setBusy(true);
    try {
      const target = { threadId, expectedHash: snapshot.hash };
      if (paths && unstage) {
        await transport.call('git.unstage', { ...target, paths });
        review.reload();
        toast({ title: en ? 'Unstaged. Working files are unchanged.' : '已撤销暂存，工作目录中的文件保持原样。', tone: 'success' });
      } else if (paths) {
        await transport.call('git.stage', { ...target, paths });
        setSource('staged');
        toast({ title: en ? 'Staged. Review the full index before committing.' : '已暂存，请核对整个暂存区后再提交。', tone: 'success' });
      } else {
        const { commitSha } = await transport.call('git.commit', { ...target, message });
        toast({ title: (en ? 'Committed ' : '已提交 ') + commitSha.slice(0, 10), tone: 'success' });
        setMessage('');
        setCommitHash('');
        setSource('commits');
      }
    } catch (error) {
      toast({ title: toTransportError(error).message, tone: 'danger' });
      review.reload();
    } finally { setBusy(false); }
  };

  const offline = useOfflineReviews();
  if (offline) return <OfflineReviews reviews={offline} />;
  const thread = summary.data?.thread;
  return <section className="m-page m-review m-changes m-manage">
    {fromQueue ? <nav className="m-changes__return" aria-label={en ? 'Review navigation' : '审查导航'}>
      <Link className="m-jump-back" to="/review"><Icon name="back" size={15} />{en ? 'Code review' : '返回审查列表'}</Link>
      <Link className="m-jump-back" to={'/threads/' + encodeURIComponent(threadId)} title={thread?.title}>
        <Icon name="chat" size={15} /><bdi>{thread?.title || (en ? 'Open thread' : '打开对话')}</bdi>
      </Link>
    </nav> : <Link className="m-jump-back" to={'/threads/' + encodeURIComponent(threadId)} title={thread?.title}>
      <Icon name="back" size={15} />{en ? 'Back to thread' : '返回对话'}
      {thread && <bdi>{thread.title}</bdi>}
    </Link>}
    <header className="m-page-head">
      <h1>{en ? 'Review changes' : '审查变更'}{thread?.projectTitle && <bdi>{thread.projectTitle}</bdi>}</h1>
      <div className="m-review__bar">
        {data && <SaveReview data={data} title={summary.data?.thread.title ?? threadId} source={source} disabled={busy || review.refreshing} />}
        <Button size="sm" onClick={review.reload} disabled={busy || review.refreshing}>{en ? 'Refresh' : '刷新'}</Button>
      </div>
    </header>
    <div className="m-review__tabs" role="group" aria-label={en ? 'Compare changes' : '比较范围'}>{sources.map(([key, cn, english]) =>
      <Button key={key} size="sm" disabled={busy} aria-pressed={source === key} variant={source === key ? 'primary' : 'ghost'} onClick={() => setSource(key)}>
        {en ? english : cn}
      </Button>)}</div>
    {source === 'branch' && <form className="m-review__bar" onSubmit={e => { e.preventDefault(); setSource('branch'); }}>
      <Input placeholder={en ? 'Base branch, e.g. main' : '基准分支，如 main'} value={entry} onChange={e => setEntry(e.target.value)} />
      <Button type="submit" disabled={busy}>{en ? 'Compare' : '对比'}</Button>
    </form>}
    {review.loading && <p role="status">{en ? 'Reading Git changes…' : '正在读取 Git 差异…'}</p>}
    {review.error && <div className="m-review__notice" role="alert">{review.error.message}</div>}
    {data && <>
      <div className="m-review__bar m-changes__summary">
        <Icon name="branch" size={15} />
        <strong>{data.baseBranch ? data.baseBranch + ' → ' : ''}{data.branch ?? 'HEAD'}</strong>
        <code>{data.head?.slice(0, 9)}</code>
        <span>{data.pkg.diff.length} {en ? 'files' : '个文件'}</span>
        <strong className="m-review__plus">+{data.pkg.additions}</strong>
        <strong className="m-review__minus">−{data.pkg.deletions}</strong>

      </div>
      <ReviewRisks pkg={data.pkg} />
      {data.pkg.pr && <PrStatus key={data.pkg.pr.snapshot?.id ?? data.pkg.pr.url} pr={data.pkg.pr} threadId={threadId}
        delegated={!!thread?.delegatedFrom}
        preselectSquash={data.preselectSquash === true} head={data.head} verified={data.pkg.evidence.status === 'passed' && data.pkg.evidence.checks.length > 0 &&
          data.pkg.evidence.checks.every(check => check.status === 'passed') && !!data.pkg.verification?.approved &&
          !!data.pkg.verification.canRun && !data.pkg.verification.running} reload={review.reload} disabled={disabled} local={!!data.remotes}
        agent={summary.data?.thread.provider.capabilities.output === 'structured'} />}
      <Publish snapshot={data} disabled={disabled} draft={draft} reload={review.reload} setBusy={setBusy} />
      {data.turn && <div className="m-review__notice">
        {en ? `Turn ${data.turn.number} · start to finish. Verification covers the current working tree.`
          : `第 ${data.turn.number} 回合开始至结束的差异。下方验证针对当前工作区。`}
        {data.turn.excluded > 0 && (en ? ` Excluded ${data.turn.excluded} paths changed by commits, including any edits on those paths.`
          : `已排除提交涉及的 ${data.turn.excluded} 个路径，同一路径上的本地编辑也会隐藏。`)}
      </div>}
      <Verification key={threadId} data={data} reload={review.reload} refreshing={review.refreshing} disabled={busy || !!summary.data?.thread.isArchived} />
      <Files key={source + data.hash} files={data.pkg.diff} agentNotes={data.pkg.agentNotes} guide={data.guide} notes={data.pkg.annotations}
        target={{ threadId, source, expectedHash: data.hash, ...(data.baseBranch ? { baseBranch: data.baseBranch } : {}) }}
        reload={review.reload} agent={summary.data?.thread.provider.capabilities.output === 'structured'}
        stage={data.remotes && ((source === 'uncommitted' && transport.supports('git.stage')) ||
          (source === 'staged' && transport.supports('git.unstage'))) ? paths => void write(data, paths) : null} disabled={disabled} />
      {(source === 'branch' || source === 'staged') && data.pkg.diff.length > 0 && transport.supports('change.describe') &&
        <Draft key={source} snapshot={data} source={source} disabled={disabled} value={source === 'staged' ? message : draft} setValue={source === 'staged' ? setMessage : setDraft}
          hash={source === 'staged' ? commitHash : draftHash} setHash={source === 'staged' ? setCommitHash : setDraftHash} setBusy={setBusy} />}
      {source === 'staged' && data.remotes && data.pkg.diff.length > 0 && transport.supports('git.commit') && <div className="m-review__bar">
        <Textarea value={message} rows={2} maxLength={8000} disabled={busy} placeholder={en ? 'Commit message' : '提交说明'} onChange={e => setMessage(e.target.value)} />
        <Button variant="primary" disabled={disabled || !message.trim()} onClick={() => void write(data)}>{en ? 'Commit staged' : '提交全部已暂存文件'}</Button>
      </div>}
    </>}
  </section>;
}

function Files({ files, agentNotes, guide, stage, disabled, target, reload, agent, notes }: {
  agentNotes: string; guide: GuideData | undefined; target: ReviewTarget; reload: () => void; agent: boolean; notes: Annotation[]; files: FileDiff[]; stage: ((paths: string[]) => void) | null; disabled: boolean }) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const canAnnotate = transport.kind !== 'live' || transport.supports('change.annotate');
  const [index, setIndex] = useState(0);
  const [checked, setChecked] = useState<string[]>([]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const file = files[index];
  const locate = (note: Pick<Annotation, 'path' | 'side' | 'line'>) => {
    const i = files.findIndex(item => item.path === note.path);
    if (i < 0) return;
    setIndex(i);
    requestAnimationFrame(() => {
      const target = document.getElementById('review-' + note.side + note.line) ?? document.getElementById('review-file-title');
      target?.scrollIntoView({ block: 'center' });
      target?.focus({ preventScroll: true });
    });
  };
  const number = (side: AnnotationSide, n: number | null) => {
    if (!file || n === null) return <span />;
    const hasNote = notes.some(note => !note.resolved && note.location !== 'lost' && note.path === file.path &&
      note.side === side && note.line <= n && n <= (note.endLine ?? note.line));
    const label = (en ? 'Comment on ' : '批注') + (side === 'old' ? (en ? 'old' : '原文') : (en ? 'new' : '新文')) + ' L' + n;
    return <button id={'review-' + side + n} type="button" className="m-review__number" data-note={hasNote}
      disabled={disabled} title={label} aria-label={label} onClick={() => setSelection({ path: file.path, line: n, endLine: n, side })}>{n}</button>;
  };
  return <>
    <div className="m-changes__tools">
    <ActualChanges files={files} notes={agentNotes} jump={index => locate({ path: files[index]!.path, side: 'new', line: 0 })} />
    {guide && <Guide guide={guide} files={files} target={target} disabled={disabled} jump={step =>
      locate({ path: files[step.index]!.path, line: Math.abs(step.line), side: step.line < 0 ? 'old' : 'new' })} />}
    </div>
    {!file ? <p className="m-changes__none">{en ? 'No changes in this view.' : '当前范围没有改动。'}</p> : <div className="m-review__layout">
    <aside>
      <h2 className="m-changes__file-head">{en ? 'Changed files' : '变更文件'} <span>{files.length}</span></h2>
      <div className="m-review__files">
        {files.map((item, i) => <div key={item.path} className="m-review__file" data-selected={i === index}>
          {stage && <input type="checkbox" aria-label={(en ? 'Select ' : '选择 ') + item.path} disabled={disabled} checked={checked.includes(item.path)}
            onChange={e => setChecked(e.target.checked ? [...checked, item.path] : checked.filter(path => path !== item.path))} />}
          <button type="button" onClick={() => setIndex(i)} aria-pressed={i === index}>
            <span>{item.path}</span>
            <small><span className="m-review__plus">+{item.additions}</span> <span className="m-review__minus">−{item.deletions}</span></small>
          </button>
        </div>)}
      </div>
      {stage && <Button size="sm" data-review-index={target.source} disabled={disabled || !checked.length || checked.length > 200} onClick={() => stage(checked)}>
        {target.source === 'staged' ? (en ? 'Unstage selected' : '撤销所选暂存') : (en ? 'Stage selected' : '暂存所选文件')} · {checked.length}
      </Button>}
    </aside>
    <FileChanges file={file} renderNumber={canAnnotate ? number : undefined} />
    </div>}
    {selection && <CommentEditor target={target} selection={selection} cancel={() => setSelection(null)}
      done={() => { setSelection(null); reload(); }} />}
    {notes.length > 0 && <Comments target={target} reload={reload} disabled={disabled || !canAnnotate} notes={notes} locate={locate} agent={agent} />}
  </>;
}

function ReviewRisks({ pkg }: { pkg: Snapshot['pkg'] }) {
  const en = useLocale() === 'en';
  const report = pkg.overlap;
  if (!pkg.riskFlags.length && !report?.incomplete) return null;
  const title = en ? 'Review risks' : '审查风险';
  return <section className="m-review__notice m-review__risks" aria-label={title}>
    <strong>{title}</strong>
    {pkg.riskFlags.map((flag, i) => flag.kind === 'overlap' && report?.threads.length
      ? <div key={i}>{en ? 'Other unmerged threads changed the same files. Lines may still merge cleanly.'
        : '其他未合并线程也改动了以下文件。文件重叠不一定会产生行冲突。'}</div>
      : <div key={i}>{flag.message}</div>)}
    {report?.threads.map(peer => <div key={peer.id}>
      <Link to={'/threads/' + encodeURIComponent(peer.id)}>{peer.title || peer.id}</Link>
      {' · '}{en ? `${peer.count} overlapping paths` : `${peer.count} 个重叠路径`}
      {peer.count > peer.paths.length && (en ? ' (first 10 shown)' : '（仅显示前 10 个）')}
      <div>{peer.paths.map(path => <code key={path}>{path}</code>)}</div>
    </div>)}
    {report?.incomplete && <div>{en ? 'Some worktrees or turn snapshots could not be checked. Results may be incomplete.'
      : '部分工作树或回合快照未能检查，重叠结果可能不完整。'}</div>}
  </section>;
}
