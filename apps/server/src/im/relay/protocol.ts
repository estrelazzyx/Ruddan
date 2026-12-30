import { createHash, createHmac } from 'node:crypto';
import type { ImPlatform, ImSignalCode } from '@marina/contracts';
import type { CallbackRequest, Command, PlatformConfig, PlatformEvent } from '@marina/im-gateway';
import { platformConfigFields } from '@marina/im-gateway/config';

export const DAY = 86_400_000;
export const LIVE_TTL = 15_000;
export const BATCH_BYTES = 1_600_000;
export const MAX_WAITING = 100;
export interface RelayLink { url:string; token:string }
export interface Policy {
  platform:ImPlatform;
  revision:string;
  chatIds:string[];
  senderIds:string[];
  approverIds:string[];
  locale:'zh'|'en';
  private:boolean;
  cards:boolean;
}
export type RequestCopy = { headers:Record<string,string>; query?:Record<string,string>; body:string };
export interface Delivery {
  key:string;
  at:number;
  raw:RequestCopy;
  held:boolean;
  recheck?:boolean;
  private:boolean;
}
export interface Pull {
  nonce:string;
  installation:string;
  policy:Policy;
  ack?:string;
  /** 新进程先核对绑定，然后才进入长轮询。 */
  hello?:boolean;
  /** Optional, only on hosts that can display the latest receipt classification. */
  diagnostics?:boolean;
}
/** 两端以各自配置核对绑定，平台凭据不会随轮询传输。 */
export function installation(token:string,config:PlatformConfig,nonce:string) {
  const {required,optional}=platformConfigFields(config.platform);
  const values=[config.platform,...[...required,...optional].map(key=>config[key]||null)];
  return createHmac('sha256',token).update(JSON.stringify(['receiver-v1',nonce,...values])).digest('hex');
}
export function uuid(v:unknown): v is string {
  return typeof v==='string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
}
export function validToken(v:unknown):v is string {
  return typeof v==='string' && /^[A-Za-z0-9_-]{32,128}$/.test(v);
}
export function linkOf(value:unknown):RelayLink {
  const link=value as Partial<RelayLink>|null;
  if (!link || typeof link.url!=='string' || link.url.length>1024 || !validToken(link.token) ||
    !/^https?:\/\/[^/?#@\s\\]+\/?$/.test(link.url)) throw new Error('Expected a relay origin and independent binding token.');
  const url=new URL(link.url);
  if (url.protocol!=='https:' && !(url.protocol==='http:' && url.hostname==='127.0.0.1')) throw new Error('HTTPS is required.');
  return {url:url.origin,token:link.token};
}

function ids(value:unknown,empty=false):boolean {
  return Array.isArray(value) && (empty || value.length>0) && value.length<=100 &&
    value.every(v=>typeof v==='string' && v.length<=256 && /^[^\s\p{Cc}*,，]+$/u.test(v));
}
export function validPolicy(p:Policy,platform:ImPlatform):boolean {
  return !!p && p.platform===platform && uuid(p.revision) && ids(p.chatIds) && ids(p.senderIds) && ids(p.approverIds,true)
    && ['zh','en'].includes(p.locale) && typeof p.private==='boolean' && typeof p.cards==='boolean';
}

const neededHeaders=new Set([
  'content-type','x-slack-signature','x-slack-request-timestamp','x-telegram-bot-api-secret-token',
  'x-signature-timestamp','x-signature-ed25519','x-lark-signature','x-lark-request-timestamp',
  'x-lark-request-nonce','timestamp','sign','x-ddpaas-signature','x-ddpaas-signature-timestamp',
]);
const queryKeys=new Set(['msg_signature','timestamp','nonce']);
export function copyRequest(request:CallbackRequest):RequestCopy {
  const pairs=Object.entries(request.headers).filter(([k])=>neededHeaders.has(k.toLowerCase()));
  const query=Object.entries(request.query??{}).filter(([k])=>queryKeys.has(k));
  return {headers:Object.fromEntries(pairs),query:Object.fromEntries(query),body:Buffer.from(request.body).toString('base64')};
}
export function original(copy:RequestCopy):CallbackRequest {
  if (!copy || typeof copy.body!=='string' || copy.body.length>1_398_104 || !copy.headers || Array.isArray(copy.headers)) {
    throw new Error('Invalid relay packet');
  }
  return {method:'POST',headers:copy.headers,query:copy.query,body:Buffer.from(copy.body,'base64')};
}

type Parsers=Pick<typeof import('@marina/im-gateway'),'parseApprovalValue'|'parseCommand'>;
export function commandOf(rule:Pick<Policy,'platform'|'chatIds'|'approverIds'|'senderIds'>, event:PlatformEvent,
  parsers:Parsers, observe?:(code:ImSignalCode)=>void):Command|null {
  const reject=(reason:ImSignalCode)=>{ observe?.(reason); return null; };
  if (event.kind==='challenge' || event.kind==='ignored') return reject(event.kind);
  if (!event.userId || !event.eventId || event.platform!==rule.platform) return reject('noActor');
  if (!rule.chatIds.includes(event.chatId)) return reject('chat');
  const {parseCommand,parseApprovalValue}=parsers;
  const cmd=event.kind==='callback'?parseApprovalValue(event.text):event.kind==='message'?parseCommand(event.text):null;
  if (!cmd) return reject('command');
  if (cmd.type==='approval') {
    if (!rule.approverIds.includes(event.userId)) return reject('approver');
  } else if (!rule.senderIds.includes(event.userId)) return reject('sender');
  return cmd;
}
export function validRun(prompt:string):boolean {
  return !!prompt.trim() && prompt.length<=16_000 && !prompt.includes('\0');
}
export function eventKeys(event:PlatformEvent) {
  // Slack 的同一条消息可能同时送达 message 与 app_mention。绝不按正文去重。
  const digest=(parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return {eventId:digest([event.platform,event.eventId]),source:event.kind==='message' && event.messageId ?
    digest([event.platform,event.chatId,event.messageId]) : null};
}
