import type { EventEnvelope } from '@marina/contracts';
import type { Core } from './core.ts';

export interface ChangeHost extends Core {
  subscribe(listener: (event: EventEnvelope) => void): () => void;
  hasWorkspaceJob(threadId: string): boolean;
}

/** 切换提供方或恢复文件前，必须等旧进程真正退出。新会话不接收旧进程的迟到事件。 */
export function stopIdle(core: ChangeHost, id: string, reason: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const finish = (value: boolean) => {
      clearTimeout(timer);
      off();
      signal.removeEventListener('abort', cancel);
      resolve(value);
    };
    const cancel = () => finish(false);
    const off = core.subscribe(event => {
      if (event.threadId === id && event.payload.type === 'session.exited') finish(true);
    });
    const timer = setTimeout(cancel, 6000);
    signal.addEventListener('abort', cancel, { once: true });
    try { core.endSession(id, reason); } catch { finish(false); }
  });
}
