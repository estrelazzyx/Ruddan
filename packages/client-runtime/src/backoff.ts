/** 封顶的指数退避加抖动。时间与随机源都可注入，测试里可以精确断言。 */
export interface BackoffOptions {
  /** 第一次重试的最大间隔。默认 500 毫秒。 */
  baseMs?: number;
  /** 间隔的上限。默认 30 秒。 */
  capMs?: number;
  /** 每次失败后上限翻几倍。默认 2。 */
  factor?: number;
  /** 返回 [0, 1) 的随机数。 */
  random?: () => number;
}

export interface Backoff {
  /** 下一次重试前等待的毫秒数。 */
  next(): number;
  /** 连接成功后调用：下一次失败重新从 base 算起。 */
  reset(): void;
  /** 连续失败的次数。 */
  attempts(): number;
}

export function createBackoff(options: BackoffOptions = {}): Backoff {
  const base = options.baseMs ?? 500;
  const cap = options.capMs ?? 30_000;
  const factor = options.factor ?? 2;
  const random = options.random ?? Math.random;
  let attempts = 0;

  return {
    next() {
      const ceiling = Math.min(cap, base * factor ** attempts);
      attempts += 1;
      // 完全抖动：在 [0, 上限) 里均匀取，避免一屋子客户端同一时刻一起重连。
      return Math.min(cap, Math.floor(random() * ceiling));
    },
    reset() {
      attempts = 0;
    },
    attempts() {
      return attempts;
    },
  };
}
