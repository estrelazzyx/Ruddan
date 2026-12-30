import { timingSafeEqual } from 'node:crypto';
import { validatePlatformConfig, type PlatformConfig } from '@marina/im-gateway';
import { platformConfigFields } from '@marina/im-gateway/config';
import { uuid, validToken } from './protocol.ts';

export interface ReceiverRoute {
  id:string;
  token:string;
  credentials:PlatformConfig;
  /** References to other, independently operated chat bots. No forwarding between the two. */
  alternatives?: {id:string;label:string}[];
}

/** 只在双方能核对同一成员和会话编号的范围时提示备选，不跨租户猜测用户身份。 */
export function sharesMemberScope(from:PlatformConfig,to:PlatformConfig):boolean {
  if (from.platform!==to.platform) return false;
  switch (from.platform) {
    case 'wecom':
    case 'dingtalk': return !!from.corpId && from.corpId===to.corpId;
    case 'feishu': return !!from.appId && from.appId===to.appId;
    case 'telegram':
    case 'discord': return true;
    // 仅凭两个不同 Slack 应用上同名的成员和频道无法确认工作区。
    case 'slack': return !!from.botToken && from.botToken===to.botToken;
  }
}

export function routesOf(input:unknown):Map<string,ReceiverRoute> {
  const bad=()=>{throw new Error('请核对收件机的绑定编号、独立令牌、平台配置与备选环境。');};
  if (!Array.isArray(input) || !input.length || input.length>100) throw new Error('收件机需要 1–100 个机器人绑定。');
  const routes = new Map<string,ReceiverRoute>();
  const tokens = new Set<string>();
  for (const item of input as ReceiverRoute[]) {
    if (!item || !uuid(item.id) || !validToken(item.token) || tokens.has(item.token) ||
      routes.has(item.id) || !item.credentials ||
      validatePlatformConfig(item.credentials).length) bad();
    const fields=platformConfigFields(item.credentials.platform);
    const known=new Set<string>(['platform',...fields.required,...fields.optional]);
    if (Object.keys(item.credentials).some(key=>!known.has(key))) bad();
    routes.set(item.id,item);
    tokens.add(item.token);
  }
  for (const item of routes.values()) {
    if (Object.values(item.credentials).some(value=>tokens.has(value))) bad();
    const other=item.alternatives??[];
    if (!Array.isArray(other) || other.length>5 || other.some(x=>!x || x.id===item.id ||
      !routes.has(x.id) || typeof x.label!=='string' || !/^[\p{L}\p{N} ._()-]{1,48}$/u.test(x.label) || !x.label.trim())) bad();
  }
  return routes;
}

export function matchesToken(route:ReceiverRoute, header:string|undefined) {
  const actual=Buffer.from(header??'');
  const expected=Buffer.from('Bearer '+route.token);
  return actual.length===expected.length && timingSafeEqual(actual,expected);
}
