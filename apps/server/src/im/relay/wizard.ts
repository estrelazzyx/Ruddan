import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { platformConfigFields, validatePlatformConfig } from '@marina/im-gateway/config';
import type { PlatformConfig } from '@marina/im-gateway';
import { routesOf, type ReceiverRoute } from './config.ts';
import { uuid } from './protocol.ts';

export type Prompt = {ask:(label:string)=>Promise<string>;show:(line:string)=>void};
const labels:Record<string,string>={
  appId:'应用 ID',appKey:'应用 Key',appSecret:'应用密钥',botToken:'机器人令牌',botUsername:'机器人用户名',
  corpId:'企业 ID',agentId:'应用 ID',corpSecret:'应用密钥',token:'消息验证 Token',encodingAesKey:'消息加解密密钥',
  cardTemplateId:'互动卡片模板 ID',cardSecret:'卡片回调密钥',cardRouteKey:'卡片回调路由',robotCode:'机器人编码',
  publicKey:'应用公钥',
};

export function readSetupCode(input:string) {
  const [version,name,id,extra,token,...tail]=input.trim().split('.');
  if (version!=='rd1' || !name || !uuid(id) || !/^[01]$/.test(extra??'') ||
      !token || !/^[A-Za-z0-9_-]{43}$/.test(token) || tail.length) return;
  const platform=name as PlatformConfig['platform'];
  try {
    const {required,optional}=platformConfigFields(platform);
    if (extra==='1' && !optional.length) return;
    return {id,platform,token,keys:extra==='1'?[...required,...optional]:required};
  } catch { return; }
}

/** 每次只询问当前绑定实际使用的字段，接入码不含平台凭据。 */
export async function askBinding(io:Prompt,previous:ReceiverRoute[]) {
  io.show('在 Ruddan 本机打开「设置 → 聊天机器人 → 接入与记录 → 接入离线收件机」。');
  io.show('输入均隐藏，粘贴后按回车。按 Ctrl+C 取消。请勿将接入码发到聊天中。');
  for (;;) {
    const code=readSetupCode(await io.ask('接入码'));
    if (!code) {io.show('格式不对，请复制完整接入码。');continue;}
    const {platform,id,token,keys}=code;
    if (previous.some(b=>b.id===id || b.token===token)) {
      io.show('该机器人已经配置。按 Ctrl+C 退出，直接启动即可。添加其他机器人请粘贴新的接入码。');
      continue;
    }
    io.show('已识别 '+platform+'，请输入与主机上相同的 '+keys.length+' 项平台资料。');
    const credentials:PlatformConfig={platform};
    for (const [i,key] of keys.entries()) {
      const title=key==='secret' ? ({telegram:'Webhook secret_token',slack:'Signing Secret',feishu:'Encrypt Key'} as Record<string,string>)[platform] : labels[key];
      for (;;) {
        const value=(await io.ask((i+1)+'/'+keys.length+' '+(title??key)+' ('+key+')')).trim();
        credentials[key]=value;
        if (value && value!==token && !value.startsWith('rd1.') &&
            !previous.some(b=>b.token===value) && !validatePlatformConfig(credentials).includes(key)) break;
        io.show('请核对 '+key+' 的格式后重新输入。');
      }
    }
    const route={id,token,credentials};
    routesOf([...previous,route]);
    return route;
  }
}

export class SetupCancelled extends Error {}

/** 输出写到独立通道。readline 终端编辑、粘贴与退格均不回显，结束时恢复终端。 */
export async function withPrompt<T>(action:(io:Prompt)=>Promise<T>) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new SetupCancelled('需要交互式终端。');
  const mute=new Writable({write(_chunk,_encoding,done){done();}});
  const line=createInterface({input:process.stdin,output:mute,terminal:true,historySize:0});
  const stop=new AbortController();
  line.on('SIGINT',()=>stop.abort());
  line.on('close',()=>stop.abort());
  try {
    return await action({
      show:message=>console.log(message),
      ask:async title=>{
        process.stdout.write(title+'  ');
        try {
          stop.signal.throwIfAborted();
          return await line.question('',{signal:stop.signal});
        } catch { throw new SetupCancelled('已取消填写，当前机器人未保存。'); }
        finally {process.stdout.write('\n');}
      },
    });
  } finally { line.close();mute.end(); }
}

export function promptBinding(existing:ReceiverRoute[]) {
  return withPrompt(io=>askBinding(io,existing));
}
