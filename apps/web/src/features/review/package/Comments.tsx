import { useRef, useState } from 'react';
import { Button, Dialog, Textarea, useToast } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { Annotation, AnnotationSide, ReviewTarget } from '../../../lib/transport.ts';
import { newClientId } from '../../threads/shared/format.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

export type Selection = { path: string; side: AnnotationSide; line: number; endLine: number };

function label(item: Selection | Annotation, en: boolean) {
  const side = item.side === 'old' ? (en ? 'Old' : '原文') : (en ? 'New' : '新文');
  return item.path + ' · ' + side + ' L' + item.line + (item.endLine && item.endLine !== item.line ? '–' + item.endLine : '');
}

export function CommentEditor({ target, selection, done, cancel }: {
  target: ReviewTarget; selection: Selection; done: () => void; cancel: () => void;
}) {
  const transport = useTransport();
  const en = useLocale() === 'en';
  const { toast } = useToast();
  const [body, setBody] = useState('');
  const [end, setEnd] = useState(String(selection.endLine));
  const [busy, setBusy] = useState(false);
  const id = useRef(newClientId());
  const { line, path, side } = selection;
  const submit = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    try {
      await transport.call('change.annotate', { ...target, commandId: id.current, endLine: Number(end), annotation: { line, path, side, body } });
      done();
    } catch (error) {
      toast({ title: toTransportError(error).message, tone: 'danger' });
    } finally { setBusy(false); }
  };
  return <Dialog open onClose={() => { if (!busy) cancel(); }} title={en ? 'Add comment' : '添加批注'}
    footer={<><Button disabled={busy} onClick={cancel}>{en ? 'Cancel' : '取消'}</Button>
      <Button variant="primary" disabled={busy || !body.trim() || !end} onClick={() => void submit()}>{en ? 'Save' : '保存批注'}</Button></>}>
    <div className="m-review__editor">
      <strong>{label(selection, en)}</strong>
      <label>{en ? 'Through line' : '截止行'} <input className="m-select" type="number" value={end} min={line} max={line + 49} disabled={busy}
        onChange={e => { setEnd(e.target.value); id.current = newClientId(); }} /></label>
      <Textarea autoFocus rows={4} value={body} maxLength={4000} disabled={busy} aria-label={en ? 'Comment' : '批注内容'}
        placeholder={en ? 'What should change?' : '说明需要改进的地方…'} onChange={e => { setBody(e.target.value); id.current = newClientId(); }} />
    </div>
  </Dialog>;
}

export function Comments({ target, notes, disabled, reload, locate, agent }: {
  target: ReviewTarget; notes: Annotation[]; disabled: boolean; reload: () => void;
  locate: (note: Annotation) => void; agent: boolean;
}) {
  const transport = useTransport();
  const en = useLocale() === 'en';
  const { toast } = useToast();
  const [preview, setPreview] = useState<{ text: string; ids: string[]; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [all, setAll] = useState(false);
  const open = notes.filter(note => !note.resolved);
  const ids = open.map(note => note.id).filter(id => selected.includes(id));
  const run = async (work: () => Promise<void>) => {
    if (busy || disabled) return;
    setBusy(true);
    try { await work(); }
    catch (error) { toast({ title: toTransportError(error).message, tone: 'danger' }); }
    finally { setBusy(false); }
  };
  const toggle = (note: Annotation) => run(async () => {
    await transport.call('change.resolveAnnotation', { ...target, annotationId: note.id, resolved: !note.resolved });
    setSelected(prev => prev.filter(id => id !== note.id));
    reload();
  });
  const check = () => run(async () => {
    const { text } = await transport.call('change.previewAnnotations', { ...target, annotationIds: ids });
    setPreview({ text, ids, key: newClientId() });
  });
  const send = () => run(async () => {
    if (!preview) return;
    const result = await transport.call('change.sendAnnotations', { ...target, annotationIds: preview.ids, clientMessageId: preview.key });
    setSelected([]);
    setPreview(null);
    toast({ title: result.warning ?? (en ? 'Feedback submitted' : '审查意见已提交到线程'), tone: 'success' });
    reload();
  });
  return <section className="m-review__comments">
    <div className="m-review__bar">
      <strong>{en ? 'Open comments' : '未解决批注'} · {open.length}</strong>
      {open.length < notes.length && <Button size="sm" variant="ghost" onClick={() => setAll(!all)}>
        {all ? (en ? 'Hide resolved' : '隐藏已解决') : (en ? 'Show resolved' : '显示已解决')}</Button>}
      {agent && open.length > 0 && <>
        <Button size="sm" variant="ghost" onClick={() => setSelected(ids.length === open.length ? [] : open.map(note => note.id))}>
          {ids.length === open.length ? (en ? 'Clear' : '取消全选') : (en ? 'Select all' : '全选')}</Button>
        <Button size="sm" disabled={busy || disabled || !ids.length || ids.length > 30} onClick={() => void check()}>
          {en ? 'Preview feedback' : '预览回传'} · {ids.length}</Button>
      </>}
    </div>
    {!agent && <small>{en ? 'Terminal threads only store comments locally.' : '终端线程仅保存批注，不会把意见作为命令执行。'}</small>}
    {ids.length > 30 && <small>{en ? 'Select up to 30 comments.' : '每批最多选择 30 条批注。'}</small>}
    {(all ? notes : open).map(note => <article key={note.id}>
      <div className="m-review__bar">
        {agent && !note.resolved && <input type="checkbox" aria-label={label(note, en)} checked={ids.includes(note.id)}
          onChange={e => setSelected(e.target.checked ? [...ids, note.id] : ids.filter(id => id !== note.id))} />}
        <button type="button" className="m-review__jump" disabled={note.location === 'lost'} onClick={() => locate(note)}>{label(note, en)}</button>
        {note.location === 'lost' && <small>{en ? 'Location lost · verify manually' : '未找到原位置，请核对'}</small>}
        {note.location === 'moved' && <small>{en ? 'Moved' : '位置已更新'}</small>}
        {note.location === 'renamed' && <small>{en ? 'Renamed' : '已跟随重命名'}</small>}
        <Button size="sm" variant="ghost" disabled={busy || disabled} onClick={() => void toggle(note)}>
          {note.resolved ? (en ? 'Reopen' : '重新打开') : (en ? 'Resolve' : '标记解决')}
        </Button>
      </div>
      <p>{note.body}</p>
    </article>)}
    <Dialog open={!!preview} title={en ? 'Send to the current agent' : '发送给当前线程的智能体'} onClose={() => { if (!busy) setPreview(null); }}
      footer={<><Button disabled={busy} onClick={() => setPreview(null)}>{en ? 'Cancel' : '取消'}</Button>
        <Button variant="primary" disabled={busy || disabled} onClick={() => void send()}>{en ? 'Send feedback' : '发送审查意见'}</Button></>}>
      <pre className="m-review__preview">{preview?.text}</pre>
    </Dialog>
  </section>;
}
