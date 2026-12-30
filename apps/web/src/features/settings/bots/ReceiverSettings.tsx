import { useState } from 'react';
import { Button, Input } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { ImBinding } from '../../../lib/transport.ts';
import { newRoute, relayOrigin, validReceiverToken, type RelayDraft } from './route.ts';

interface Props {
  value: RelayDraft;
  bindingId?: string;
  saved?: ImBinding['relay'];
  change: (draft: RelayDraft) => void;
}
function BindingId({ id }: { id: string }) {
  const en = useLocale() === 'en';
  const [result, show] = useState<'ok' | 'manual'>();
  const copy = async () => {
    try { await navigator.clipboard.writeText(id); show('ok'); }
    catch { show('manual'); }
  };
  return <div>
    <div className="m-bots__head">
      <span>{en ? 'Binding ID' : '绑定编号'}</span>
      <Button type="button" size="sm" data-copy-binding="" onClick={copy}>
        {en ? 'Copy ID' : '复制编号'}
      </Button>
    </div>
    <code data-bot-setup-id="" dir="ltr" tabIndex={0}>{id}</code>
    {result && <p role="status" className="m-form__hint">{result === 'ok' ? (en ? 'Copied' : '已复制') :
      en ? 'Select the ID to copy it manually.' : '请选中编号手动复制。'}</p>}
  </div>;
}

export function ReceiverSettings({ value, saved, change, bindingId }: Props) {
  const en = useLocale() === 'en';
  const direct = value.mode === 'direct';
  const editing = value.mode === 'setup';
  const badUrl = !!value.url && !relayOrigin(value.url);
  const badToken = !!value.token && !validReceiverToken(value.token);
  return <div className="m-bots__options">
    <label className="m-bots__check">
      <input type="checkbox" data-bot-remote="" checked={!direct} onChange={e => change(e.target.checked
        ? saved ? newRoute(saved) : { ...newRoute(), mode: 'setup' }
        : newRoute())} />
      {en ? 'Receive tasks while offline' : '本机离线时也接收任务'}
    </label>
    {direct ? <p className="m-form__hint">{saved
      ? en ? 'After saving, switch the platform callback back to this host.' : '保存后，请把平台的回调地址改回本机入口。'
      : en ? 'For guided setup, save first and open Connection & activity. Select this for manual setup.' : '首次使用请先保存，再到「接入与记录」快速接入。已有地址和令牌可勾选后手动配置。'}</p> : <>
      <p className="m-form__hint">{en
        ? 'Use a receiver you control. Sync it with this host at least once. It can hold tasks for 24 hours. Review each one on this host before starting it. Offline approvals are never queued.'
        : '请先连接并同步一次自己的收件机。它最多暂存任务 24 小时，本机重连后需逐条确认才会启动。离线审批不排队。'}</p>
      {saved && <>
        <code dir="ltr" data-bot-remote-saved="">{saved.url}</code>
        <label className="m-bots__check">
          <input type="checkbox" checked={editing} data-bot-remote-replace=""
            onChange={e => change({ ...newRoute(saved), mode: e.target.checked ? 'setup' : 'keep' })} />
          {en ? 'Manually change address or token' : '手动更换地址或令牌'}
        </label>
      </>}
      {editing && <>
        {saved && <p className="m-form__warning">{en
          ? 'To move to another receiver, use Connection & activity. For manual recovery, disable the old callback and check outstanding tasks first. The old queue is not transferred.'
          : '更换设备请优先从「接入与记录」进入。手动恢复前请停用旧回调，核对未完成的任务。旧队列不会迁移。'}</p>}
        {bindingId ? <BindingId id={bindingId} /> : <p className="m-form__hint">{en
          ? 'After saving, copy the binding ID into your receiver configuration.'
          : '保存后，在接入说明中复制绑定编号，填入收件机配置。'}</p>}
        <label>{en ? 'Receiver address' : '收件机地址'}
          <Input data-bot-remote-url="" value={value.url} autoComplete="off" dir="ltr" spellCheck={false}
            placeholder="https://inbox.example.com" required aria-invalid={badUrl}
            onChange={e => change({ ...value, url: e.target.value.trim() })} />
        </label>
        {badUrl && <small className="m-form__warning" role="status">{en
          ? 'Enter an HTTPS origin without a path, credentials or query.' : '请填 HTTPS 源地址，去掉路径、账号和查询参数。'}</small>}
        <label>{en ? 'Receiver token for this bot' : '此机器人的收件令牌'}
          <Input data-bot-remote-token="" type="password" value={value.token} autoComplete="new-password" dir="ltr"
            required spellCheck={false} aria-invalid={badToken}
            onChange={e => change({ ...value, token: e.target.value.trim() })} />
        </label>
        <small className={badToken ? 'm-form__warning' : 'm-form__hint'}>{en
          ? 'Use the dedicated token from your receiver. Use 32–128 letters, digits, underscores or hyphens.'
          : '填写收件机为此绑定分配的独立令牌。限 32–128 位英文字母、数字、下划线或连字符。'}</small>
      </>}
    </>}
  </div>;
}
