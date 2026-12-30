// 合成的本地对端，仅回放协议帧。没有调用任何模型，数值与基准各自手写，避免相互推导。
// 格式沿用 packages/provider-{codex,claude,acp}/test/fixtures 下的 app-server、stream-json 和 ACP 例子。
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const driver = process.env.REPLAY_DRIVER;
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const record = (model, blocks) => appendFileSync('received.jsonl', JSON.stringify({ model, blocks }) + '\n');
let model = null;
let sequence = 0;
const threadId = 'replay';
if (driver === 'claude') {
  const index = process.argv.indexOf('--model');
  model = index < 0 ? null : process.argv[index + 1];
  send({ type: 'system', subtype: 'init', session_id: threadId, model, tools: [], permissionMode: 'default' });
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const { id, method, params } = frame;
  if (driver === 'codex') {
    if (method === 'initialize') send({ id, result: { userAgent: 'synthetic/1' } });
    if (method === 'thread/start') {
      model = params.model;
      send({ id, result: { model, thread: { id: threadId, model, cwd: params.cwd } } });
    }
    if (method !== 'turn/start') continue;
    record(params.model ?? model, params.input);
    const turnId = 'turn-' + (++sequence);
    const turn = { id: turnId, status: 'inProgress', items: [] };
    send({ id, result: { turn } });
    send({ method: 'turn/started', params: { threadId, turn } });
    // 两个真实步骤碰巧消耗相同。每个步骤重复投递一次，其中第二个步骤只有累计值不同。
    const tokens = n => ({ inputTokens: n * 40, cachedInputTokens: n * 30, cacheWriteInputTokens: n * 5, outputTokens: n * 10,
      reasoningOutputTokens: n * 2, totalTokens: n * 50 });
    for (const step of [1, 2]) {
      const usage = { method: 'thread/tokenUsage/updated', params: { threadId, turnId,
        tokenUsage: { last: tokens(1), total: tokens((sequence - 1) * 2 + step), modelContextWindow: 200000 } } };
      send(usage);
      send(usage);
    }
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
  } else if (driver === 'claude' && frame.type === 'user') {
    record(model, frame.message.content);
    const serial = ++sequence;
    const usage = { input_tokens: 19, cache_creation_input_tokens: 12, cache_read_input_tokens: 70,
      output_tokens: process.env.REPLAY_EXTRA === '1' ? 10 : 9 };
    send({ type: 'assistant', session_id: threadId, message: { id: 'msg-' + serial, role: 'assistant',
      type: 'message', content: [{ type: 'text', text: 'ok' }], model, usage } });
    const result = { type: 'result', subtype: 'success', session_id: threadId, uuid: 'result-' + serial,
      is_error: false, result: 'ok', usage };
    send(result);
    send(result);
  } else if (driver === 'acp') {
    const reply = result => send({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
    if (method === 'session/new') reply({ sessionId: threadId });
    if (method === 'session/close') break;
    if (method !== 'session/prompt') continue;
    record(null, params.prompt);
    const result = { stopReason: 'end_turn', usage: { inputTokens: 52, outputTokens: 8 } };
    send({ jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: threadId, update: { sessionUpdate: 'state_update', state: 'idle', ...result } } });
    reply(result);
  }
}
