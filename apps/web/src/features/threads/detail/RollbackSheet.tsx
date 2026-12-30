import { useRef, useState } from 'react';
import { Button, Dialog, Sheet, useToast } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { defineMessages, useLocale, useT } from '../../../lib/i18n/index.ts';
import type { Checkpoint, ThreadSummary } from '../../../lib/transport.ts';
import { formatRelativeTime, newClientId } from '../shared/format.ts';
import { toTransportError, useNow, useTransportCall } from '../shared/hooks.ts';
import { detailMessages as m } from './messages.ts';

const help = defineMessages({
  'zh-CN': {
    intro: '选择检查点后，Ruddan 会先核对智能体的对话位置。只有对话能在该回合继续时，才会恢复文件。',
    backup: '回滚到检查点 {id} 前的备份', turn: '第 {id} 轮结束', title: '检查点 {id}',
    unbound: '未记录对应的对话位置，只能查看。',
    workspace: '请检查项目目录、Git 操作和工作树状态。',
    busy: '请等待当前任务结束，并关闭正在使用该目录的终端。',
    shared: '我确认恢复整个共用目录，包括其他对话在此目录的改动。',
    confirm: '将从「{label}」另开会话继续。原对话保留在记录里，后续回合不会传给新会话。',
    files: '工作区和暂存区会被替换。恢复前会另存一份备份，当前分支的提交不变。',
    start: '恢复文件并续接', working: '正在核对对话和文件…', done: '已恢复文件，下一条消息将从所选回合继续。',
    failed: '恢复未完成。请重新检查会话、程序版本和工作区。',
    unknown: '连接已中断。请先查看线程和检查点记录，确认结果后再操作。',
    loading: '正在读取检查点…',
    interrupted: '上次恢复中断。目标是检查点 {checkpointId}，恢复前的备份是检查点 {backupId}。请核对文件后重新选择。',
  },
  en: {
    intro: 'Ruddan checks the conversation before changing files. Only checkpoints with a verifiable turn can be restored.',
    backup: 'Backup before restoring checkpoint {id}', turn: 'End of turn {id}', title: 'Checkpoint {id}',
    unbound: 'No matching conversation position was recorded. View only.',
    workspace: 'Check the project directory, Git operations and working tree.',
    busy: 'Wait for running tasks to finish and close terminals using this directory.',
    shared: 'I understand this restores the entire shared directory, including changes made by other threads.',
    confirm: 'Continue in a new session from “{label}”. The original history is kept. Later turns will be excluded from the new session.',
    files: 'This replaces the working tree and staging area. Ruddan will back up both first. Branch commits stay unchanged.',
    start: 'Restore files and conversation', working: 'Checking conversation and files…', done: 'Files restored. Your next message will continue from the selected turn.',
    failed: 'Restore incomplete. Check the conversation, CLI version and working tree.',
    unknown: 'Disconnected. Check the thread and its checkpoints before trying again.',
    loading: 'Loading checkpoints…',
    interrupted: 'Restore interrupted. The target was checkpoint {checkpointId}. The earlier state is saved as checkpoint {backupId}. Check your files and choose again.',
  },
});

export default function RollbackSheet({ thread, narrow, onClose, reload }: {
  thread: ThreadSummary; narrow: boolean; onClose: () => void; reload: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const now = useNow();
  const transport = useTransport();
  const { toast } = useToast();
  const threadId = thread.id;
  // 打开面板才读取 Git。确认时沿用用户选择的版本，避免另一窗口的更新被隐式接受。
  const checkpoints = useTransportCall('checkpoint.list', { threadId }, [threadId]);
  const [selected, pick] = useState<Checkpoint | null>(null);
  const [shared, check] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, fail] = useState('');
  const inProgress = useRef(false);
  const live = transport.kind === 'live';
  const supported = thread.provider.capabilities.supportsRollback && transport.supports('checkpoint.revert');
  const list = [...(checkpoints.data?.checkpoints ?? [])].reverse();
  const needsShared = live && (thread.workspace === 'root' || !!thread.sharedWorktree);
  const label = (cp: Checkpoint) => {
    const backup = /^rollback-backup:(\d+)$/.exec(cp.label);
    if (backup) return t(help, 'backup', { id: backup[1]! });
    if (live && cp.turnId) return t(help, 'turn', { id: cp.turnId });
    return cp.label || t(help, 'title', { id: cp.id });
  };
  const cancel = () => { if (!inProgress.current) { pick(null); check(false); } };
  const refresh = () => { fail(''); checkpoints.reload(); };
  async function restore() {
    if (inProgress.current || !selected || !supported || (needsShared && !shared) || (live && !selected.restoreVersion)) return;
    inProgress.current = true;
    setPending(true);
    fail('');
    try {
      await transport.call('checkpoint.revert', {
        threadId, checkpointId: selected.id, commandId: newClientId(),
        ...(live ? { expectedVersion: selected.restoreVersion, allowShared: needsShared && shared } : {}),
      });
      reload();
      toast({ title: live ? t(help, 'done') : t(m, 'rollbackDone'), tone: 'success' });
      onClose();
    } catch (error) {
      const problem = toTransportError(error);
      fail(problem.code === 'outcome_unknown' ? t(help, 'unknown') : locale === 'zh-CN' ? problem.message : t(help, 'failed'));
      pick(null);
      check(false);
      reload();
      checkpoints.reload();
    } finally { inProgress.current = false; setPending(false); }
  }
  return <>
    <Sheet title={t(m, supported ? 'rollbackTitle' : 'snapshots')} open onClose={() => { if (!inProgress.current) onClose(); }}
      side={narrow ? 'bottom' : 'right'}>
      {!thread.provider.capabilities.supportsRollback && <p className="m-form__warning">{t(m, 'rollbackUnsupported')}</p>}
      {supported && live && <p className="m-form__hint">{t(help, 'intro')}</p>}
      {checkpoints.data?.interrupted && <p role="alert" className="m-form__warning">{t(help, 'interrupted', checkpoints.data.interrupted)}</p>}
      {(failure || checkpoints.error) && <div className="m-error" role="alert">{failure || checkpoints.error?.message}</div>}
      {(checkpoints.loading || checkpoints.refreshing) && <p role="status">{t(help, 'loading')}</p>}
      {!checkpoints.loading && !checkpoints.error && list.length === 0 && <p className="m-form__hint">{t(m, 'rollbackEmpty')}</p>}
      <div className="m-rollback">
        {list.map(cp => <div key={cp.id} className="m-rollback__item" data-restore-row={cp.id}>
          <div className="m-rollback__text">
            <div className="m-rollback__label">{label(cp)}</div>
            <div className="m-rollback__time">
              {cp.createdAt ? formatRelativeTime(cp.createdAt, now, locale) : ''}
              {cp.filesChanged !== undefined && <span data-checkpoint-files={cp.filesChanged}>
                {' · '}{t(m, 'checkpointFiles', { count: cp.filesChanged })}
              </span>}
              {cp.isBase && ' · ' + t(m, 'rollbackBase')}
            </div>
            {supported && live && !cp.restoreVersion && <p className="m-form__hint">{t(help, cp.restoreBlock ?? 'unbound')}</p>}
          </div>
          {supported && (!live || cp.restoreVersion) && <Button size="sm"
            disabled={!!checkpoints.data?.pending || thread.isArchived || checkpoints.refreshing || !!checkpoints.error || pending}
            onClick={() => { fail(''); check(false); pick(cp); }}>{t(m, 'rollbackTo')}</Button>}
        </div>)}
        {live && <Button variant="ghost" size="sm" disabled={pending || checkpoints.loading || checkpoints.refreshing}
          onClick={refresh}>{t(m, 'checkpointRefresh')}</Button>}
      </div>
    </Sheet>
    <Dialog open={!!selected} onClose={cancel} title={t(m, 'rollbackConfirmTitle')} footer={<>
      <Button disabled={pending} onClick={cancel}>{t(m, 'cancel')}</Button>
      <Button variant="danger" data-restore-confirm="" disabled={pending || (needsShared && !shared)} loading={pending}
        onClick={() => void restore()}>{live ? t(help, 'start') : t(m, 'confirmRollback')}</Button>
    </>}>
      {selected && (live ? <>
        <p>{t(help, 'confirm', { label: label(selected) })}</p>
        <p>{t(help, 'files')}</p>
        <code className="m-rollback__path" dir="ltr">{thread.cwd}</code>
        {needsShared && <label className="m-rollback__consent"><input type="checkbox" checked={shared} disabled={pending}
          onChange={event => check(event.target.checked)} /><span>{t(help, 'shared')}</span></label>}
      </> : <p>{t(m, 'rollbackConfirmBody', { label: label(selected) })}</p>)}
      {pending && <p role="status">{t(help, 'working')}</p>}
    </Dialog>
  </>;
}
