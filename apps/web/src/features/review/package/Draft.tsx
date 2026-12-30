import { useState } from 'react';
import { Button, Textarea, useToast } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { RpcResult } from '../../../lib/transport.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

export function Draft({ snapshot, source, disabled, value, setValue, hash, setHash, setBusy }: {
  snapshot: RpcResult<'change.get'>; source: 'branch' | 'staged'; disabled: boolean;
  value: string; setValue: (value: string) => void;
  hash: string; setHash: (hash: string) => void; setBusy: (busy: boolean) => void;
}) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const { toast } = useToast();
  const [override, setPlain] = useState<boolean>();
  const plain = override ?? (snapshot.draftStyle === 'plain');
  const commit = source === 'staged';
  const generate = async () => {
    if (value && !window.confirm(en ? 'Replace the current text?' : '替换已有的说明？')) return;
    setBusy(true);
    try {
      const { text } = await transport.call('change.describe', {
        threadId: snapshot.pkg.threadId, source, expectedHash: snapshot.hash,
        style: plain ? 'plain' : 'conventional', ...(snapshot.baseBranch ? { baseBranch: snapshot.baseBranch } : {}),
      });
      setValue(text);
      setHash(snapshot.hash);
    } catch (error) {
      toast({ title: toTransportError(error).message, tone: 'danger' });
    } finally { setBusy(false); }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast({ title: en ? 'Copied' : '已复制', tone: 'success' });
    } catch {
      toast({ title: en ? 'Select the text to copy it manually' : '请选中文本手动复制', tone: 'danger' });
    }
  };
  return <>
    <div className="m-review__bar">
      <Button data-draft-generate={source} size="sm" disabled={disabled} onClick={() => void generate()}>
        {commit ? (en ? 'Draft commit message' : '生成提交说明') : (en ? 'Draft PR description' : '生成 PR 描述')}
      </Button>
      <label><input data-draft-style={source} type="checkbox" checked={!plain} onChange={e => setPlain(!e.target.checked)} />
        {en ? 'Conventional prefix' : '添加类型前缀'}</label>
      {!commit && value && <Button size="sm" onClick={() => void copy()}>{en ? 'Copy Markdown' : '复制 Markdown'}</Button>}
      {value && hash && hash !== snapshot.hash && <small>{en ? 'Changes updated. Check the draft.' : '差异已变化，请重新核对说明。'}</small>}
    </div>
    {!commit && value && <Textarea aria-label={en ? 'PR description' : 'PR 描述'} rows={12} disabled={disabled} value={value} onChange={e => setValue(e.target.value)} />}
  </>;
}
