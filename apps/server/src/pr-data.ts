import { RpcError, type PrCheck, type PullRequest } from '@marina/contracts';
import { redact } from '@marina/git-core';

export type Row = Record<string, unknown>;
export const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
export const clean = (value: unknown, max = 200) => {
  if (typeof value !== 'string') return '';
  const text = redact(value.replace(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/g, '')).trim();
  return text.length > max ? text.slice(0, max) + '…' : text;
};

export function aggregate(checks: PrCheck[], incomplete: boolean): PullRequest['checks'] {
  if (checks.some(c => c.status === 'failed')) return 'failed';
  if (incomplete || checks.some(c => c.status === 'unknown')) return 'unknown';
  if (checks.some(c => c.status === 'pending')) return 'pending';
  return checks.some(c => c.status === 'passed') ? 'passed' : 'none';
}

export async function readJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new RpcError('unavailable', '读取 PR 失败，平台返回 HTTP ' + response.status);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 4 * 1024 * 1024) {
      await reader.cancel();
      throw new RpcError('unavailable', '平台响应过大');
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
