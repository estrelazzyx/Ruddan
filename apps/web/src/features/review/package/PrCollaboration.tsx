import { useEffect, useState } from 'react';
import { Button, Dialog, Input, Textarea, useToast } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { PrDraft, PrEdit, PrRequest, PrText, PullRequest, RpcResult } from '../../../lib/transport.ts';
import { newClientId } from '../../threads/shared/format.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

type Props = { pr: PullRequest; threadId: string; disabled: boolean; agent: boolean; reload: () => void };
type Prompt = { request: PrRequest; text: string; key: string };
type Preview = RpcResult<'git.prPreview'>;

function Content({ edit, en }: { edit: PrEdit; en: boolean }) {
  return <>
    {edit.action === 'update' && <strong>{edit.title}</strong>}
    <pre>{edit.body || (en ? '(Empty description)' : '（说明为空）')}</pre>
  </>;
}

export function PrCollaboration({ pr, threadId, disabled, agent, reload }: Props) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [doc, setDoc] = useState<PrText | null>(null);
  const [action, setAction] = useState<PrEdit['action']>('comment');
  const [comment, setComment] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [instruction, setInstruction] = useState('');
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [draft, setDraft] = useState<PrDraft>({ state: 'none' });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const snapshotId = pr.snapshot!.id;
  const version = doc?.version;
  const update = action === 'update';
  const hasAgent = agent && transport.supports('git.prAsk') && transport.supports('git.prDraft');
  const canAsk = hasAgent && (!update || (!!doc?.editable && doc.body.length <= 12000));
  const changed = update ? !!title.trim() && (title.trim() !== doc?.title || body !== doc?.body) : !!comment.trim();
  const locked = busy || disabled;
  const label = en ? 'Comment or edit PR' : '评论或更新 PR';
  const publishLabel = update ? (en ? 'Confirm PR update' : '确认更新 PR') : (en ? 'Confirm comment' : '确认发布评论');

  useEffect(() => {
    if (!open || !canAsk || !version || preview || prompt || busy) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const reply = await transport.call('git.prDraft', { threadId, snapshotId, version, action });
        if (disposed) return;
        setDraft(reply);
        if (reply.state === 'waiting') timer = setTimeout(poll, 1500);
      } catch (err) {
        if (!disposed) {
          setDraft({ state: 'none' });
          setError(toTransportError(err).message);
        }
      }
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [open, canAsk, version, preview, prompt, busy, threadId, snapshotId, action, transport]);

  const run = async (task: () => Promise<void>) => {
    if (locked) return;
    setError('');
    setBusy(true);
    try { await task(); }
    catch (err) { setError(toTransportError(err).message); }
    finally { setBusy(false); }
  };
  const read = async () => {
    setOpen(true);
    setDoc(null);
    setPreview(null);
    setPrompt(null);
    setDraft({ state: 'none' });
    setAction('comment');
    setComment('');
    setInstruction('');
    const current = await transport.call('git.prRead', { threadId, snapshotId });
    setTitle(current.title);
    setBody(current.body);
    setDoc(current);
  };
  const showPrompt = async () => {
    if (!version) return;
    const request: PrRequest = { threadId, snapshotId, version, action, instruction, locale: en ? 'en' : 'zh' };
    const { text } = await transport.call('git.prPrompt', request);
    setPrompt({ text, request, key: newClientId() });
  };
  const submit = async () => {
    if (!version) return;
    if (prompt) {
      const result = await transport.call('git.prAsk', { ...prompt.request, clientMessageId: prompt.key });
      if (result.warning) toast({ title: result.warning, tone: 'warning' });
      setDraft({ state: 'waiting' });
      setPrompt(null);
    } else if (!preview) {
      const edit: PrEdit = update ? { action: 'update', title, body } : { action: 'comment', body: comment };
      setPreview(await transport.call('git.prPreview', { threadId, snapshotId, version, edit }));
    } else {
      try { await transport.call('git.prApply', { threadId, ticket: preview.ticket }); }
      finally { setPreview(null); }
      setOpen(false);
      setDoc(null);
      try {
        await transport.call('git.refreshPr', { threadId, url: pr.url });
        toast({ title: update ? (en ? 'PR updated' : 'PR 已更新') : (en ? 'Comment posted' : '评论已发布'), tone: 'success' });
      } catch {
        toast({ title: en ? 'Published. Refresh the PR to see the result.' : '已发布，同步失败。请稍后同步 PR，无需重复发布。', tone: 'warning' });
      }
      reload();
    }
  };
  const fill = (edit: PrEdit) => {
    if (edit.action !== action) return;
    if (edit.action === 'comment') setComment(edit.body);
    else { setBody(edit.body); setTitle(edit.title); }
    setError('');
  };
  const close = () => { setOpen(false); setDoc(null); };
  const back = () => {
    if (!prompt && !preview) return close();
    setPrompt(null);
    setPreview(null);
    setError('');
  };
  return <>
    <Button size="sm" disabled={locked} onClick={() => void run(read)}>{label}</Button>
    <Dialog open={open} title={label + ' #' + pr.id} onClose={close} footer={<>
      <Button disabled={busy} onClick={back}>{preview || prompt ? (en ? 'Back to draft' : '返回编辑') : (en ? 'Close' : '关闭')}</Button>
      {doc && <Button variant="primary" disabled={locked || (!prompt && !preview && !changed)} onClick={() => void run(submit)}>
        {busy ? (en ? 'Working…' : '处理中…') : prompt ? (en ? 'Ask agent to draft' : '发给智能体起草')
          : preview ? publishLabel : (en ? 'Review before publishing' : '核对发布内容')}
      </Button>}
    </>}>
      <div className="m-publish m-pr-edit">
        <a href={pr.url} target="_blank" rel="noopener noreferrer">{pr.url} ↗</a>
        {error && <div role="alert" className="m-review__notice">{error}</div>}
        {!doc && busy && <small role="status">{en ? 'Reading PR…' : '正在读取 PR…'}</small>}
        {doc && (prompt ? <>
          <strong>{en ? 'Check what will be sent to this thread' : '核对即将发给当前线程的内容'}</strong>
          <small>{en ? 'The prompt includes external text. It will be saved in the thread and sent to its model.'
            : '内容包含外部文本，会保存在当前线程并发送给所选模型。请检查是否有敏感信息。'}</small>
          <pre>{prompt.text}</pre>
        </> : preview ? <>
          <strong>{update ? (en ? 'New title and description' : '更新后的标题和说明') : (en ? 'Public comment' : '待发布的评论')}</strong>
          <section className="m-pr__draft"><Content en={en} edit={preview.edit} /></section>
          {update && <details><summary>{en ? 'View original' : '查看原文'}</summary>
            <Content en={en} edit={{ action: 'update', title: doc.title, body: doc.body }} /></details>}
          <code>{en ? 'Preview ID' : '预览编号'} · {preview.previewId}</code>
          <small>{en ? 'Valid for two minutes. Check the ID in the desktop dialog before publishing from your account.'
            : '预览两分钟内有效。请在系统弹窗里核对编号，确认后将以你的平台账号发布。'}</small>
        </> : <>
          <details><summary>{doc.title}</summary><pre>{doc.body || (en ? 'No description' : '暂无说明')}</pre></details>
          <div className="m-review__bar">
            {(['comment', 'update'] as const).map(value => <Button key={value} size="sm" aria-pressed={value === action}
              disabled={locked || (value === 'update' && !doc.editable)} variant={value === action ? 'primary' : 'secondary'}
              onClick={() => { if (value !== action) { setDraft({ state: 'none' }); setAction(value); setError(''); } }}>
              {value === 'comment' ? (en ? 'Comment' : '写评论') : (en ? 'Edit PR' : '更新标题和说明')}
            </Button>)}
          </div>
          {!doc.editable && <small>{en ? 'The original was redacted or shortened. Only comments are available.'
            : '原文经过脱敏或截断，仅可评论。'}</small>}
          {update && <label>{en ? 'Title' : '标题'}<Input maxLength={256} value={title} disabled={locked} onChange={e => setTitle(e.target.value)} /></label>}
          <label>{update ? (en ? 'Description' : 'PR 说明') : (en ? 'Comment text' : '评论正文')}
            <Textarea rows={update ? 7 : 4} maxLength={50000} disabled={locked} value={update ? body : comment}
              onChange={e => (update ? setBody : setComment)(e.target.value)} />
          </label>
          {hasAgent && !canAsk && <small>{en ? 'This description is too long for agent drafting.' : '说明过长，请手动编辑。'}</small>}
          {canAsk && <section className="m-pr__draft">
            {draft.state === 'waiting' ? <span role="status">{en ? 'Drafting in the current thread…' : '智能体正在当前线程起草…'}</span> : <>
              {draft.state === 'invalid' && <small>{en ? 'No usable draft. Check the thread or edit manually.' : '未得到可用草稿，请查看线程或手动填写。'}</small>}
              {draft.state === 'ready' && <><strong>{en ? 'Agent draft' : '智能体草稿'}</strong>
                <Content en={en} edit={draft.edit} />
                <div><Button size="sm" disabled={locked} onClick={() => fill(draft.edit)}>
                  {changed ? (en ? 'Replace my text with draft' : '用草稿替换已编辑内容') : (en ? 'Use draft' : '填入草稿')}
                </Button></div>
              </>}
              <label>{en ? 'Instructions for agent (optional)' : '给智能体的要求（可选）'}
                <Input maxLength={2000} value={instruction} disabled={locked} onChange={e => setInstruction(e.target.value)} />
              </label>
              <div><Button size="sm" disabled={locked} onClick={() => void run(showPrompt)}>
                {en ? 'Preview agent prompt' : '预览发给智能体的内容'}
              </Button></div>
            </>}
          </section>}
        </>)}
      </div>
    </Dialog>
  </>;
}
