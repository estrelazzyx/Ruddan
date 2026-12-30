import type { ImPlatformCheck, ImProbeFailure } from '@marina/contracts';
import { validatePlatformConfig } from './config.ts';
import { obj, postJson, requestJson, str } from './shared.ts';
import type { PlatformConfig, SendOptions } from './types.ts';

type Target = {path:string;origin?:string};
type Status = ImPlatformCheck['registration'];
type Result = Record<string,unknown>;

function registration(value:unknown,target:Target):Status {
  if (value===null || value==='') return 'missing';
  if (typeof value!=='string') return 'unknown';
  // Never visit a URL supplied by a user or returned by a platform. Include scheme, port and exact route.
  try {
    const url=new URL(value);
    if (url.protocol!=='https:' || url.username || url.password || value!==url.origin+target.path ||
      (target.origin && url.origin!==target.origin)) return 'different';
    return target.origin?'match':'path';
  } catch { return 'different'; }
}

function failure(status:number,aborted:boolean):ImProbeFailure {
  if (aborted || status===408 || status===504) return 'timeout';
  if (status===429) return 'throttled';
  if (status===401 || status===404) return 'rejected';
  if (status===403) return 'forbidden';
  if (status>=500) return 'unavailable';
  return status?'invalid':'network';
}
function refusal(body:Result):ImProbeFailure {
  if (body.errcode===60020) return 'ip';
  if (body.errcode===45009 || body.error==='ratelimited') return 'throttled';
  if (body.error==='missing_scope' || body.error==='restricted_action' || body.error==='access_denied') return 'forbidden';
  if (typeof body.error_code==='number') return failure(body.error_code,false);
  if (body.errcode===-1 || body.error==='internal_error' || body.error==='service_unavailable') return 'unavailable';
  if ((typeof body.code==='number' && body.code!==0) || (typeof body.errcode==='number' && body.errcode!==0)
    || body.ok===false || typeof body.code==='string') return 'rejected';
  return 'invalid';
}
function usable(token:unknown,ttl:unknown) {
  return typeof token==='string' && token.length>0 && !/[\s\p{Cc}]/u.test(token)
    && typeof ttl==='number' && Number.isFinite(ttl) && ttl>0;
}

function telegramRegistration(result:ImPlatformCheck,body:Result,target:Target) {
  const data=obj(body.result);
  if (body.ok!==true || typeof data.url!=='string') {
    result.registrationError=refusal(body);
    return;
  }
  result.registration=registration(data.url,target);
  const updates=data.allowed_updates;
  if (Array.isArray(updates) && updates.length) {
    if (!updates.includes('message')) result.warnings.push('messages');
    if (!updates.includes('callback_query')) result.warnings.push('buttons');
  }
  if (typeof data.pending_update_count==='number' && data.pending_update_count>0) result.warnings.push('pending');
  if (typeof data.last_error_date==='number' && Number.isSafeInteger(data.last_error_date)
    && data.last_error_date>0 && data.last_error_date<=8_640_000_000_000) result.lastErrorAt=data.last_error_date*1000;
}

/**
 * Explicit host-only diagnostic. Uses a fresh authentication response, never a cached grant.
 * Only allowlisted enums and times cross the boundary, including on network and JSON errors.
 */
export async function checkPlatform(config:PlatformConfig,target:Target,transport:SendOptions):Promise<ImPlatformCheck> {
  const result:ImPlatformCheck={auth:'invalid',registration:'unknown',warnings:[]};
  if (validatePlatformConfig(config).length) return result;
  let status=0;
  const deadline=AbortSignal.timeout(6500);
  const signal=transport.signal?AbortSignal.any([transport.signal,deadline]):deadline;
  const read=(url:string,init:RequestInit)=>{
    status=0;
    return requestJson({signal,fetch:async (u,opts)=>{
      const response=await transport.fetch(u,opts);
      status=response.status;
      return response;
    }},url,{...init,cache:'no-store'});
  };
  try {
    switch (config.platform) {
      case 'telegram': {
        const api='https://api.telegram.org/bot'+config.botToken;
        const info=await read(api+'/getMe',{method:'GET'});
        const bot=obj(info.result);
        if (info.ok!==true || bot.is_bot!==true || !Number.isSafeInteger(bot.id)) {
          result.auth=refusal(info);
          return result;
        }
        result.auth='ok';
        if (String(bot.id)!==config.botToken!.split(':')[0]) result.warnings.push('identity');
        const expected=config.botUsername?.replace(/^@/,'').toLowerCase();
        const aliases=Array.isArray(bot.active_usernames)?bot.active_usernames:[];
        if (expected && ![bot.username,...aliases].some(v=>str(v).toLowerCase()===expected)) result.warnings.push('username');
        telegramRegistration(result,await read(api+'/getWebhookInfo',{method:'GET'}),target);
        return result;
      }
      case 'discord': {
        const data=await read('https://discord.com/api/v10/applications/@me',{
          method:'GET',headers:{Authorization:'Bot '+config.botToken},
        });
        if (!/^[1-9]\d{0,19}$/.test(str(data.id))) { result.auth=refusal(data); return result; }
        result.auth='ok';
        if (data.id!==config.appId) result.warnings.push('identity');
        if (str(data.verify_key).toLowerCase()!==config.publicKey!.toLowerCase()) result.warnings.push('publicKey');
        result.registration=registration(data.interactions_endpoint_url,target);
        return result;
      }
      case 'slack': {
        const info=await read('https://slack.com/api/auth.test',{method:'POST',headers:{Authorization:'Bearer '+config.botToken}});
        if (info.ok!==true || !str(info.user_id)) { result.auth=refusal(info); return result; }
        if (!str(info.bot_id)) result.warnings.push('notBot');
        break;
      }
      case 'feishu': {
        const info=await read('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
          postJson({app_id:config.appId,app_secret:config.appSecret}));
        if (info.code!==0 || !usable(info.tenant_access_token,info.expire)) { result.auth=refusal(info); return result; }
        break;
      }
      case 'dingtalk': {
        const info=await read('https://api.dingtalk.com/v1.0/oauth2/accessToken',
          postJson({appKey:config.appKey,appSecret:config.appSecret}));
        if (!usable(info.accessToken,info.expireIn)) { result.auth=refusal(info); return result; }
        break;
      }
      case 'wecom': {
        const query=new URLSearchParams({corpid:config.corpId!,corpsecret:config.corpSecret!});
        const info=await read('https://qyapi.weixin.qq.com/cgi-bin/gettoken?'+query,{method:'GET'});
        if (info.errcode!==0 || !usable(info.access_token,info.expires_in)) { result.auth=refusal(info); return result; }
        break;
      }
    }
    result.auth='ok';
    result.registration='manual';
  } catch {
    const reason=failure(status,signal.aborted);
    if (result.auth==='ok') result.registrationError=reason;
    else result.auth=reason;
  }
  return result;
}
