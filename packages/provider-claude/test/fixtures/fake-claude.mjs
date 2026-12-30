#!/usr/bin/env node
// 测试用的假 claude。不启动任何真实智能体。
// 帧的形状照两处写成：真实录制（同目录的 recorded-2.1.322.ndjson）与标杆仓库的假对端
// （t3code 的 apps/server/src/provider/testing/ProviderInstanceRegistryLive.fixture.mjs，只读参考）。
// 行为由收到的用户消息决定：hello、use-tool、ask、hang、fail、limit、noise、crash、echo-env。
// 收到的每一行都追加到环境变量 FAKE_CLAUDE_LOG 指的文件里，测试据此核对驱动到底发了什么。
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.FAKE_CLAUDE_LOG;
const record = (entry) => {
  if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
};
const out = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const later = (fn, ms = 5) => setTimeout(fn, ms);

const argv = process.argv.slice(2);
record({ argv, pid: process.pid });
if (argv.includes('--version')) {
  process.stdout.write('2.1.322 (Claude Code)\n');
  process.exit(0);
}

const resumed = argv.includes('--resume');
const sessionId = resumed ? argv[argv.indexOf('--resume') + 1] : (process.env.FAKE_CLAUDE_SESSION ?? 'sess-default');

const ZERO_USAGE = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
const result = (overrides) =>
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    num_turns: 1,
    stop_reason: 'end_turn',
    terminal_reason: 'completed',
    permission_denials: [],
    usage: ZERO_USAGE,
    ...overrides,
  });
const assistant = (content) =>
  out({
    type: 'assistant',
    message: { id: 'msg_fake', type: 'message', role: 'assistant', model: 'fake-model', content, stop_reason: null, usage: ZERO_USAGE },
    session_id: sessionId,
  });

// 真实录制里 init 不一定是第一帧：有的转录前面还有状态与 hook 的帧。
out({ type: 'system', subtype: 'status', status: 'requesting', session_id: sessionId });
out({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  model: 'fake-model',
  permissionMode: 'default',
  claude_code_version: '2.1.322',
  tools: ['Bash', 'AskUserQuestion'],
  mcp_servers: [],
});

let pendingAsk = null;

const firstText = (frame) => {
  const content = frame?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((block) => block?.type === 'text').map((block) => block.text).join('');
  return '';
};

const askPermission = (toolName, input) => {
  pendingAsk = { requestId: `perm-${toolName}`, toolName, input };
  out({
    type: 'control_request',
    request_id: `perm-${toolName}`,
    request: {
      // 审批请求的子类型名没有录到样本，两种写法都能让测试指定。
      subtype: process.env.FAKE_CLAUDE_ASK_SUBTYPE ?? 'can_use_tool',
      tool_name: toolName,
      input,
      tool_use_id: `toolu-${toolName}`,
    },
  });
};

const onAskAnswered = (frame) => {
  const answer = frame.response?.response ?? {};
  record({ decision: answer.behavior, updated_input: answer.updated_input, message: answer.message });
  const ask = pendingAsk;
  pendingAsk = null;
  if (ask === null) return;
  if (answer.behavior === 'allow') {
    out({
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: `toolu-${ask.toolName}`, type: 'tool_result', content: 'ok' }] },
      session_id: sessionId,
    });
    later(() => {
      assistant([{ type: 'text', text: ask.toolName === 'AskUserQuestion' ? '好的，按你选的来。' : '测试通过' }]);
      result({});
    });
  } else {
    out({
      type: 'user',
      message: {
        role: 'user',
        content: [{ tool_use_id: `toolu-${ask.toolName}`, type: 'tool_result', content: answer.message ?? 'denied', is_error: true }],
      },
      session_id: sessionId,
    });
    later(() => result({ permission_denials: [{ tool_name: ask.toolName, tool_use_id: `toolu-${ask.toolName}` }] }));
  }
};

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    record({ got: 'not-json' });
    return;
  }
  record({ got: frame });

  if (frame.type === 'control_request' && frame.request?.subtype === 'interrupt') {
    if (process.env.FAKE_CLAUDE_NO_INTERRUPT === '1') {
      // 模拟不认中断请求的版本：照提供方的做法回一个错误。收到 SIGINT 才结束回合。
      out({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: frame.request_id,
          error: 'Unsupported control request subtype: interrupt',
        },
      });
      process.on('SIGINT', () => {
        result({
          subtype: 'error_during_execution',
          is_error: true,
          stop_reason: null,
          terminal_reason: 'aborted_streaming',
          errors: ['Error: Request was aborted.'],
        });
        process.exit(0);
      });
      return;
    }
    result({
      subtype: 'error_during_execution',
      is_error: true,
      stop_reason: null,
      terminal_reason: 'aborted_streaming',
      errors: ['Error: Request was aborted.'],
    });
    return;
  }
  if (frame.type === 'control_response') {
    onAskAnswered(frame);
    return;
  }
  if (frame.type === 'control_request') {
    out({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: frame.request_id,
        error: `Unsupported control request subtype: ${frame.request?.subtype}`,
      },
    });
    return;
  }
  if (frame.type !== 'user') return;

  const text = firstText(frame);
  switch (text) {
    case 'hello':
      later(() => {
        assistant([{ type: 'text', text: '你好！' }]);
        result({ usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 5 } });
      });
      break;
    case 'use-tool':
      later(() => {
        assistant([
          { type: 'tool_use', id: 'toolu-Bash', name: 'Bash', input: { command: 'npm test', description: 'run tests' } },
        ]);
        later(() => askPermission('Bash', { command: 'npm test' }), 5);
      });
      break;
    case 'ask':
      later(() => {
        assistant([{ type: 'tool_use', id: 'toolu-AskUserQuestion', name: 'AskUserQuestion', input: {} }]);
        later(() =>
          askPermission('AskUserQuestion', {
            questions: [
              {
                question: '用哪个方案？',
                header: '方案',
                options: [
                  { label: '方案 A', description: '稳' },
                  { label: '方案 B', description: '快' },
                ],
                multiSelect: false,
              },
            ],
          }),
        );
      });
      break;
    case 'hang':
      later(() => assistant([{ type: 'text', text: '开始思考…' }]));
      break;
    case 'fail':
      later(() =>
        result({
          subtype: 'error_during_execution',
          is_error: true,
          stop_reason: null,
          terminal_reason: 'error',
          errors: ['Error: something broke'],
        }),
      );
      break;
    case 'limit':
      later(() => {
        out({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 429, error: 'rate_limit', session_id: sessionId });
        later(() => {
          out({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 1000, error_status: 429, error: 'rate_limit', session_id: sessionId });
          later(() => result({}), 5);
        }, 5);
      });
      break;
    case 'noise':
      later(() => {
        process.stdout.write('this line is not json\n');
        out({
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          session_id: sessionId,
        });
        out({
          type: 'user',
          message: { role: 'user', content: [{ tool_use_id: 'toolu-x', type: 'tool_result', content: 'ignored' }] },
          session_id: sessionId,
        });
        assistant([{ type: 'text', text: '噪声之后' }]);
        result({});
      });
      break;
    case 'background':
      // 形状照真实录制（recorded-tasks-2.1.322.ndjson）：先给清单，再开始，最后以三种说法报告结束。
      later(() => {
        const task = { task_id: 'task-1', task_type: 'local_bash', description: '后台监控' };
        out({ type: 'system', subtype: 'background_tasks_changed', tasks: [task], session_id: sessionId });
        out({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'toolu-bg', description: '后台监控', is_backgrounded: true, task_type: 'local_bash', session_id: sessionId });
        later(() => {
          out({ type: 'system', subtype: 'task_updated', task_id: 'task-1', patch: { status: 'completed' }, session_id: sessionId });
          out({ type: 'system', subtype: 'task_notification', task_id: 'task-1', tool_use_id: 'toolu-bg', status: 'completed', summary: '后台监控结束了', session_id: sessionId });
          out({ type: 'system', subtype: 'background_tasks_changed', tasks: [], session_id: sessionId });
          result({});
        }, 10);
      });
      break;
    case 'crash':
      later(() => {
        process.stderr.write('fatal: boom\n');
        process.exit(3);
      });
      break;
    case 'echo-env':
      later(() => {
        assistant([
          {
            type: 'text',
            text: `PATH=${process.env.PATH ? 'y' : 'n'} SECRET=${process.env.FAKE_SERVER_SECRET ? 'y' : 'n'} EXTRA=${process.env.FAKE_EXTRA ?? 'none'}`,
          },
        ]);
        result({});
      });
      break;
    default:
      later(() => {
        assistant([{ type: 'text', text: `echo:${text}` }]);
        result({});
      });
  }
});
lines.on('close', () => process.exit(0));
