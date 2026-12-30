import type { ImPlatform } from '@marina/contracts';

interface Channel { platform:ImPlatform; locale:'zh'|'en' }
interface Place { chatId:string; topicId?:string }

/** 只看投递位置，不显示操作人的身份、会话编号或机器人凭据。 */
function syntax({platform,locale}:Channel,place?:Place) {
  const en=locale==='en';
  const thread=platform==='slack' && !!place?.topicId;
  const prefix=platform==='telegram' || platform==='discord' || (platform==='slack' && !thread) ? '/ruddan' : 'ruddan';
  let hint='';
  if (thread) {
    hint=en?'Mention the bot first in this thread. ':'请在原讨论串先提及机器人。';
  } else if (platform==='slack') {
    hint=en?'If slash commands are unavailable, omit the slash and mention the bot in channels. ':
      '未注册斜杠命令时，去掉开头的 /，在频道中先提及机器人。';
  } else if (platform==='telegram') {
    if (place?.topicId) hint=en?'Stay in this topic. ':'请在原话题操作。';
    if (place?.chatId.startsWith('-')) hint+=en?'To address this bot in a group, append @username to /ruddan using its configured username. ':
      '群内点名时，在 /ruddan 后紧跟 @ 和已配置的机器人用户名。';
  } else if (platform==='feishu' || (platform==='dingtalk' && !place?.chatId.startsWith('user:'))) {
    hint=en?'In a group, mention the bot first. ':'群聊中请先提及机器人。';
  }
  return {en,prefix,hint};
}

export function commandHelp(channel:Channel,place?:Place,offline=false) {
  const {en,prefix,hint}=syntax(channel,place);
  const start=offline ? (en?'Host offline. ':'该环境离线。') : '';
  const select=channel.platform==='discord';
  const run=prefix+' run';
  const status=prefix+' status';
  const usage=en
    ? (select?'Choose ':'Send ')+run+' with a task description. Use '+status+(offline?' to check the queue.':' to check progress.')
    : (select?'选择':'发送')+' '+run+' 并填写任务说明，用 '+status+(offline?' 查询排队情况。':' 查询进度。');
  if (offline) return start+hint+usage;
  return hint+usage+(en?' Review requests in Ruddan or use the original approval buttons.':'如需审批，请使用原消息的按钮或在 Ruddan 处理。');
}

export function withdrawHint(channel:Channel,key:string,place?:Place) {
  const {en,prefix,hint}=syntax(channel,place);
  if (channel.platform==='discord') return en ?
    'To withdraw before sync, choose /ruddan cancel and enter '+key+' in ref.':
    '同步前可撤回。选择 /ruddan cancel，在 ref 中填写 '+key+'。';
  return hint+(en?'To withdraw before sync, send ':'同步前可撤回，发送 ')+prefix+' cancel '+key;
}
