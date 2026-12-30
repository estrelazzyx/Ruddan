import { Input } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { ImPlatform } from '../../../lib/transport.ts';
import { cardFields } from './route.ts';

const names: Record<string, [string, string]> = {
  cardTemplateId: ['卡片模板 ID', 'Card template ID'],
  cardRouteKey: ['卡片回调路由键', 'Card route key'],
  cardSecret: ['卡片回调密钥', 'Card callback secret'],
  corpId: ['企业 ID', 'Corp ID'],
};

interface CardCredentials {
  keys: string[];
  credentials: Record<string, string>;
  change: (next: Record<string, string>) => void;
}

export function DingTalkFields({ keys, credentials, change }: CardCredentials) {
  const en = useLocale() === 'en';
  const { missing } = cardFields(keys, credentials);
  const label = (name: string) => names[name]?.[en ? 1 : 0] ?? name;
  return <div>
    <details className="m-bots__extra" data-card-credentials="">
      <summary>{en ? 'DingTalk approval cards (optional)' : '钉钉审批卡片（选填）'}</summary>
      <div className="m-bots__options">
        <p className="m-form__hint">{en
          ? 'Enter all four fields for card buttons. Leave all four empty for text commands. Set the approval permissions in the next step.'
          : '使用按钮审批需填齐以下四项。全部留空可用文字指令。下一步再选择谁能审批。'}</p>
        {keys.map(key => <label key={key}>{label(key)}
          <Input type="password" data-credential={key} value={credentials[key] ?? ''}
            spellCheck={false} maxLength={4096} autoComplete="new-password" dir="ltr"
            onChange={event => change({ ...credentials, [key]: event.target.value.trim() })}/>
        </label>)}
      </div>
    </details>
    {!!missing.length && <p className="m-form__warning" role="status" data-card-incomplete="">
      {en ? 'Still needed ' : '还需填写'}{missing.map(label).join(en ? ', ' : '、')}
    </p>}
  </div>;
}

export function ApprovalChoice({ platform, ready, value, change, credentials, back }: {
  platform: ImPlatform; ready: boolean; value: boolean; change: (checked: boolean) => void;
  credentials: boolean; back: () => void;
}) {
  const en = useLocale() === 'en';
  if (!ready) return <div className="m-bots__options" data-card-fallback="">
    <p>{en ? 'Approvals use text commands.' : '当前使用文字指令审批。'}</p>
    <button className="m-action-link" type="button" onClick={back}>{en
      ? credentials ? 'Enter DingTalk card details' : 'Replace credentials to add card details'
      : credentials ? '返回补齐钉钉卡片资料' : '返回更换凭据，补齐卡片资料'}</button>
  </div>;
  return <div className="m-bots__options">
    <label className="m-bots__check">
      <input type="checkbox" data-bot-cards="" checked={value} onChange={event => change(event.target.checked)} />
      {en ? 'Use approval cards in chat' : '在会话里使用审批卡片'}
    </label>
    <p className="m-form__hint">{!value
      ? en ? 'Authorized members can still use text commands.' : '已授权的成员仍可用文字指令审批。'
      : platform === 'wecom'
        ? en ? 'WeCom uses this app’s credentials. Enable template card events in WeCom.' : '企业微信沿用应用凭据。请在企业微信中启用模板卡片事件。'
        : en ? 'Check the template and callback route in DingTalk before use.' : '请在钉钉中核对卡片模板和回调路由。'}</p>
  </div>;
}
