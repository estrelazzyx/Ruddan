import type { ImBinding } from '../../../lib/transport.ts';
import { relayOrigin } from './route.ts';

type Bot=Pick<ImBinding,'platform'|'id'|'receiverOptional'>;
const prefix=(bot:Bot)=>['rd1',bot.platform,bot.id,bot.receiverOptional?1:0,''].join('.');

/** 只生成本次连接使用的独立随机值。平台凭据不参与生成，也不从主机读取。 */
export function receiverCode(bot:Bot) {
  const bytes=crypto.getRandomValues(new Uint8Array(32));
  const token=btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  return prefix(bot)+token;
}

export function receiverToken(bot:Bot,code:string) {
  const start=prefix(bot);
  if (!code.startsWith(start)) return;
  const value=code.slice(start.length);
  return /^[A-Za-z0-9_-]{43}$/.test(value)?value:undefined;
}

/** 只生成配置文本，不发起网络请求。只允许独立 HTTPS 域名，不把路径或任意输入写进 Caddyfile。 */
export function publicOrigin(value:string) {
  if (!/^https:\/\/[^\s\/@:?#\\%]+(?::\d{1,5})?\/?$/i.test(value) || /[\s\p{Cc}]/u.test(value)) return;
  const origin=relayOrigin(value);
  if (!origin?.startsWith('https://')) return;
  const {hostname,port}=new URL(origin);
  if (port==='0' || hostname.length>253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname)) return;
  return origin;
}

export function webhookPort(bot:Bot,origin:string) {
  return bot.platform!=='telegram' || ['','80','88','8443'].includes(new URL(origin).port);
}

function proxy(bot:Bot,value:string,local?:string) {
  const origin=publicOrigin(value);
  if (!origin || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(bot.id)) return;
  const {host,port}=new URL(origin);
  const events=bot.platform==='wecom'?'GET POST':'POST';
  const target=local ?? '127.0.0.1:47910';
  const rule=(name:string,path:string,method:string)=>[
    '  @'+name+' {',
    '    path '+path+bot.id,
    '    method '+method,
    '    header !Upgrade',
    '  }',
    '  handle @'+name+' {',
    ...(!local ? ['    reverse_proxy '+target] : [
      '    reverse_proxy '+target+' {',
      '      header_up Host '+target,
      '    }',
    ]),
    '  }',
  ];
  return [
    (port==='80'?'https://':'')+host+' {',
    ...rule('events','/api/im/',events),
    ...(local ? [] : rule('poll','/api/im-receiver/','POST')),
    '  handle {',
    '    respond 404',
    '  }',
    '}',
  ].join('\n');
}

export function receiverProxy(bot:Bot,value:string) {
  return proxy(bot,value);
}

export function directSetup(bot:Bot,value:string,hostUrl:string) {
  const origin=publicOrigin(value);
  const port=/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(hostUrl)?.[1];
  if (!origin || !port || Number(port)>65535 || !webhookPort(bot,origin)) return;
  const config=proxy(bot,origin,'127.0.0.1:'+port);
  if (config) return {url:origin+'/api/im/'+bot.id,config};
}
