/**
 * FR-USE-09 直接运行基准。纯合成数据，未读取用户历史，也未运行真实 CLI。
 * direct-codex.jsonl 使用 turn_context / event_msg.token_count，
 * direct-claude.jsonl 使用 assistant.message.usage。与 stdio.mjs 的驱动回放分别手写。
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const prompt = '请只回答 2 加 2 等于几。';
export const models = { codex: 'gpt-5.2', claude: 'claude-sonnet-4-5' };
export const turns = 2;
export const directTime = Date.parse('2026-01-01T00:01:00Z');

// 独立算出的两轮合计，用于核对两条路径，避免它们一起算错却通过。
export const directUsage = {
  codex: { inputTokens: 160, outputTokens: 40, cachedTokens: 120, cacheWriteTokens: 20 },
  claude: { inputTokens: 202, outputTokens: 18, cachedTokens: 140, cacheWriteTokens: 24 },
};

export function prepareDirect(home: string, provider: keyof typeof models) {
  const path = new URL('./direct-' + provider + '.jsonl', import.meta.url);
  const text = readFileSync(path, 'utf8');
  const events = text.trim().split('\n').map(line => JSON.parse(line));
  const prompts = provider === 'codex'
    ? events.filter(row => row.payload?.type === 'user_message').map(row => row.payload.message)
    : events.filter(row => row.type === 'user').map(row => row.message.content);
  assert.deepEqual(prompts, Array(turns).fill(prompt));
  const dir = provider === 'codex' ? join(home, '.codex/sessions/2026/01/01') : join(home, '.claude/projects/-test');
  const prefix = provider === 'codex' ? 'rollout-2026-01-01T00-00-00-' : '';
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, prefix + '00000000-0000-4000-8000-000000000001.jsonl'), text, { flag: 'wx' });
}
