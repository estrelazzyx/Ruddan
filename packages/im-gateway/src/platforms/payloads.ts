import type { PlatformDelivery } from './types.ts';
import type { Platform } from '../verify.ts';

type Content = Pick<PlatformDelivery, 'text' | 'approvalId' | 'approvalCards' | 'locale'>;

export function approvalValue(inboxItemId: string, decision: 'approve' | 'reject'): string {
  return `approval:${inboxItemId}:${decision}`;
}

/** 仅刷新进度正文。审批和隐私消息不接受替换，返回值不影响收件人。 */
export function latestStatus(message: PlatformDelivery): PlatformDelivery {
  if (!message.readStatus || message.privacy || message.approvalId || message.kind) return message;
  const text = message.readStatus();
  if (typeof text !== 'string' || !text.trim() || text.length > 64 * 1024) throw new Error('Task status unavailable');
  return { ...message, text };
}

function approvalText(message: Content): string {
  const id = message.approvalId;
  if (!id) return message.text;
  const commands = message.locale === 'en'
    ? `Reply “ruddan approve ${id}” or “ruddan reject ${id}”.`
    : `回复「ruddan approve ${id}」或「ruddan reject ${id}」`;
  return `${message.text}\n${commands}`;
}

const labels = (locale: PlatformDelivery['locale']): [string, string] =>
  locale === 'en' ? ['Approve', 'Reject'] : ['批准', '拒绝'];

/** Cut UTF-16 text without emitting a broken surrogate or discarding the controls that follow it. */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function card(message: Content, id: string, text: string): string {
  const [yes, no] = labels(message.locale);
  const button = (label: string, choice: 'approve' | 'reject') => ({
    tag: 'button', text: { tag: 'plain_text', content: label }, type: choice === 'approve' ? 'primary' : 'danger',
    value: { ruddan: approvalValue(id, choice) },
  });
  return JSON.stringify({ elements: [
    { tag: 'div', text: { tag: 'plain_text', content: text } },
    { tag: 'action', actions: [button(yes, 'approve'), button(no, 'reject')] },
  ] });
}

const slackText = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// An approval must not invite a decision on a truncated command, path or argument.
function fits(platform: Platform, message: Content): boolean {
  switch (platform) {
    case 'wecom': return Buffer.byteLength(approvalText(message)) <= 2048;
    case 'dingtalk': return Buffer.byteLength(JSON.stringify({ content: approvalText(message) })) <= 15_000;
    case 'telegram': return message.text.length <= 4096;
    case 'discord': return message.text.length <= 2000;
    case 'slack': return slackText(message.text).length <= 3000;
    case 'feishu': return message.text.length <= 3500;
  }
}

export function safeContent(platform: Platform, message: Content): Content {
  if (!message.approvalId || (fits(platform, message) && !/[\u202a-\u202e\u2066-\u2069]/u.test(message.text))) return message;
  return { text: message.locale === 'en'
    ? 'Open Ruddan to review the complete request before approving or rejecting it.'
    : '请在 Ruddan 中查看完整请求并处理审批。' };
}

/** 普通通知可以按 UTF-8 字节上限缩短，审批先由 safeContent 检查。 */
function wecomContent(message: Content): string {
  const rendered = approvalText(message);
  if (Buffer.byteLength(rendered) <= 2048) return rendered;
  let remaining = 2048 - Buffer.byteLength('…');
  let end = 0;
  for (const point of message.text) {
    remaining -= Buffer.byteLength(point);
    if (remaining < 0) break;
    end += point.length;
  }
  return message.text.slice(0, end) + '…';
}

/** Generate only the vendor-specific message fields. Routing and identity are supplied separately. */
export function messagePayload(platform: Platform, input: Content) {
  const message = safeContent(platform, input);
  const id = message.approvalId;
  const [yes, no] = labels(message.locale);
  switch (platform) {
    case 'feishu': {
      const text = clip(message.text.replace(/<at\b/gi, '＜at'), 3500);
      return { msg_type: id ? 'interactive' : 'text', content: id ? card(message, id, text) : JSON.stringify({ text }) };
    }
    case 'dingtalk':
      return { msgKey: 'sampleText', msgParam: JSON.stringify({ content: approvalText(message) }) };
    case 'wecom': {
      // 企业微信建议二级文本不超过 160 字。放不下时用完整文字和命令，不在节选旁给出按钮。
      if (!id || message.approvalCards === false || Array.from(message.text).length > 160) {
        return { msgtype: 'text', text: { content: wecomContent(message) } };
      }
      const en = message.locale === 'en';
      return {
        msgtype: 'template_card', template_card: {
          card_type: 'button_interaction',
          main_title: { title: en ? 'Ruddan approval' : 'Ruddan 审批' },
          sub_title_text: message.text,
          // 纯预览不含成员或投递信息。适配器在发给指定成员时分配唯一 task_id。
          task_id: 'rd_preview',
          button_list: [
            { type: 0, text: en ? 'Allow once' : '仅允许本次', style: 1, key: approvalValue(id, 'approve') },
            { type: 0, text: no, style: 2, key: approvalValue(id, 'reject') },
          ],
        },
      };
    }
    case 'telegram':
      return {
        text: clip(message.text, 4096), link_preview_options: { is_disabled: true },
        ...(id ? {
          reply_markup: { inline_keyboard: [[
            { text: yes, callback_data: approvalValue(id, 'approve') },
            { text: no, callback_data: approvalValue(id, 'reject') },
          ]] },
        } : {}),
      };
    case 'discord':
      return {
        content: clip(message.text, 2000), allowed_mentions: { parse: [] }, flags: 4,
        ...(id ? { components: [{ type: 1, components: [
          { type: 2, style: 3, label: yes, custom_id: approvalValue(id, 'approve') },
          { type: 2, style: 4, label: no, custom_id: approvalValue(id, 'reject') },
        ] }] } : {}),
      };
    case 'slack': {
      const text = clip(slackText(message.text), 3000);
      const plain = (label: string) => ({ type: 'plain_text', text: label, emoji: false });
      return {
        text, mrkdwn: false, unfurl_links: false, unfurl_media: false,
        blocks: [
          { type: 'section', text: plain(text) },
          ...(id ? [{ type: 'actions', elements: [
            { type: 'button', action_id: 'ruddan_approve', text: plain(yes), value: approvalValue(id, 'approve') },
            { type: 'button', action_id: 'ruddan_reject', text: plain(no), value: approvalValue(id, 'reject') },
          ] }] : []),
        ],
      };
    }
  }
}
