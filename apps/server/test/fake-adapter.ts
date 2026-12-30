import type { ProviderCapabilities } from '@marina/contracts';
import type { ProviderAdapter, ProviderEvent, ProviderSession, StartSessionInput } from '@marina/provider-core';

export const FAKE_CAPABILITIES: ProviderCapabilities = {
  permissionModes: ['supervised', 'autoAcceptEdits', 'auto', 'fullAccess'],
  detectsTurnEnds: true,
  structuredRequests: true,
  reportsUsage: true,
  supportsFork: false,
  supportsRollback: false,
  supportsImageInput: true,
  supportsResume: false,
  output: 'structured',
};

/**
 * 脚本化的假适配器：按收到的输入产出事件，用来验证编排与恢复逻辑，不涉及任何真实智能体。
 * 输入与产出的对应关系见 FakeSession.write。
 */
export class FakeAdapter implements ProviderAdapter {
  readonly id = 'fake';
  readonly capabilities = FAKE_CAPABILITIES;
  readonly sessions: FakeSession[] = [];
  /** 置为 true 时，下一次启动会话会失败，用来模拟进程起不来。 */
  failNextSpawn = false;

  startSession(input: StartSessionInput, emit: (event: ProviderEvent) => void): ProviderSession {
    if (this.failNextSpawn) {
      this.failNextSpawn = false;
      throw new Error('进程起不来（假适配器模拟）');
    }
    const session = new FakeSession(input, emit, this.sessions.length + 1);
    this.sessions.push(session);
    emit({ type: 'started', pid: 1000 + this.sessions.length });
    return session;
  }
}

export class FakeSession implements ProviderSession {
  alive = true;
  /** 收到的全部输入与答复，按先后顺序。 */
  readonly received: string[] = [];
  readonly planFlags: boolean[] = [];
  readonly input: StartSessionInput;
  readonly number: number;
  private requests = 0;
  private readonly emit: (event: ProviderEvent) => void;

  constructor(input: StartSessionInput, emit: (event: ProviderEvent) => void, number: number) {
    this.input = input;
    this.emit = emit;
    this.number = number;
  }

  /**
   * 输入 → 产出：
   * - `ask-permission` / `ask-question`：提出一个审批或提问请求，回合不结束
   * - `hang`：流出一段文本后一直不结束
   * - `fail`：这一轮以提供方出错结束
   * - `limit`：额度受限
   * - 其他：流出文本，这一轮正常结束
   */
  images: { mediaType: string; data: string }[] = [];
  write(text: string, images: { mediaType: string; data: string }[] = [], _model?: string, _effort?: string, plan?: boolean): void {
    this.planFlags.push(plan === true);
    this.images = images;
    this.received.push(`write:${text}`);
    if (text === 'ask-permission' || text === 'ask-question') {
      this.requests += 1;
      const requestId = `req-${this.number}-${this.requests}`;
      if (text === 'ask-permission') {
        this.emit({
          type: 'permission.request',
          requestId,
          summary: '运行 npm test',
          options: [
            { id: 'allow', label: '允许' },
            { id: 'deny', label: '拒绝' },
          ],
        });
      } else {
        this.emit({
          type: 'question',
          requestId,
          text: '用哪个方案？',
          options: [
            { id: 'a', label: '方案 A' },
            { id: 'b', label: '方案 B' },
          ],
        });
      }
      return;
    }
    this.emit({ type: 'text.delta', text });
    if (text === 'hang') return;
    if (text === 'fail') {
      this.emit({ type: 'turn.ended', reason: 'error', message: '提供方出错了' });
      return;
    }
    if (text === 'limit') this.emit({ type: 'rateLimited', resetAt: 1893456000000 });
    this.emit({ type: 'turn.ended', reason: 'completed' });
  }

  /** 答复一条请求。答复之后这一轮还在继续，要等测试调用 finishTurn 才结束——真实的智能体拿到答复后会接着干活。 */
  respond(requestId: string, response: { optionId: string } | { text: string }): void {
    this.received.push(`respond:${requestId}:${'optionId' in response ? response.optionId : response.text}`);
  }

  interrupt(): void {
    this.received.push('interrupt');
    this.emit({ type: 'turn.ended', reason: 'interrupted' });
  }

  resize(cols: number, rows: number): void {
    this.received.push(`resize:${cols}x${rows}`);
  }

  kill(): void {
    this.exit(0);
  }

  /** 测试直接驱动：这一轮正常结束。 */
  finishTurn(): void {
    this.emit({ type: 'turn.ended', reason: 'completed' });
  }

  /** 测试直接驱动：上报任意一条提供方事实，例如带类别的审批请求、后台任务的起止、会话标识。 */
  report(event: ProviderEvent): void {
    this.emit(event);
  }

  /** 测试直接驱动：模拟进程退出。 */
  exit(code: number, signal: number | null = null): void {
    if (!this.alive) return;
    this.alive = false;
    this.emit({ type: 'exited', exitCode: code, signal });
  }

  /** 测试直接驱动：回合结束后仍有后台任务在上报（§6.3.3）。 */
  lateBackgroundReport(): void {
    this.emit({ type: 'tool.call', callId: `late-${this.number}`, name: 'background-task', summary: '后台任务完成' });
  }
}
