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

/** 只输出规范化的域名和绑定编号。独立站点示例，不包含口令或通配符。 */
export function receiverProxy(bot:Bot,value:string) {
  const origin=relayOrigin(value);
  if (!origin?.startsWith('https://') || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(bot.id)) return;
  const {host,hostname}=new URL(origin);
  if (hostname.length>253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname)) return;
  const callback=bot.platform==='wecom'?'GET POST':'POST';
  return [
    host+' {',
    '  @events {',
    '    path /api/im/'+bot.id,
    '    method '+callback,
    '  }',
    '  @poll {',
    '    path /api/im-receiver/'+bot.id,
    '    method POST',
    '  }',
    '  handle @events {',
    '    reverse_proxy 127.0.0.1:47910',
    '  }',
    '  handle @poll {',
    '    reverse_proxy 127.0.0.1:47910',
    '  }',
    '  handle {',
    '    respond 404',
    '  }',
    '}',
  ].join('\n');
}
