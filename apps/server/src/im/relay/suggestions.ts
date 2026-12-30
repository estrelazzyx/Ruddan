import { closeSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { routesOf, sharesMemberScope, type ReceiverRoute } from './config.ts';
import { installation } from './protocol.ts';

export type Suggestions = NonNullable<ReceiverRoute['alternatives']>;
export type Change = { id:string; choices:Suggestions };

// 只指定可公开的提示名称。实际发送前还须由收件机核对双方的在线、权限和隐私状态。
export function canSuggest(from:ReceiverRoute,target:ReceiverRoute) {
  return from.id!==target.id && sharesMemberScope(from.credentials,target.credentials);
}

export function safeLabel(input:string,bindings:ReceiverRoute[]) {
  return /^[\p{L}\p{N} ._()-]{1,48}$/u.test(input) && input.trim()===input && !input.startsWith('rd1.') &&
    !bindings.some(b=>input.includes(b.token) || Object.entries(b.credentials).some(([k,v])=>
      k!=='platform' && !!v && (v===input || (v.length>=6 && input.includes(v)))));
}

const stamp=(binding:ReceiverRoute,source:string)=>
  installation(binding.token,binding.credentials,'suggestions:'+source+':'+binding.id);
const filename=(base:string,id:string)=>join(base,id+'.suggestions');

/** 每份备选单独保存，不改动任何机器人的凭据文件。删除或换绑后旧名称不再出现。 */
export function loadSuggestions(folder:string,bindings:ReceiverRoute[],read:(file:string)=>unknown) {
  for (const from of bindings) {
    const path=filename(folder,from.id);
    const file=lstatSync(path,{throwIfNoEntry:false});
    if (!file) continue;
    if (!file.isFile()) throw new Error('请检查备选文件。');
    const data=read(path) as {source:string;choices:(Suggestions[number]&{target:string})[]};
    if (data.source!==stamp(from,from.id)) continue;
    if (!Array.isArray(data.choices) || data.choices.length>5) throw new Error('请检查备选列表。');
    const active:Suggestions=[];
    for (const item of data.choices) {
      const peer=bindings.find(b=>b.id===item.id);
      if (!peer || !canSuggest(from,peer) || item.target!==stamp(peer,from.id)) continue;
      if (typeof item.label!=='string' || !safeLabel(item.label,bindings) || active.some(a=>a.id===peer.id || a.label===item.label)) {
        throw new Error('请检查备选名称。');
      }
      active.push({id:peer.id,label:item.label});
    }
    if (active.length) from.alternatives=active;
  }
}

/** 先写私有临时文件，再以实际读到的名单复核。确认后只替换本来源的备选。 */
export function writeSuggestions(folder:string,snapshot:ReceiverRoute[],change:Change,readBack:()=>ReceiverRoute[]) {
  const from=snapshot.find(b=>b.id===change.id);
  if (!from || change.choices.length>5) throw new Error('请核对来源和备选数量。');
  routesOf(snapshot);
  const choices=change.choices.map(({id,label},i)=>{
    const target=snapshot.find(b=>b.id===id);
    if (!target || !canSuggest(from,target) || !safeLabel(label,snapshot) ||
        change.choices.slice(0,i).some(c=>c.id===id || c.label===label)) throw new Error('请重新选择备选和名称。');
    return {id,label,target:stamp(target,from.id)};
  });
  const path=filename(folder,from.id);
  const temp=join(folder,'.'+randomUUID()+'.tmp');
  const fd=openSync(temp,'wx',0o600);
  let committed=false;
  try {
    try {
      writeFileSync(fd,JSON.stringify({source:stamp(from,from.id),choices},null,2)+'\n');
      fsyncSync(fd);
    } finally {closeSync(fd);}
    if (JSON.stringify(snapshot)!==JSON.stringify(readBack())) throw new Error('名单已变化，请重新核对。');
    renameSync(temp,path);
    committed=true;
  } finally { if(!committed) unlinkSync(temp); }
}
