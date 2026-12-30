import { useState } from 'react';
import { Button, useToast } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import type { ThreadSummary } from '../../../lib/transport.ts';
import { newClientId } from '../shared/format.ts';
import { toTransportError, useTransportCall } from '../shared/hooks.ts';
import { detailMessages } from './messages.ts';

export function CheckpointRecovery({ thread, blocked, onSaved }: {
  thread: ThreadSummary; blocked?: boolean; onSaved?: () => void;
}) {
  const { toast } = useToast();
  const t = useT();
  const transport = useTransport();
  const threadId = thread.id;
  const [saving, setSaving] = useState(false);
  const [problem, report] = useState<{ id: string; message: string }>();
  const online = useTransportStatus() === 'online';
  const en = useLocale() === 'en';
  const check = useTransportCall('checkpoint.list', { threadId }, [threadId, thread.statusReason]);
  const pending = check.data?.pending;
  const queued = thread.pendingFollowUps ?? 0;
  async function retry() {
    if (!online || !pending || saving || blocked || check.refreshing || check.error) return;
    setSaving(true);
    report(undefined);
    try {
      await transport.call('checkpoint.retry', { threadId, turnId: pending.turnId, commandId: newClientId() });
      toast({ title: t(detailMessages, 'checkpointSaved'), tone: 'success' });
      onSaved?.();
    } catch (problem) {
      report({ id: pending.turnId, message: toTransportError(problem).message });
      toast({ title: t(detailMessages, 'checkpointFailed'), tone: 'danger' });
    } finally {
      setSaving(false);
      check.reload();
    }
  }
  return (
    <div className="m-checkpoint-pending" data-checkpoint-pending="">
      <div role="status">
        <strong>{t(detailMessages, 'checkpointFailed')}</strong>
        <p>{t(detailMessages, 'checkpointRetryHint')}</p>
        {queued > 0 && <p>{t(detailMessages, 'checkpointResume', { count: queued })}</p>}
        {problem && problem.id === pending?.turnId && <details data-save-error="">
          <summary>{en ? 'Why the save failed' : '查看保存失败原因'}</summary>
          <pre dir="auto">{problem.message}</pre>
        </details>}
      </div>
      {check.error || (!check.loading && !pending) ?
        <Button size="sm" disabled={!online || check.refreshing} onClick={check.reload}>{t(detailMessages, 'checkpointRefresh')}</Button> :
        <Button size="sm" data-checkpoint-retry="" variant="primary" loading={saving} disabled={!online || !pending || check.refreshing || blocked}
          onClick={() => void retry()}>{t(detailMessages, 'checkpointRetry')}</Button>}
    </div>
  );
}
