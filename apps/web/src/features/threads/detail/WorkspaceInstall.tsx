import { useEffect, useState } from 'react';
import { Button, Dialog, useToast } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { Link } from '../../../lib/router.ts';
import { useT } from '../../../lib/i18n/index.ts';
import type { ThreadSummary, WorktreeInstallation } from '../../../lib/transport.ts';
import { toTransportError, useTransportCall } from '../shared/hooks.ts';
import { installMessages } from './install-messages.ts';
import './WorkspaceInstall.css';

export function installationAllowsSend(info: WorktreeInstallation | null): boolean {
  return !!info && (info.state === 'not-needed' || info.state === 'done' ||
    (info.approved && (info.state === 'pending' || info.state === 'failed')));
}

// 使不可见的方向控制符也能逐字核对，长参数换行显示，不做 shell 拼接。
function visibleText(value: string): string {
  return value.replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

type Props = {
  revision: number;
  onChange: (info: WorktreeInstallation | null) => void;
} & ({ thread: ThreadSummary; taskThreadId?: never } | { taskThreadId: string; thread?: never });

export function WorkspaceInstall({ thread, taskThreadId, revision, onChange }: Props) {
  const transport = useTransport();
  const t = useT();
  const { toast } = useToast();
  const [snapshot, setSnapshot] = useState<WorktreeInstallation | null>(null);
  const [busy, setBusy] = useState(false);
  const threadId = thread ? thread.id : taskThreadId;
  const { data, reload, error, refreshing } = useTransportCall('workspace.installInfo', { threadId },
    [threadId, thread?.status, thread?.statusReason, revision]);
  const running = data?.state === 'running';
  const failedToSend = thread?.statusReason === 'install-not-approved' || thread?.statusReason === 'install-failed';
  const parent = thread?.delegatedFrom && thread.delegationState !== 'completed' ? thread.delegatedFrom : null;
  const deferred = !!parent && (failedToSend || thread?.delegationState === 'waiting') &&
    data?.state !== 'done' && data?.state !== 'not-needed';
  const retry = !parent && failedToSend && thread?.status === 'failed' && installationAllowsSend(data) && transport.supports('thread.retry');

  useEffect(() => { onChange(busy || deferred || error ? null : data); }, [busy, deferred, error, data, onChange]);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(reload, 1000);
    return () => clearInterval(timer);
  }, [running, reload]);
  useEffect(() => {
    const refreshOnFocus = () => { if (!snapshot && !busy) reload(); };
    window.addEventListener('focus', refreshOnFocus);
    return () => window.removeEventListener('focus', refreshOnFocus);
  }, [busy, reload, snapshot]);

  async function act(review: WorktreeInstallation | null) {
    if (busy) return;
    setBusy(true);
    try {
      if (!review) {
        if (!thread || !retry) return;
        await transport.call('thread.retry', { threadId, expectedLastSeq: thread.lastSeq });
      } else if (review.command) {
        const params = { threadId, expectedVersion: review.version, command: review.command };
        if (review.approved) {
          await transport.call('workspace.revokeInstall', params);
        } else {
          await transport.call('project.approveCommand', { ...params, projectRoot: review.projectRoot, kind: 'install' });
        }
        toast({ title: t(installMessages, review.approved ? 'revoked' : 'approved'), tone: 'info' });
      }
    } catch (problem) {
      const issue = toTransportError(problem);
      const title = review && issue.code === 'conflict' ? t(installMessages, 'changed') : issue.message;
      toast({ title, tone: 'danger' });
    } finally {
      setSnapshot(null);
      setBusy(false);
      reload();
    }
  }

  if (!snapshot && !retry && (data?.state === 'not-needed' || (data?.state === 'done' && !data.approved))) return null;
  const label = error ? 'error' : !data ? 'loading' : data.problem ?? (running ? 'running'
    : data.state === 'done' ? 'done' : data.state === 'failed' ? 'failed'
      : retry ? 'retryHint' : data.approved ? (deferred || taskThreadId ? 'taskReady' : 'pending') : 'waiting');
  const review = data?.approved ? transport.supports('workspace.revokeInstall') : transport.supports('project.approveCommand');
  return (
    <div className="m-install" data-install={data?.state ?? (error ? 'error' : 'loading')}>
      <span role="status">{t(installMessages, label)}</span>
      <div className="m-install__actions">
        {data?.command && review && (!running || data.approved) &&
          <Button size="sm" disabled={busy || refreshing} data-install-review="" onClick={() => setSnapshot(data)}>
            {t(installMessages, data.approved ? 'manage' : 'review')}
          </Button>}
        {parent && deferred && installationAllowsSend(data) && transport.supports('delegation.list') &&
          <Link data-install-parent="" to={'/threads/' + encodeURIComponent(parent) + '?child=' + encodeURIComponent(threadId)}>
            {t(installMessages, 'continueInParent')}
          </Link>}
        {retry && <Button size="sm" variant="primary" disabled={busy} data-install-retry="" onClick={() => void act(null)}>
          {t(installMessages, 'retry')}
        </Button>}
        {!running && data?.state !== 'done' &&
          <Button size="sm" variant="ghost" disabled={busy || refreshing} onClick={reload}>{t(installMessages, 'refresh')}</Button>}
      </div>
      <Dialog open={!!snapshot} className="m-install-dialog" onClose={() => setSnapshot(null)}
        title={t(installMessages, snapshot?.approved ? 'revokeTitle' : 'approveTitle')}
        footer={<>
          <Button disabled={busy} data-install-cancel="" onClick={() => setSnapshot(null)}>{t(installMessages, 'cancel')}</Button>
          <Button loading={busy} variant={snapshot?.approved ? 'danger' : 'primary'} data-install-confirm=""
            onClick={() => snapshot && void act(snapshot)}>{t(installMessages, snapshot?.approved ? 'revoke' : 'approve')}</Button>
        </>}>
        {snapshot && <>
          <dl>
            <dt>{t(installMessages, 'project')}</dt><dd dir="ltr">{visibleText(snapshot.projectRoot)}</dd>
            <dt>{t(installMessages, 'cwd')}</dt><dd dir="ltr">{visibleText(snapshot.cwd)}</dd>
            <dt>{t(installMessages, 'args')}</dt>
            <dd><pre dir="ltr">{visibleText(JSON.stringify(snapshot.command, null, 2))}</pre></dd>
          </dl>
          <p>{t(installMessages, snapshot.approved ? 'revokeHint' : 'approveHint')}</p>
        </>}
      </Dialog>
    </div>
  );
}
