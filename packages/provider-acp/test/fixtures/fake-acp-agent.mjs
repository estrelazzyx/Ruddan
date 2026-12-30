#!/usr/bin/env node
/**
 * 假 ACP 智能体：按第 1 版协议应答，用来测驱动的进程包装。不启动任何真实智能体。
 * 行为：
 *  - initialize → 第 1 版，声明 loadSession
 *  - session/new → 新会话；session/load、session/resume → 沿用请求里的标识
 *  - session/prompt → 先流一段文本；文本里带“许可”就先发权限请求并等答复；带“慢”就等取消
 *  - session/cancel → 给当前回合回 cancelled
 *  - session/close → 退出
 * 环境变量 FAKE_ACP_LOG 指定事件日志（一行一条 JSON），没有就只靠标准输出。
 */
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (event) => {
  if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `${JSON.stringify(event)}\n`);
};

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

let sessionId = null;
let nextId = 1;
let openPrompt = null;
const pending = new Map();

function stream(text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
}

function finishTurn(stopReason) {
  if (openPrompt === null) return;
  const prompt = openPrompt;
  openPrompt = null;
  send({ jsonrpc: '2.0', id: prompt.id, result: { stopReason, usage: { inputTokens: 5, outputTokens: 2 } } });
}

function askPermission() {
  const id = nextId;
  nextId += 1;
  pending.set(id, 'permission');
  send({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: 'call-1', title: '运行测试', kind: 'execute', rawInput: { command: ['npm', 'test'] }, locations: [{ path: 'src/a.ts' }] },
      options: [
        { optionId: 'yes', name: '允许', kind: 'allow_once' },
        { optionId: 'no', name: '拒绝', kind: 'reject_once' },
      ],
    },
  });
}

function handle(message) {
  const { id, method, params } = message;
  switch (method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id,
        result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-acp', version: '0.0.1' } },
      });
      return;
    case 'session/new':
      sessionId = 'fake-session-1';
      send({ jsonrpc: '2.0', id, result: { sessionId } });
      return;
    case 'session/load':
    case 'session/resume':
      sessionId = params.sessionId;
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    case 'session/prompt': {
      openPrompt = { id, text: params.prompt?.[0]?.text ?? '' };
      stream(openPrompt.text.includes('许可') ? '先问一下许可。' : '你好！');
      if (openPrompt.text.includes('许可')) {
        askPermission();
        return;
      }
      if (openPrompt.text.includes('慢')) return;
      finishTurn('end_turn');
      return;
    }
    case 'session/cancel':
      log({ cancel: true });
      finishTurn('cancelled');
      return;
    case 'session/close':
      log({ close: true });
      process.exit(0);
      return;
    default:
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

function handleResponse(message) {
  const kind = pending.get(message.id);
  if (kind === undefined) return;
  pending.delete(message.id);
  log({ answer: message.result });
  const outcome = message.result?.outcome;
  if (outcome?.outcome === 'selected' && outcome.optionId === 'yes') {
    stream('好的，开始跑测试。');
    finishTurn('end_turn');
  } else {
    finishTurn('cancelled');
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
  else handleResponse(message);
});
