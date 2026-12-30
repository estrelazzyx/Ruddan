import { useState } from 'react';
import { Button, useToast } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useT } from '../../../lib/i18n/index.ts';
import type { ThreadSummary } from '../../../lib/transport.ts';
import { newClientId } from '../shared/format.ts';
import { toTransportError, useTransportCall } from '../shared/hooks.ts';
import { detailMessages } from './messages.ts';

export function CheckpointRecovery({ thread }: { thread: ThreadSummary }) {
  const { toast } = useToast();
  const t = useT();
  const transport = useTransport();
  const threadId = thread.id;
  const [saving, setSaving] = useState(false);
  const check = useTransportCall('checkpoint.list', { threadId }, [threadId, thread.statusReason]);
  const pending = check.data?.pending;
  const queued = thread.pendingFollowUps ?? 0;
  async function retry() {
    if (!pending || saving) return;
    setSaving(true);
    try {
      await transport.call('checkpoint.retry', { threadId, turnId: pending.turnId, commandId: newClientId() });
      toast({ title: t(detailMessages, 'checkpointSaved'), tone: 'success' });
    } catch (problem) {
      toast({ title: t(detailMessages, 'checkpointFailed'), description: toTransportError(problem).message, tone: 'danger' });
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
      </div>
      {check.error || (!check.loading && !pending) ?
        <Button size="sm" onClick={check.reload}>{t(detailMessages, 'checkpointRefresh')}</Button> :
        <Button size="sm" data-checkpoint-retry="" variant="primary" loading={saving} disabled={!pending}
          onClick={() => void retry()}>{t(detailMessages, 'checkpointRetry')}</Button>}
    </div>
  );
}
