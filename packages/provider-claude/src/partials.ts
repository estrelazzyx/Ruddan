import { isRecord, type InboundFrame } from './protocol.ts';

/**
 * 只转发顶层、明确标为 text 的内容块。工具参数、思考文本、子智能体片段都留在提供方。
 * 正式的 assistant 帧仍负责模型、工具和补齐尚未到达的文字。
 */
export class PartialText {
  private id: string | null = null;
  private readonly blocks = new Set<number>();
  private pending = '';

  clear(): void {
    this.id = null;
    this.blocks.clear();
    this.pending = '';
  }

  take(frame: InboundFrame): string | null {
    if (frame.parent_tool_use_id || !isRecord(frame.event)) return null;
    const event = frame.event;
    if (event.type === 'message_start') {
      this.clear();
      if (isRecord(event.message) && typeof event.message.id === 'string' && event.message.role === 'assistant') {
        this.id = event.message.id;
      }
      return null;
    }
    const index = event.index;
    if (!this.id || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return null;
    if (event.type === 'content_block_stop') {
      this.blocks.delete(index);
      return null;
    }
    if (event.type === 'content_block_start') {
      const block = event.content_block;
      if (!isRecord(block) || block.type !== 'text') return null;
      this.blocks.add(index);
      return this.append(block.text);
    }
    if (event.type !== 'content_block_delta' || !this.blocks.has(index)) return null;
    const delta = event.delta;
    if (!isRecord(delta) || delta.type !== 'text_delta') return null;
    return this.append(delta.text);
  }

  private append(value: unknown): string | null {
    if (typeof value !== 'string' || !value || this.pending.length + value.length > 512 * 1024) return null;
    this.pending += value;
    return value;
  }

  remaining(frame: InboundFrame, text: string): string {
    if (!this.pending || frame.message?.id !== this.id) return text;
    if (this.pending.startsWith(text)) {
      this.pending = this.pending.slice(text.length);
      return '';
    }
    const result = text.startsWith(this.pending) ? text.slice(this.pending.length) : text;
    this.pending = '';
    return result;
  }
}
