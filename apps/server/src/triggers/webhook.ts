import type { IncomingMessage, ServerResponse } from 'node:http';
import { evaluateWebhook, type WebhookRejection, type WebhookRequest } from '@marina/trigger-core';
import { digest, type TriggerRepository } from './repository.ts';
import type { TriggerService } from './service.ts';

const limit = 65536;
const reject: Record<WebhookRejection, number> = {
  duplicate: 200, 'rate-limited': 429, 'too-large': 413, 'stale-timestamp': 401, 'bad-signature': 401,
};

/** 事件回执与入队同一事务。签名未覆盖的事件 ID 可用于业务去重，不能代替签名报文去重。 */
export function accept(repo: TriggerRepository, hook: string, revision: string, request: WebhookRequest, now: number) {
  const item = repo.byHook(hook);
  if (!item || item.revision !== revision || item.rule.environmentId !== repo.core.environment.id ||
      item.rule.when.kind !== 'webhook') return 404;
  const { headers, body } = request;
  if (body.byteLength > limit) return 413;
  const { signed, ratePerMinute } = item.rule.when;
  const key = signed ? repo.keys.read(item.keyfile) : null;
  if (signed && !key) return 503;
  const eventId = headers['x-ruddan-event-id'];
  if (eventId !== undefined && !/^[!-~]{1,200}$/.test(eventId)) return 400;
  if (!signed && (!eventId || Object.keys(headers).some(h => /^(forwarded$|x-forwarded-|x-real-ip$|via$)/.test(h)))) return 403;
  const receipt = signed ? digest(item.id + '/' + (headers['x-ruddan-signature'] ?? '').toLowerCase()) : null;
  const { db } = repo;
  return repo.core.store.db.transaction(() => {
    const verdict = evaluateWebhook({
      id: item.id, secret: key, ratePerMinute, maxBodyBytes: limit,
      signatureHeader: 'x-ruddan-signature', eventIdHeader: 'x-ruddan-event-id', timestampHeader: 'x-ruddan-timestamp',
    }, request, {
      now: () => now,
      seen: {
        has(id, at) {
          const key = digest(id);
          return !!db.prepare(`SELECT 1 FROM trigger_seen WHERE ruleId=? AND (event=? OR receipt=?) AND expiry>?`)
            .get(item.id, key, receipt, at) || repo.protectedWebhook(item.id, key);
        },
        remember() { /* 验证通过且队列有容量时才持久化，避免让忙碌时的重试丢失。 */ },
      },
      rate: {
        hit(id, at, max, windowMs) {
          return Number(db.prepare('SELECT COUNT(*) n FROM trigger_seen WHERE ruleId=? AND at>?').get(id, at - windowMs)?.n) < max;
        },
      },
    });
    if (!verdict.ok) return reject[verdict.reason];
    if (repo.full(item.id)) return 503;
    db.prepare('DELETE FROM trigger_seen WHERE expiry<=?').run(now);
    const event = digest(verdict.eventId);
    db.prepare('INSERT INTO trigger_seen VALUES(?,?,?,?,?)').run(item.id, event, receipt, now, now + 600001);
    const runId = repo.enqueue(item, now, 'webhook', verdict.content);
    // 只保留摘要和原运行编号，不延长正文或签名回执的存储周期。
    db.prepare('INSERT INTO trigger_event_runs(event,runId) VALUES(?,?)').run(event, runId);
    return 202;
  });
}

/** 仅挂在本机 HTTP 监听器，既不走管理 RPC，也不允许从浏览器页面直接投递。 */
export async function triggerWebhook(service: TriggerService, req: IncomingMessage, res: ServerResponse) {
  const end = (code: number) => {
    if (res.writableEnded || res.destroyed) return;
    if (!req.complete) {
      const drain = setTimeout(() => req.destroy(), 12000).unref();
      req.once('close', () => clearTimeout(drain));
      req.resume();
    }
    res.writeHead(code, { 'cache-control': 'no-store', 'content-length': 0,
      ...(code === 429 || code === 503 ? { 'retry-after': '60' } : {}),
      ...(!req.complete ? { connection: 'close' } : {}) }).end();
  };
  if (req.method !== 'POST') return end(405);
  const hook = /^\/api\/hooks\/([a-f0-9-]{36})$/.exec(req.url ?? '')?.[1];
  if (!hook) return end(404);
  if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) return end(403);
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') return end(415);
  if (Number(req.headers['content-length'] ?? 0) > limit) return end(413);
  const headers: Record<string, string> = Object.create(null);
  for (let n = 0; n < req.rawHeaders.length; n += 2) {
    const name = req.rawHeaders[n]!.toLowerCase();
    if (Object.hasOwn(headers, name)) return end(400);
    headers[name] = req.rawHeaders[n + 1]!;
  }
  const timer = setTimeout(() => end(408), 12000).unref();
  try {
    // 先锁定提交时的修订。停用又重新启用也不会接收旧连接尚未传完的内容。
    const revision = service.hookRevision(hook);
    if (!revision) return end(404);
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      if (res.writableEnded) return;
      n += part.length;
      if (n > limit) return end(413);
      chunks.push(part);
    }
    if (!req.complete || req.aborted || res.writableEnded) return;
    const body = Buffer.concat(chunks);
    try { new TextDecoder('utf-8', { fatal: true }).decode(body); }
    catch { return end(400); }
    end(service.receive(hook, revision, { headers, body }));
  } catch { end(503); }
  finally { clearTimeout(timer); }
}
