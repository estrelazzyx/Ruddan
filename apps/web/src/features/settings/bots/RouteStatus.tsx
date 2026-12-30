import type { ImBinding, ImListing } from '../../../lib/transport.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { approvalRoute } from './route.ts';

export function RouteStatus({ bot, listing }: {bot: ImBinding; listing: ImListing}) {
  const en = useLocale() === 'en';
  const mode = approvalRoute(bot, listing);
  const relay = bot.relay;
  const labels = {
    connecting: ['正在连接收件机', 'Connecting to receiver'],
    online: ['收件机已连接', 'Receiver connected'],
    offline: ['收件机未连接', 'Receiver disconnected'],
    paused: ['收件机已暂停', 'Receiver paused'],
  };
  if (!relay && (mode === 'native' || mode === 'local')) return null;
  return <div className="m-bots__route">
    {relay && <span data-receiver-state={relay.state} data-live={relay.state === 'online'}>
      {labels[relay.state][en ? 1 : 0]}
    </span>}
    {(mode === 'card' || mode === 'text') && <span data-approval-route={mode}>
      {mode === 'card' ? en ? 'Approval cards' : '卡片审批' : en ? 'Text approvals' : '文字审批'}
    </span>}
  </div>;
}

export function ReceiverDetails({ bot }: {bot: ImBinding}) {
  const en = useLocale() === 'en';
  const relay = bot.relay;
  if (!relay) return null;
  const at = relay.lastConnectedAt;
  return <>
    <p>{at ? (en ? 'Last connected ' : '上次连接 ') + new Date(at).toLocaleString(en ? 'en' : 'zh-CN')
      : en ? 'Waiting for the first successful connection.' : '尚未首次连接成功。'}</p>
    <p>{en ? 'Use this binding ID in your self-hosted receiver settings.' : '在自托管收件机上配置此绑定编号。'}</p>
    <code dir="ltr" data-bot-bind-key="">{bot.id}</code>
    <p>{en
      ? 'After the first sync, the receiver must stay online. It can hold tasks for up to 24 hours. You must confirm new offline tasks here. Offline approvals do not carry over.'
      : '首次同步后，请保持收件机在线。离线派活最多暂存 24 小时，回到此页逐条确认才会启动。离线审批不会补执行。'}</p>
  </>;
}

export function ButtonHelp({ bot }: {bot: ImBinding}) {
  const en = useLocale() === 'en';
  return <p data-card-setup={bot.platform}>{bot.platform === 'dingtalk'
    ? en ? 'Check the published DingTalk template and callback route. Saving the fields does not test the card.' :
      '请核对钉钉卡片模板已发布，回调路由已配置。保存资料不会发送测试卡片。'
    : en ? 'Check that the WeCom app accepts template card events. Saving the fields does not test delivery.' :
      '请核对企业微信应用已接收模板卡片事件。保存资料不会发送测试卡片。'}</p>;
}
