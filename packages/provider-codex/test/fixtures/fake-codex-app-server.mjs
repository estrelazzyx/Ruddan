#!/usr/bin/env node
/**
 * 假的 codex app-server：照协议 schema 手写的脚本桩，用来测驱动的进程包装。不启动任何真实的 codex。
 * 行为由提示词里的词决定：
 *  - “许可”：先发一条命令审批请求并等答复。放行就跑命令、回话；拒绝就回话并结束这一轮
 *  - “提问”：先发一条向用户提问的请求（一题、带选项），等答复后回话
 *  - “慢”：回一句话后一直等到 turn/interrupt，再以 interrupted 结束这一轮
 *  - “失败”：报额度用完，这一轮以 failed 结束
 *  - 其他：回一句话，正常结束
 * 环境变量 FAKE_CODEX_LOG 指定收发日志（一行一条 JSON）；FAKE_CODEX_LOSE_THREADS=1 时 thread/resume 一律失败。
 */
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (entry) => {
  if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify(entry)}\n`);
};

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};
const reply = (id, result) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });
const notify = (method, params) => send({ method, params });

let threadId = null;
let nextRequestId = 100;
let nextTurn = 0;
/** turnId → 这一轮在等什么。 */
const turns = new Map();

function agentText(turnId, itemId, delta) {
  notify('item/agentMessage/delta', { threadId, turnId, itemId, delta });
  notify('item/completed', {
    threadId,
    turnId,
    completedAtMs: Date.now(),
    item: { id: itemId, type: 'agentMessage', text: delta, phase: 'final_answer' },
  });
}

function usage(turnId) {
  notify('thread/tokenUsage/updated', {
    threadId,
    turnId,
    tokenUsage: {
      last: { totalTokens: 50, inputTokens: 40, cachedInputTokens: 30, outputTokens: 10, reasoningOutputTokens: 2 },
      total: { totalTokens: 90, inputTokens: 70, cachedInputTokens: 50, outputTokens: 20, reasoningOutputTokens: 4 },
      modelContextWindow: 200000,
    },
  });
}

function complete(turnId, status, error) {
  if (!turns.has(turnId)) return;
  turns.delete(turnId);
  if (error) notify('error', { threadId, turnId, error, willRetry: false });
  notify('turn/completed', { threadId, turn: { id: turnId, status, items: [], ...(error ? { error } : {}) } });
}

function startTurn(id, params) {
  nextTurn += 1;
  const turnId = `turn-${nextTurn}`;
  const prompt = params.input?.[0]?.text ?? '';
  const turn = { turnId, waiting: null, requestId: null };
  turns.set(turnId, turn);
  reply(id, { turn: { id: turnId, status: 'inProgress', items: [] } });
  notify('turn/started', { threadId: params.threadId, turn: { id: turnId, status: 'inProgress', items: [] } });

  if (prompt.includes('许可')) {
    turn.waiting = 'approval';
    turn.requestId = nextRequestId;
    nextRequestId += 1;
    send({
      id: turn.requestId,
      method: 'item/commandExecution/requestApproval',
      params: { threadId, turnId, itemId: `item-cmd-${nextTurn}`, command: 'npm test', cwd: process.cwd(), reason: '运行测试', startedAtMs: Date.now() },
    });
    return;
  }
  if (prompt.includes('提问')) {
    turn.waiting = 'question';
    turn.requestId = nextRequestId;
    nextRequestId += 1;
    send({
      id: turn.requestId,
      method: 'item/tool/requestUserInput',
      params: {
        threadId,
        turnId,
        itemId: 'item-ask-1',
        isBlocking: true,
        questions: [{ id: 'manager', header: '包管理器', question: '用哪个包管理器？', options: [{ label: 'npm' }, { label: 'pnpm' }] }],
      },
    });
    return;
  }
  if (prompt.includes('慢')) {
    turn.waiting = 'interrupt';
    agentText(turnId, `msg-${turnId}`, '开始啦，这一轮不会自己停。');
    return;
  }
  if (prompt.includes('失败')) {
    notify('account/rateLimits/updated', {
      rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1900000000 } },
    });
    complete(turnId, 'failed', { message: "You've hit your usage limit", codexErrorInfo: 'usageLimitExceeded' });
    return;
  }
  agentText(turnId, `msg-${turnId}`, '你好！');
  usage(turnId);
  complete(turnId, 'completed');
}

function handle(message) {
  const { id, method, params = {} } = message;
  switch (method) {
    case 'initialize':
      reply(id, { userAgent: 'fake-codex/0.0.1', codexHome: process.cwd(), platformFamily: 'unix', platformOs: 'macos' });
      return;
    case 'initialized':
      return;
    case 'thread/start':
      threadId = 'fake-thread-1';
      notify('thread/started', { thread: { id: threadId, preview: '' } });
      reply(id, { thread: { id: threadId, model: 'fake-model', cwd: params.cwd, approvalPolicy: params.approvalPolicy, sandbox: params.sandbox } });
      return;
    case 'thread/resume':
      if (process.env.FAKE_CODEX_LOSE_THREADS) {
        fail(id, -32600, `thread not found: ${params.threadId}`);
        return;
      }
      threadId = params.threadId;
      reply(id, { thread: { id: threadId } });
      return;
    case 'turn/start':
      startTurn(id, params);
      return;
    case 'turn/interrupt': {
      reply(id, {});
      const waiting = turns.get(params.turnId);
      // 这一轮正在等答复时被中断：那条请求随之作废。先告诉客户端它了结了，再收尾这一轮。
      if (waiting?.requestId) notify('serverRequest/resolved', { requestId: waiting.requestId, threadId });
      complete(params.turnId, 'interrupted');
      return;
    }
    default:
      if (id !== undefined) fail(id, -32601, `Unhandled request: ${method}`);
  }
}

function handleResponse(message) {
  const turn = [...turns.values()].find((candidate) => candidate.requestId === message.id);
  if (turn === undefined) return;
  if (turn.waiting === 'approval') {
    const decision = message.result?.decision;
    if (decision === 'accept' || decision === 'acceptForSession') {
      const itemId = `item-cmd-${turn.turnId}`;
      notify('item/started', {
        threadId,
        turnId: turn.turnId,
        startedAtMs: Date.now(),
        item: { id: itemId, type: 'commandExecution', command: 'npm test', cwd: process.cwd(), status: 'inProgress', commandActions: [] },
      });
      notify('item/completed', {
        threadId,
        turnId: turn.turnId,
        completedAtMs: Date.now(),
        item: { id: itemId, type: 'commandExecution', command: 'npm test', cwd: process.cwd(), status: 'completed', exitCode: 0, aggregatedOutput: 'ok\n', durationMs: 12, commandActions: [] },
      });
      agentText(turn.turnId, `msg-${turn.turnId}`, '好的，测试跑完了。');
      complete(turn.turnId, 'completed');
      return;
    }
    agentText(turn.turnId, `msg-${turn.turnId}`, '好的，不跑了。');
    complete(turn.turnId, 'completed');
    return;
  }
  if (turn.waiting === 'question') {
    const answer = message.result?.answers?.manager?.answers?.[0] ?? '';
    agentText(turn.turnId, `msg-${turn.turnId}`, `选的是 ${answer}。`);
    complete(turn.turnId, 'completed');
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    log({ broken: line });
    return;
  }
  log({ got: message });
  if (typeof message.method === 'string') handle(message);
  else if ('id' in message) handleResponse(message);
});
rl.on('close', () => {
  process.exit(0);
});
