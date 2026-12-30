import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import type { ForkForRollbackInput } from '@marina/provider-core';
import { buildInitialize, buildInitialized, LineSplitter, type ClientInfo, type Policy } from './protocol.ts';

type ObjectValue = Record<string, unknown>;
type Request = (method: string, params: ObjectValue) => Promise<ObjectValue>;
interface NativeTurn { id: string; status: string }

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('无法确认 Codex 已在指定回合建立独立会话');
}

function record(value: unknown): ObjectValue {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as ObjectValue;
}

function idOf(value: unknown): string {
  check(typeof value === 'string' && /^[\w-]{1,256}$/.test(value));
  return value;
}

/** 分页只读回合编号和状态，不加载对话正文。无法证明顺序、存在续页缺口或超出预算均停止。 */
async function turns(request: Request, threadId: string): Promise<NativeTurn[]> {
  const result: NativeTurn[] = [];
  const ids = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await request('thread/turns/list', {
      threadId, itemsView: 'notLoaded', sortDirection: 'asc', limit: 100, ...(cursor ? { cursor } : {}),
    });
    check(Array.isArray(page.data) && page.data.length > 0 && page.data.length <= 100);
    for (const raw of page.data) {
      const item = record(raw);
      const id = idOf(item.id);
      const status = item.status;
      check(status === 'completed' || status === 'failed' || status === 'interrupted');
      check(!ids.has(id) && ids.size < 10000);
      ids.add(id);
      result.push({ id, status });
    }
    if (page.nextCursor === null) return result;
    check(typeof page.nextCursor === 'string' && page.nextCursor.length > 0 && page.nextCursor.length < 4096);
    cursor = page.nextCursor;
    check(!seen.has(cursor) && seen.size < 100);
    seen.add(cursor);
  } while (cursor);
  throw new Error('无法核对回合列表');
}

async function read(request: Request, threadId: string, cwd: string, source?: string) {
  const metadata = await request('thread/read', { threadId, includeTurns: false });
  const thread = record(metadata.thread);
  check(thread.id === threadId && typeof thread.cwd === 'string' && realpathSync(thread.cwd) === realpathSync(cwd));
  if (source) check(thread.forkedFromId === source);
  const status = record(thread.status).type;
  check(status === 'idle' || status === 'notLoaded');
}

/** 旧版可能忽略 lastTurnId。必须独立读回新会话，核对整个前缀，且不得含有目标之后的回合。 */
export async function verifiedFork(input: ForkForRollbackInput, policy: Policy, request: Request) {
  const threadId = idOf(input.resumeSessionId);
  const providerTurnId = idOf(input.providerTurnId);
  await read(request, threadId, input.cwd);
  const original = await turns(request, threadId);
  const boundary = original.findIndex(turn => turn.id === providerTurnId);
  check(boundary >= 0 && !input.signal.aborted);
  const reply = await request('thread/fork', {
    threadId, lastTurnId: providerTurnId, excludeTurns: true, ephemeral: false, cwd: input.cwd,
    ...policy, ...(input.model ? { model: input.model } : {}),
  });
  const fork = record(reply.thread);
  const sessionId = idOf(fork.id);
  check(sessionId !== threadId && fork.forkedFromId === threadId);
  await read(request, sessionId, input.cwd, threadId);
  const cloned = await turns(request, sessionId);
  check(cloned.length === boundary + 1 && cloned.every((turn, index) =>
    original[index]?.id === turn.id && original[index]?.status === turn.status));
  check(!input.signal.aborted);
  return { sessionId, providerTurnId };
}

/** 独立且短命的协议连接。只读会话元数据与分叉，不发 turn/start，不接受服务端的交互请求。 */
export async function forkForRollback(
  input: ForkForRollbackInput, command: string[], env: NodeJS.ProcessEnv, client: ClientInfo, policy: Policy,
) {
  check(!input.signal.aborted);
  const child = spawn(command[0]!, command.slice(1), { cwd: input.cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let pending: { id: number; resolve: (value: ObjectValue) => void; reject: (error: Error) => void } | null = null;
  let stopped = false;
  let serial = 1;
  const stop = () => {
    stopped = true;
    pending?.reject(new Error('无法核对 Codex 的会话与回合，请检查程序版本和会话记录'));
    pending = null;
  };
  const timer = setTimeout(stop, 20000);
  const splitter = new LineSplitter(2 * 1024 * 1024);
  input.signal.addEventListener('abort', stop, { once: true });
  child.on('error', stop);
  child.on('close', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (stopped) return;
    try {
      for (const line of splitter.push(chunk)) {
        if (!line.trim()) continue;
        check(Buffer.byteLength(line) <= 2 * 1024 * 1024);
        const message = record(JSON.parse(line));
        if (typeof message.method === 'string' && message.id === undefined) continue;
        check(pending && pending.id === message.id && !message.method && !message.error);
        const value = record(message.result);
        pending.resolve(value);
        pending = null;
      }
    } catch { stop(); }
  });
  const exchange = (id: number, line: string) => new Promise<ObjectValue>((resolve, reject) => {
    check(!pending && !stopped && !input.signal.aborted);
    pending = { id, resolve, reject };
    child.stdin.write(line);
  });
  try {
    await exchange(1, buildInitialize(1, client));
    check(!stopped);
    child.stdin.write(buildInitialized());
    const result = await verifiedFork(input, policy, (method, params) =>
      exchange(++serial, JSON.stringify({ id: serial, method, params }) + '\n'));
    check(!stopped);
    return result;
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', stop);
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null && child.pid) child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await closed; } finally { clearTimeout(force); }
  }
}
