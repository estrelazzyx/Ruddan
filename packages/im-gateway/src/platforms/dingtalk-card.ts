/** 企业内部应用卡片 HTTP 回传，与普通机器人 timestamp/sign 协议分开。 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { DEFAULT_TOLERANCE_MS, type VerifyOptions } from '../verify.ts';
import { approvalValue, safeContent } from './payloads.ts';
import { ignored, jsonReply, obj, parseObject, reject, requestJson } from './shared.ts';
import { PlatformDeliveryError } from './http.ts';
import type { CallbackRequest, PlatformConfig, PlatformDelivery, PlatformReceipt, SendOptions } from './types.ts';

const createCard = 'https://api.dingtalk.com/v1.0/card/instances/createAndDeliver';
const field = (v: unknown): v is string => typeof v==='string' && /^[^\s\p{Cc}]{1,256}$/u.test(v);

// 回传协议没有会话地址。每张卡片只对应一个白名单会话，不信任按钮中可变的会话、待办或项目参数。
// code 来自 128 位随机的单次审批标识，同一通知的人工重试复用同一卡片实例。
function track(config: PlatformConfig, chat: string, code: string) {
  const tag = createHmac('sha256', config.cardSecret!).update(JSON.stringify([
    'ruddan-ding-card-v1', config.corpId, config.appKey, config.robotCode, config.cardTemplateId, chat, code,
  ])).digest('base64url').slice(0,16);
  return 'rd1_' + code + '_' + tag;
}

export function dingCard(config: PlatformConfig, message: PlatformDelivery, group: boolean, target: string) {
  if (!config.cardTemplateId || !config.cardRouteKey || !config.cardSecret || !config.corpId ||
      message.approvalCards === false || message.privacy || !message.approvalId) return null;
  const content = safeContent('dingtalk', message);
  if (!content.approvalId) return null;
  // openSpaceId 用分号分隔多个投放目标。这里只允许一个目标。
  if (!field(target) || /[;#?%\\]/.test(target)) throw new Error('钉钉卡片会话格式错误');
  const en = message.locale === 'en';
  const model = { supportForward:false };
  return {
    cardTemplateId:config.cardTemplateId, callbackType:'HTTP', callbackRouteKey:config.cardRouteKey,
    outTrackId:track(config,message.chatId,content.approvalId), userIdType:1,
    openSpaceId:'dtv1.card//' + (group ? 'IM_GROUP.' : 'IM_ROBOT.') + target,
    cardData:{cardParamMap:{
      title: en ? 'Ruddan · Approval needed' : 'Ruddan · 等待审批',
      detail:content.text, approveLabel: en ? 'Allow once' : '仅允许本次', rejectLabel: en ? 'Reject' : '拒绝',
    }},
    ...(group ? {imGroupOpenSpaceModel:model, imGroupOpenDeliverModel:{robotCode:config.robotCode}} :
      {imRobotOpenSpaceModel:model, imRobotOpenDeliverModel:{spaceType:'IM_ROBOT',robotCode:config.robotCode}}),
  };
}

type Card = NonNullable<ReturnType<typeof dingCard>>;

export async function postCard(card: Card, token: string, options: SendOptions) {
  const reply = await requestJson(options, createCard, {
    method:'POST', headers:{'content-type':'application/json','x-acs-dingtalk-access-token':token},
    body:JSON.stringify(card),
  });
  const result = obj(reply.result);
  const deliveries = result.deliverResults;
  if (reply.code || reply.errcode || reply.success === false ||
      (Array.isArray(deliveries) && deliveries.some(p=>obj(p).success===false))) {
    throw new PlatformDeliveryError('failed');
  }
  // 仅创建成功不表示投放成功。对未知结果不再补发一次文字审批。
  if (reply.success!==true || result.outTrackId!==card.outTrackId || !Array.isArray(deliveries) ||
      deliveries.length!==1 || obj(deliveries[0]).success!==true) throw new PlatformDeliveryError('uncertain');
}

function actionId(content: unknown) {
  if (typeof content !== 'string') return null;
  const data = obj(parseObject(content).cardPrivateData);
  const ids = data.actionIds;
  if (!Array.isArray(ids) || ids.length!==1 || !field(ids[0])) return null;
  const param = obj(data.params).action;
  const decision = (value:unknown) => value==='ruddan_approve' ? 'approve' : value==='ruddan_reject' ? 'reject' : null;
  const byId = decision(ids[0]);
  if (param === undefined) return byId;
  const byParam = decision(param);
  return byId && byId!==byParam ? null : byParam;
}

export function receiveCard(config: PlatformConfig, request: CallbackRequest, options: VerifyOptions): PlatformReceipt {
  if (!config.cardSecret || !config.cardTemplateId || !config.corpId || !config.cardRouteKey) return reject('unconfigured');
  const headers = new Map(Object.entries(request.headers).map(([name,v])=>[name.toLowerCase(),v]));
  const stamp = headers.get('x-ddpaas-signature-timestamp') ?? '';
  const signature = headers.get('x-ddpaas-signature') ?? '';
  if (headers.has('sign') || headers.has('timestamp') || !/^\d{10,13}$/.test(stamp) || !signature) return reject('malformed');
  const time = Number(stamp) * (stamp.length===10 ? 1000 : 1);
  if (Math.abs((options.now ?? Date.now()) - time) > (options.toleranceMs ?? DEFAULT_TOLERANCE_MS)) return reject('stale-timestamp');
  const expected = Buffer.from(createHmac('sha256',config.cardSecret).update(stamp).digest('base64'));
  const got = Buffer.from(signature);
  if (expected.length!==got.length || !timingSafeEqual(expected,got)) return reject('bad-signature');
  try {
    const input = parseObject(new TextDecoder('utf-8',{fatal:true}).decode(request.body));
    if (input.corpId!==config.corpId) return reject('bad-signature');
    const reply = jsonReply({});
    if (input.type!=='actionCallback') return ignored('dingtalk',reply);
    const userId = input.userId;
    const code = typeof input.outTrackId === 'string' && /^rd1_([\w-]{1,40})_[\w-]{16}$/.exec(input.outTrackId)?.[1];
    const choice = actionId(input.content);
    if (!field(userId) || !code || !choice) return reject('malformed');
    const matches = options.chatIds?.filter(chat=>track(config,chat,code)===input.outTrackId);
    const chatId = matches?.length===1 ? matches[0] : undefined;
    if (!chatId || (chatId.startsWith('user:') && chatId!=='user:'+userId)) return reject('bad-signature');
    const eventId = 'ding-card:' + createHash('sha256').update(JSON.stringify([input.outTrackId,userId,choice])).digest('hex');
    return {ok:true,reply,event:{platform:'dingtalk',kind:'callback',chatId,userId,eventId,challenge:null,
      text:approvalValue(code,choice)}};
  } catch { return reject('malformed'); }
}
