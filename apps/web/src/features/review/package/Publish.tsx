import { IssueLink } from '../../threads/shared/Issues.tsx';
import { useState } from 'react';
import { Button, Dialog, Input, Textarea, useToast } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { RpcResult } from '../../../lib/transport.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

export function Publish({ snapshot, disabled, draft, reload, setBusy }: {
  snapshot: RpcResult<'change.get'>; disabled: boolean; draft: string; reload: () => void; setBusy: (busy: boolean) => void;
}) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const { toast } = useToast();
  const { pkg, branch, head, remotes } = snapshot;
  const threadId = pkg.threadId;
  const [action, setAction] = useState<'push' | 'pr' | null>(null);
  const [remote, setRemote] = useState('');
  const [base, setBase] = useState('');
  const [title, setTitle] = useState('');
  const [includeIssues, setIncludeIssues] = useState(true);
  const [body, setBody] = useState('');
  const [plan, setPlan] = useState<RpcResult<'git.publishPlan'> | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const create = action === 'pr';
  const open = (kind: 'push' | 'pr') => {
    const selected = remotes?.includes('origin') ? 'origin' : remotes?.[0] ?? '';
    setRemote(selected);
    setIncludeIssues(true);
    const target = snapshot.baseBranch || 'main';
    setBase(target.startsWith(selected + '/') ? target.slice(selected.length + 1) : target);
    setError('');
    setAction(kind);
  };
  const close = () => {
    if (pending) return;
    if (plan) void transport.call('git.cancelPublish', { threadId, ticket: plan.ticket }).catch(() => {});
    setPlan(null);
    setAction(null);
  };
  const submit = async () => {
    if (pending || disabled || !head || !branch) return;
    setPending(true);
    setBusy(true);
    setError('');
    try {
      if (!plan) {
        setPlan(await transport.call('git.publishPlan', {
          threadId, remote, expectedBranch: branch, expectedHead: head,
          ...(create ? { pr: { base: base.trim(), title: title.trim(), body,
            ...(includeIssues && snapshot.issues?.length ? { issueUrls: snapshot.issues.map(i => i.url) } : {}) } } : {}),
        }));
        return;
      }
      const params = { threadId, ticket: plan.ticket };
      if (create) {
        await transport.call('git.createPr', params);
        setBody('');
        setTitle('');
      } else await transport.call('git.push', params);
      setPlan(null);
      setAction(null);
      reload();
      toast({ title: create ? (en ? 'PR created' : '已创建 PR') : (en ? 'Branch pushed' : '已推送分支'), tone: 'success' });
    } catch (err) {
      setPlan(null);
      setError(toTransportError(err).message);
      if (plan) reload();
    } finally { setBusy(false); setPending(false); }
  };
  const label = create ? (en ? 'Push and create PR' : '推送并创建 PR') : (en ? 'Push branch' : '推送分支');
  return <>
    {remotes && head && branch && transport.supports('git.publishPlan') && <div className="m-review__bar">
      {remotes.length ? <>
        <Button size="sm" disabled={disabled} onClick={() => open('push')}>{en ? 'Push branch' : '推送分支'}</Button>
        <Button size="sm" disabled={disabled} onClick={() => open('pr')}>{en ? 'Create PR' : '创建 PR'}</Button>
        <small>{en ? 'Only committed changes will be pushed.' : '仅推送已提交的内容'}</small>
      </> : <small>{en ? 'Configure a Git remote to publish.' : '此仓库尚未配置 Git 远端，配置后即可推送。'}</small>}
    </div>}
    <Dialog open={!!action} title={label} onClose={close} footer={<>
      <Button disabled={pending} onClick={close}>{en ? 'Cancel' : '取消'}</Button>
      <Button variant="primary" disabled={disabled || pending || !remote || (create && (!title.trim() || !base.trim()))} onClick={() => void submit()}>
        {pending ? (en ? 'Working…' : '处理中…') : plan ? label : (en ? 'Review details' : '核对发布内容')}
      </Button>
    </>}>
      <div className="m-publish">
        {error && <div role="alert" className="m-review__notice">{error}</div>}
        {plan ? <>
          <strong>{remote} · {plan.destination}</strong>
          <code>{plan.branch} · {plan.head}</code>
          {plan.dirty && <div className="m-review__notice">{en ? 'Uncommitted changes will not be pushed. Check the description.' : '工作区还有未提交内容，本次不会推送这些改动。请核对描述。'}</div>}
          {plan.hooks.length > 0 && <div className="m-review__notice">{en ? 'Local hooks will run' : '本次将执行本地钩子'}{'\n'}{plan.hooks.join('\n')}</div>}
          {create && <><strong>{plan.branch} → {base.trim()} · {title.trim()}</strong><pre>{plan.prBody ?? body}</pre></>}
          <small>{en ? 'Confirm this publication within two minutes.' : '确认仅对本次发布有效，两分钟后过期。'}</small>
        </> : <>
          <label>{en ? 'Remote' : '远端'}<select value={remote} disabled={pending} onChange={e => setRemote(e.target.value)}>
            {remotes?.map(r => <option key={r}>{r}</option>)}
          </select></label>
          <code>{branch} · {head?.slice(0, 10)}</code>
          {create && <>
            <label>{en ? 'Target branch' : '目标分支'}<Input value={base} disabled={pending} onChange={e => setBase(e.target.value)} /></label>
            <label>{en ? 'PR title' : 'PR 标题'}<Input value={title} maxLength={256} disabled={pending} onChange={e => setTitle(e.target.value)} /></label>
            <label>{en ? 'Description' : '描述'}<Textarea rows={7} value={body} maxLength={50000} disabled={pending} onChange={e => setBody(e.target.value)} /></label>
            {!!snapshot.issues?.length && <div className="m-issues">
              <label><input type="checkbox" checked={includeIssues} disabled={pending} onChange={e => setIncludeIssues(e.target.checked)} />
                {en ? 'Include linked issue URLs in the published PR' : '在发布的 PR 中附上关联工单链接'}</label>
              {snapshot.issues.map(issue => <div key={issue.url}><IssueLink issue={issue} /><small>{issue.url}</small></div>)}
              <small>{en ? 'Check that the PR audience may see these URLs. No close keywords are added.'
                : '请确认 PR 读者可以看到这些地址。不会添加自动关闭工单的关键字。'}</small>
            </div>}
            {draft && <Button disabled={pending} onClick={() => {
              if (!body || window.confirm(en ? 'Replace the description?' : '替换当前描述？')) setBody(draft);
            }}>{en ? 'Use branch draft' : '填入分支对比草稿'}</Button>}
          </>}
        </>}
      </div>
    </Dialog>
  </>;
}
