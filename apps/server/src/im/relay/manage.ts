import type { ReceiverRoute } from './config.ts';
import type { Prompt } from './wizard.ts';
import { canSuggest, safeLabel, type Change, type Suggestions } from './suggestions.ts';

function list(io:Prompt,items:ReceiverRoute[],source?:ReceiverRoute) {
  for (const [i,b] of items.entries()) {
    if (source && !canSuggest(source,b)) continue;
    io.show('  '+(i+1)+'  '+b.credentials.platform+'  '+b.id);
    if (!source) for (const next of b.alternatives??[]) io.show('     离线时提示  '+next.label+'  →  '+next.id);
  }
}

function pick(text:string,items:ReceiverRoute[]) {
  if (!/^[1-9]\d{0,2}$/.test(text)) return;
  return items[Number(text)-1];
}

/** 只有操作人员主动选择、取名、复核后才建立单向提示关系。不会读取任务或通过机器人发消息。 */
export async function manage(io:Prompt,items:ReceiverRoute[]):Promise<'add'|'quit'|Change> {
  io.show('已接入 '+items.length+' 个机器人，按平台和绑定编号列出。仅核对本机配置，不代表在线。');
  list(io,items);
  io.show('1  添加机器人    2  设置离线备选    0  退出');
  io.show('输入不回显，请输入编号后回车，Ctrl+C 可随时取消。');
  const action=(await io.ask('选择操作')).trim();
  if (action==='1') return 'add';
  if (action!=='2') return 'quit';
  if (!items.length) { io.show('请先添加机器人。');return 'quit'; }
  io.show('从上表选择离线时需要提示其他环境的机器人，输入行首编号。');
  const from=pick((await io.ask('来源编号')).trim(),items);
  if (!from) { io.show('未选择来源，已退出。'); return 'quit'; }
  const possible=items.filter(target=>canSuggest(from,target));
  if (!possible.length && !from.alternatives?.length) {
    io.show('没有可核对同一成员身份的备选。请先在同一收件机接入同平台、同身份范围的另一台主机。');
    return 'quit';
  }
  io.show('可选机器人如下。仅当双方都允许同一成员和会话、均未开启隐私且备选在线时才提示。');
  list(io,items,from);
  io.show('按希望显示的顺序输入上面的编号，多个用逗号分开，最多 5 项。输入 0 清空。');
  let selected:ReceiverRoute[]=[];
  for (;;) {
    const value=(await io.ask('备选编号')).trim();
    if (value==='0') break;
    const numbers=value.split(/[,，]/).map(n=>n.trim());
    const found=numbers.map(n=>pick(n,items));
    if (found.length<=5 && new Set(found).size===found.length &&
        found.every((r):r is ReceiverRoute=>!!r && possible.includes(r))) {selected=found;break;}
    io.show('请输入不重复的有效编号，最多 5 项。');
  }
  const choices:Suggestions=[];
  for (const [i,to] of selected.entries()) {
    io.show('给 '+to.id+' 取一个可在会话中公开的名称，例如「构建机」。请勿输入密钥、路径或私人信息。');
    for (;;) {
      const label=(await io.ask('名称 '+(i+1)+'/'+selected.length)).trim();
      if (safeLabel(label,items) && !choices.some(item=>item.label===label)) {
        choices.push({id:to.id,label});
        break;
      }
      io.show('名称不可重复。请使用 1–48 个文字、数字、空格或 ._()-。');
    }
  }
  io.show('来源  '+from.credentials.platform+'  '+from.id);
  if (!choices.length) io.show('将清空这个机器人的备选。');
  for (const item of choices) io.show('  '+item.label+'  →  '+item.id);
  io.show('将替换该来源原有的提示。不会自动转派或共享任务内容。输入 1 确认，其他输入取消。');
  return (await io.ask('确认保存')).trim()==='1' ? {id:from.id,choices} : 'quit';
}
