/**
 * 上下文转移（FR-PRV-08）的类型。
 *
 * 用于同一线程里的模型或提供方切换。检查点恢复只接受原生对话位置，
 * 不能用摘录代替。用户恢复后再切换时，摘录按已选分支取历史。
 */

export interface HandoffMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** 超长回复只保留首尾用于节选，长度用于核对省略计数。 */
  originalLength?: number;
}

/** 一次工具调用或外部动作。标了 key 的是关键活动结果：改了文件、跑了测试、出了错、做了决定。 */
export interface HandoffActivity {
  id: string;
  name: string;
  summary: string;
  key?: boolean;
}

export interface HandoffTranscript {
  /** 按时间顺序。不包含用户当前这条消息（见 HandoffRequest.currentMessageId）。 */
  messages: readonly HandoffMessage[];
  activities?: readonly HandoffActivity[];
}

export interface HandoffBudget {
  /** 交给新提供方的上下文文档的上限（字符数）。用户当前这条消息不占这个预算。 */
  maxChars: number;
  /** 原始请求最多占预算的多少（0 到 1）。默认 0.4，免得一条很长的原始请求把最近的对话挤掉。 */
  originalShare?: number;
  /** 压紧时最近最多保留几轮。默认 6。 */
  maxRecentTurns?: number;
  /** 压紧时关键活动结果最多保留几条。默认 12。 */
  maxKeyActivities?: number;
}

export interface HandoffRequest {
  transcript: HandoffTranscript;
  /** 用户当前这条消息：原样交给新的提供方，不截短，也不并入上下文文档。 */
  currentMessage: string;
  /** 这条消息已经记进 transcript 时给出它的标识，免得被当成历史重复转移。 */
  currentMessageId?: string;
  /** 切换后的提供方能否原生续接原来的会话。能的话不需要转移。 */
  targetResumesNatively: boolean;
  budget: HandoffBudget;
}

/** 如实说明带过去了什么，界面上照这个讲（不谎称“完整保留”）。 */
export interface HandoffStats {
  originalRequest: 'full' | 'elided' | 'none';
  recentMessages: number;
  droppedMessages: number;
  keyActivities: number;
}

export type HandoffPlan =
  /** 新的提供方能原生续接：什么都不用带。 */
  | { mode: 'native'; context: null; message: string; stats: null }
  /** 没有可转移的历史。 */
  | { mode: 'none'; context: null; message: string; stats: null }
  /** 带一份上下文文档过去。 */
  | { mode: 'transfer'; context: string; message: string; stats: HandoffStats };
