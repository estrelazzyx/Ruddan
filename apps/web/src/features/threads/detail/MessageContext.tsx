import { useRef } from 'react';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { ThreadSummary } from '../../../lib/transport.ts';
import type { useMentions } from './useMentions.tsx';

export type ContextDraft = { model?: string; effort?: string | null; files: File[]; references: ThreadSummary[] };
export const emptyContext: ContextDraft = { files: [], references: [] };

export async function encodeContext(draft: ContextDraft) {
  const files = await Promise.all(draft.files.map(async file => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return { name: file.name, base64: btoa(binary) };
  }));
  return {
    ...(draft.model?.trim() ? { model: draft.model.trim() } : {}),
    ...(draft.effort !== undefined ? { effort: draft.effort } : {}),
    ...(files.length ? { files } : {}),
    ...(draft.references.length ? { mentions: draft.references.map(item => item.id) } : {}),
  };
}

export function canAttach(files: File[]) {
  return files.length <= 20 && files.reduce((n, file) => n + file.size, 0) <= 524288;
}

export function ContextChips({ draft, disabled, change }: {
  draft: ContextDraft; disabled: boolean; change: (next: ContextDraft) => void;
}) {
  const en = useLocale() === 'en';
  const { files, references } = draft;
  if (!files.length && !references.length) return null;
  return <div className="m-context-chips">
    {files.map((file, i) => <button type="button" disabled={disabled} key={i} title={file.name}
      onClick={() => change({ ...draft, files: files.filter((_, index) => index !== i) })}>
      <Icon name="file" size={14} /><span>{file.name}</span><Icon name="close" size={13} />
    </button>)}
    {references.map(item => <button type="button" disabled={disabled} key={item.id} title={item.title}
      onClick={() => change({ ...draft, references: references.filter(ref => ref !== item) })}>
      <Icon name="at" size={14} /><span>{item.title}</span><Icon name="close" size={13} />
    </button>)}
    {references.length > 0 && <small className="m-composer__hint">
      {en ? 'The selected excerpts will be shared with the receiving agent.' : '将向接收消息的智能体分享所选线程的最近对话摘录。'}
    </small>}
  </div>;
}

export function MessageContext({ thread, disabled, addFiles, targetImages, mentions }: {
  mentions: ReturnType<typeof useMentions>;
  thread: ThreadSummary; disabled: boolean;
  addFiles: (files: FileList) => void; targetImages?: boolean;
}) {
  const en = useLocale() === 'en';
  const input = useRef<HTMLInputElement>(null);
  const images = targetImages ?? thread.provider.capabilities.supportsImageInput;
  const attach = (en ? 'Attach ' : '添加附件 · ') + (images ? (en ? 'text or image' : '文本或图片') : (en ? 'text files' : '文本文件')) + ' · 512 KiB';
  return <div className="m-context">
    <input hidden multiple type="file" ref={input} onChange={event => {
      if (event.target.files?.length) addFiles(event.target.files);
      event.target.value = '';
    }} />
    <button className="m-icon-button" type="button" disabled={disabled} onClick={() => input.current?.click()} title={attach} aria-label={attach}>
      <Icon name="clip" size={18} />
    </button>
    {mentions.available && <button className="m-icon-button" type="button" disabled={disabled} onClick={mentions.toggle}
      title={mentions.label} aria-label={mentions.label} aria-expanded={mentions.opened} aria-controls={mentions.controls}
      data-mention-open=""><Icon name="at" size={17} /></button>}
    {mentions.menu}
  </div>;
}
