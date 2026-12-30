import { useState } from 'react';
import { Button, Input } from '@marina/ui';
import type { ImBinding, ImPlatform } from '../../../lib/transport.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { directSetup, publicOrigin, webhookPort } from './receiver-code.ts';
import { platforms } from './BotEditor.tsx';

const configure:Record<ImPlatform,[string,string]>={
  telegram:[
    '在 Bot API 的 setWebhook 中填写公网 URL，secret_token 使用这里的 Secret Token。allowed_updates 包含 message 和 callback_query。群内填写 Bot Username 后，可用 /ruddan@用户名 help 点名。',
    'In setWebhook, use the public URL and set secret_token to your Secret Token. Include message and callback_query in allowed_updates. For groups, set Bot Username and use /ruddan@username help.',
  ],
  feishu:[
    '在「事件与回调」选择开发者服务器。把事件订阅和回调订阅都指向这个地址，分别添加 im.message.receive_v1 和 card.action.trigger。核对应用已发布和授权。',
    'Select your developer server in Events & Callbacks. Use the URL for im.message.receive_v1 events and card.action.trigger callbacks. Publish and authorize the app.',
  ],
  dingtalk:[
    '将企业内部机器人的消息接收设为 HTTP 模式，保存公网地址并发布。使用审批卡片时，再用相同地址注册卡片 callbackRouteKey。群内发命令前先 @机器人。',
    'Select HTTP for your internal bot, set its message URL and publish. For approval cards, register the callbackRouteKey with the same URL. Mention the bot in groups.',
  ],
  wecom:[
    '在自建应用的「接收消息」中填写 URL、Token 和 EncodingAESKey。保存时需要 GET 验证，消息和卡片事件需要 POST。核对应用可见范围与可信 IP。',
    'In your custom app, set the URL, Token and EncodingAESKey for incoming messages. Allow GET verification and POST for messages and card events. Check member scope and trusted IPs.',
  ],
  slack:[
    '将 Events API、Interactivity 和 /ruddan 命令的 Request URL 指向同一地址。按需订阅 app_mention 和 message.im。加入频道后，讨论串内先提及机器人再发 ruddan help。',
    'Set the same Request URL for Events API, Interactivity and /ruddan. Subscribe to app_mention and message.im as needed. Invite the bot. In threads, mention it and type ruddan help.',
  ],
  discord:[
    '填写 Interactions Endpoint URL 并通过 PING。注册 /ruddan 应用命令及无参数的 help 子命令，再配置 run、status、approve、reject。请授予机器人查看频道和发消息权限。',
    'Set the Interactions Endpoint URL and verify PING. Register /ruddan with a help subcommand that takes no options, plus run, status, approve and reject. Allow the bot to view and send messages in the channel.',
  ],
};

function Copy({text,label,kind}:{text:string;label:string;kind:string}) {
  const en=useLocale()==='en';
  const [result,show]=useState<'ok'|'manual'>();
  return <div className="m-bots__line">
    <Button type="button" size="sm" data-copy-callback={kind} onClick={async()=>{
      try {await navigator.clipboard.writeText(text);show('ok');} catch {show('manual');}
    }}>{label}</Button>
    {result && <small role="status">{result==='ok' ? en?'Copied':'已复制' : en?'Select and copy manually.':'请手动选中复制。'}</small>}
  </div>;
}

function PortWarning({en}:{en:boolean}) {
  return <p className="m-form__warning" data-webhook-port="">{en?
    'Telegram accepts HTTPS on ports 443, 80, 88 and 8443. Use 443 if possible.':
    'Telegram 的 HTTPS 回调仅支持 443、80、88 和 8443 端口。建议使用 443。'}</p>;
}

interface Address {bot:ImBinding;host:string;input:string;set:(value:string)=>void}

function Direct({bot,host,en,input,set}:Address & {en:boolean}) {
  const origin=publicOrigin(input);
  const setup=directSetup(bot,input,host);
  return <>
    <label>
      {en?'Public HTTPS address':'公网 HTTPS 地址'}
      <Input data-webhook-origin="" autoComplete="off" dir="ltr" placeholder="https://hooks.example.com"
        spellCheck={false} value={input} onChange={e=>set(e.target.value)} aria-invalid={!!input && !setup}/>
    </label>
    {!input ? <small>{en?'Enter your domain to generate a callback and forwarding rules locally. No request is sent.':
      '已有 HTTPS 网关时填入域名，页面仅在本地生成配置，不发起请求。'}</small> :
    !setup ? origin && !webhookPort(bot,origin) ? <PortWarning en={en}/> :
      <small role="alert">{en?'Enter an HTTPS domain without a path, credentials or query.':'请填 https:// 开头的域名，不含路径、账号或查询参数。'}</small> :
    <div className="m-bots__public" key={setup.url}>
      <b>{en?'Callback for the platform':'填到平台后台的回调地址'}</b>
      <code data-webhook-url="" dir="ltr">{setup.url}</code>
      <Copy text={setup.url} kind="url" label={en?'Copy public callback':'复制公网回调地址'}/>
      <details className="m-bots__extra">
        <summary>{en?'HTTPS forwarding · Caddy':'HTTPS 转发示例 · Caddy'}</summary>
        <p>{en?'On the host, forward only this path. Use the loopback Host shown below. Preserve signatures, query and raw body. Merge routes when sharing a domain.':
          '在执行主机上只转发这个路径。上游 Host 使用下方回环地址，保留签名头、查询和原始请求体。同一域名已有配置时请合并路径。'}</p>
        <pre data-webhook-proxy="" dir="ltr">{setup.config}</pre>
        <Copy text={setup.config} kind="config" label={en?'Copy Caddyfile':'复制 Caddy 配置'}/>
      </details>
    </div>}
  </>;
}

export function PublicCallback({bot,host,input,set}:Address) {
  const en=useLocale()==='en';
  const p=bot.platform;
  const cmd=['telegram','discord','slack'].includes(p)?'/ruddan help':'ruddan help';
  const relay=bot.relay;
  const date=(time:number)=>new Date(time).toLocaleString(en?'en':'zh-CN');
  return <>
    {!relay ? <Direct bot={bot} host={host} en={en} input={input} set={set}/> :
      !relay.url.startsWith('https://') ? <p className="m-form__warning" data-webhook-local="">
        {en?'This loopback URL is for local testing only. Set up HTTPS on the receiver before configuring a real platform.':
          '回环地址只供本机测试。接入真实平台前，请先给收件机配置 HTTPS 地址。'}</p> :
        !webhookPort(bot,relay.url) ? <PortWarning en={en}/> : null}
    <div className="m-bots__public" data-webhook-platform={p}>
      <b>{platforms(en)[p]} · {en?'Platform setup':'平台设置'}</b>
      <p>{configure[p][en?1:0]}</p>
      {p==='discord' && relay && <p>{en?
        'For withdrawal before sync, register /ruddan cancel with a required string option named ref for the Q- number.':
        '如需同步前撤回，请注册 /ruddan cancel 子命令，添加必填字符串选项 ref，用来填写 Q- 开头的排队号。'}</p>}
      {!bot.enabled || !bot.credentialsReady ? <p>{en?'Enable this bot and check credentials first.':'请先核对凭据并启用机器人。'}</p> :
        relay && relay.state!=='online' ? <p>{en?'Wait for the receiver to connect before testing.':'请在收件机连接成功后再测试。'}</p> :
        <p>{en?'Use an allowed account and chat to send ':'在授权会话中用获准账号发送 '}
          <code data-webhook-help="" dir="ltr">{cmd}</code>
          {en?'. Look for a help reply. No agent runs and no task history is shared.':'，收到帮助回复即可核对收发。这一步不会启动智能体或展示任务记录。'}</p>}
      {bot.enabled && bot.credentialsReady && <div data-webhook-progress="">
        <small>{en?'Current configuration':'当前配置'}</small>
        <small>{en?'Last command':'最近收件'} · {bot.lastReceivedAt?date(bot.lastReceivedAt):en?'Waiting':'待接收'}</small>
        <small>{en?'Last message accepted by platform':'最近平台受理的消息'} · {bot.lastDeliveredAt?date(bot.lastDeliveredAt):en?'No receipt':'暂无回执'}</small>
      </div>}
    </div>
  </>;
}
