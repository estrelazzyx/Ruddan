/**
 * 工作树页（FR-WS-04）：每个工作树占多少磁盘，一键清理已合并线程的工作树。
 * 清理要人确认：删的是工作树目录，分支和提交都还在。服务端没接入时如实说明，并指去设置里的清理策略。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useRef, useState, type JSX } from 'react';
import { Badge, Button, Card, Dialog, EmptyState, useToast } from '@marina/ui';
import { useTransport, useTransportSupports } from '../../app/transport.tsx';
import { Icon } from '../../app/shell/Icon.tsx';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { openChatLink } from '../threads/new/chat-entry.ts';
import { Link } from '../../lib/router.ts';
import type { WorktreeInfo, WorktreeStatus } from '../../lib/transport.ts';
import { toTransportError, useTransportCall } from '../threads/shared/hooks.ts';
import { canRemove, confirmedCleanup, worktreeSize } from './cleanup.ts';
import { worktreeMessages } from './messages.ts';
import './WorktreesPage.css';

const STATUS_LABEL: Record<WorktreeStatus, 'statusActive' | 'statusMerged' | 'statusStale'> = {
  active: 'statusActive',
  merged: 'statusMerged',
  stale: 'statusStale',
};
const STATUS_TONE: Record<WorktreeStatus, 'accent' | 'success' | 'neutral'> = {
  active: 'accent',
  merged: 'success',
  stale: 'neutral',
};

type Target = { kind: 'merged' | 'one'; items: readonly WorktreeInfo[] };

export default function WorktreesPage(): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const transport = useTransport();
  const { toast } = useToast();
  const wired = useTransportSupports('git.worktrees');
  const en = locale === 'en';
  const canCreate = useTransportSupports('thread.create');
  const canChoose = useTransportSupports('project.open');
  const canConfigure = useTransportSupports('settings.update');
  const canClean = useTransportSupports('git.cleanupWorktree');
  const list = useTransportCall('git.worktrees', {}, [wired]);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const waiting = busy || list.refreshing || list.loading;
  const [target, setTarget] = useState<Target | null>(null);

  const trees = list.data?.worktrees ?? [];
  const merged = trees.filter(canRemove);
  const size = (items: readonly WorktreeInfo[]): string => {
    if (!items.length || items.every(tree => tree.diskEstimate === 'unknown')) return t(worktreeMessages, 'unknown');
    const bytes = items.reduce((sum, tree) => sum + tree.diskBytes, 0);
    return (items.some(tree => tree.diskEstimate) ? '≥ ' : '') + worktreeSize(bytes, locale);
  };

  // 一个一个来：同时删几个目录容易把磁盘占满，出了错也说得出是哪一个。
  const clean = async (items: readonly WorktreeInfo[]): Promise<void> => {
    if (!items.length || submitting.current || !canClean || waiting) return;
    submitting.current = true;
    setTarget(null);
    setBusy(true);
    let done = 0;
    const removed: WorktreeInfo[] = [];
    const failures: string[] = [];
    for (const tree of items) {
      try {
        await transport.call('git.cleanupWorktree', confirmedCleanup(tree));
        done += 1;
        removed.push(tree);
      } catch (error) {
        failures.push(tree.branch + ' · ' + toTransportError(error).message);
      }
    }
    submitting.current = false;
    setBusy(false);
    if (failures.length === 0) {
      toast({ title: t(worktreeMessages, 'done', { count: done, size: size(removed) }), tone: 'success' });
    } else {
      toast({
        title: t(worktreeMessages, 'partial', { done, failed: failures.length }),
        description: t(worktreeMessages, 'failed', { message: failures[0] ?? '' }),
        tone: 'warning',
        durationMs: 8000,
      });
    }
    list.reload();
  };

  // 弹窗只确认打开时的条目。重连后即使多了可清理的工作树，也不会自动把它加进来。
  const targets = target?.items ?? [];
  const stale = targets.some(item => !trees.some(next => canRemove(next) &&
    next.threadId === item.threadId && next.cleanupVersion === item.cleanupVersion));

  return (
    <div className="m-page m-wt m-manage">
      <header className="m-page-head">
        <h1>{t(worktreeMessages, 'title')}</h1>
        {wired && <div className="m-wt__tools">
          {canConfigure && <Link className="m-action-link" to="/settings?section=cleanup">
            <Icon name="sliders" size={15} />{en ? 'Cleanup policy' : '清理策略'}
          </Link>}
          <Button disabled={waiting} onClick={list.reload}>{t(worktreeMessages, 'refresh')}</Button>
          {canClean && merged.length > 0 && (
            <Button variant="primary" disabled={waiting} onClick={() => setTarget({ kind: 'merged', items: merged })}>
              {t(worktreeMessages, 'cleanupMerged')}
            </Button>
          )}
        </div>}
      </header>
      {trees.length > 0 && <p className="m-wt__intro">{t(worktreeMessages, 'intro')}</p>}

      {wired && (list.loading || list.refreshing) && <p role="status" className="m-form__hint">{t(worktreeMessages, 'loading')}</p>}
      {!wired ? (
        <Card padded>
          <p className="m-form__hint">
            {t(worktreeMessages, 'notWired')} <Link to="/settings">{t(worktreeMessages, 'openSettings')}</Link>
          </p>
        </Card>
      ) : list.error ? (
        <div className="m-error" role="alert">
          <span>{t(worktreeMessages, 'loadFailed')}</span>
          <p className="m-error__detail">{list.error.message}</p>
          <Button onClick={list.reload}>{t(worktreeMessages, 'retry')}</Button>
        </div>
      ) : list.loading ? null : trees.length === 0 ? (
        <EmptyState title={<><Icon name="branch" size={29} />{en ? 'No worktrees yet' : '还没有工作树'}</>}
          description={t(worktreeMessages, 'empty')}
          action={canCreate && canChoose && <Link className="m-action-link m-action-link--primary" to="/threads?new=1&folder=1&worktree=1" onClick={openChatLink}>
            <Icon name="plus" size={16} />{en ? 'New thread in a worktree' : '在新工作树中创建线程'}
          </Link>} />
      ) : (
        <>
          <p className="m-form__hint">
            {t(worktreeMessages, 'total', { count: trees.length, size: size(trees) })}
            {merged.length > 0 ? ` · ${t(worktreeMessages, 'eligible')} ${merged.length} · ${size(merged)}` : ''}
          </p>
          <div className="m-wt__wrap">
            <table className="m-wt__table">
              <thead>
                <tr>
                  <th>{t(worktreeMessages, 'colThread')}</th>
                  <th>{t(worktreeMessages, 'colBranch')}</th>
                  <th>{t(worktreeMessages, 'colStatus')}</th>
                  <th className="m-wt__num">{t(worktreeMessages, 'colSize')}</th>
                  <th>
                    <span className="m-wt__sr">{t(worktreeMessages, 'cleanupOne')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {trees.map((tree) => (
                  <tr key={tree.threadId}>
                    <td>
                      <Link to={`/threads/${tree.threadId}`}>{tree.threadTitle}</Link>
                      <code className="m-wt__path" dir="ltr">{tree.path}</code>
                    </td>
                    <td>
                      <code>{tree.branch}</code>
                      <small className="m-wt__base">{t(worktreeMessages, 'baseBranch', { branch: tree.baseBranch })}</small>
                    </td>
                    <td>
                      <Badge tone={STATUS_TONE[tree.status]}>{t(worktreeMessages, STATUS_LABEL[tree.status])}</Badge>
                      {tree.cleanupBlocked && <small className="m-wt__block">{t(worktreeMessages, tree.cleanupBlocked)}</small>}
                      {tree.pendingCleanup && <small className="m-wt__base" data-cleanup={tree.pendingCleanup.mode}>
                        {tree.pendingCleanup.mode === 'autoOnMerge' ? t(worktreeMessages, 'afterMerge') :
                          t(worktreeMessages, 'earliestCleanup', { date: new Date(tree.pendingCleanup.eligibleAt).toLocaleString(locale) })}
                      </small>}
                      {tree.prUrl ? (
                        <a className="m-wt__pr" href={tree.prUrl} target="_blank" rel="noopener noreferrer">
                          {t(worktreeMessages, 'prLink')}
                        </a>
                      ) : null}
                    </td>
                    <td className="m-wt__num">{size([tree])}</td>
                    <td className="m-wt__action">
                      {/* 只清理已经合并的：在用的和闲置的分支上可能还有没合并的提交。 */}
                      {canRemove(tree) && canClean ? (
                        <Button size="sm" disabled={waiting} aria-label={t(worktreeMessages, 'cleanBranch', { branch: tree.branch })}
                          onClick={() => setTarget({ kind: 'one', items: [tree] })}>
                          {t(worktreeMessages, 'cleanupOne')}
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {merged.length === 0 ? <p className="m-form__hint">{t(worktreeMessages, 'mergedEmpty')}</p> : null}
        </>
      )}

      <Dialog
        open={target !== null}
        onClose={() => setTarget(null)}
        title={target?.kind === 'merged'
          ? t(worktreeMessages, 'cleanupMergedTitle', { count: targets.length })
          : t(worktreeMessages, 'cleanupOneTitle')}
        footer={
          <>
            <Button onClick={() => setTarget(null)}>{t(worktreeMessages, 'cancel')}</Button>
            <Button variant="danger" loading={busy} disabled={stale || waiting || !canClean} onClick={() => void clean(targets)}>
              {t(worktreeMessages, 'confirm')}
            </Button>
          </>
        }
      >
        <p>{t(worktreeMessages, 'cleanupMergedBody', { size: size(targets) })}</p>
        <ul className="m-wt__confirm">
          {targets.map(tree => <li key={tree.threadId}>
            <strong>{tree.threadTitle}</strong> · {size([tree])}
            <div><code>{tree.branch}</code> → <code>{tree.baseBranch}</code></div>
            <code className="m-wt__path" dir="ltr">{tree.path}</code>
          </li>)}
        </ul>
        <p>{t(worktreeMessages, 'removalEffect')}</p>
        {stale && <p role="alert">{t(worktreeMessages, 'stale')}</p>}
      </Dialog>
    </div>
  );
}
