import type { UsageLimit } from '@marina/contracts';

type Window = { usedPercent: number; resetsAt: number | null; windowDurationMins?: number };
type Event =
  | { type: 'usage.limits'; primary: Window | null; secondary: Window | null }
  | { type: 'rate.limited'; resetAt: number | null };

interface Sample {
  snapshot?: { at: number; primary: Window | null; secondary: Window | null };
  hit?: { at: number; resetAt: number | null };
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function timestamp(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function windowMinutes(window: Window) {
  const duration = window.windowDurationMins;
  return duration !== undefined && Number.isSafeInteger(duration) && duration > 0 ? duration : null;
}

function name(window: Window, fallback: string) {
  const minutes = windowMinutes(window);
  if (!minutes) return fallback;
  if (minutes % 1440 === 0) return (minutes / 1440) + 'd';
  if (minutes % 60 === 0) return (minutes / 60) + 'h';
  return minutes + 'm';
}

// 缺少重置时间时，快照至多可用一天。已知更短的窗口时，以窗口长度为上限。
function active(now: number, at: number, reset: number | null, duration: number | null = null) {
  if (reset !== null) return timestamp(reset) && reset > now;
  return now - at < Math.min(DAY, duration ? duration * MINUTE : DAY);
}

/**
 * FR-USE-04 同一实例可被多条线程反复上报。按实例标签保留最新完整快照，
 * 不用旧快照补齐已经消失或已重置的窗口，限流事件也不累加成额外用量。
 */
export class LimitWindows {
  private readonly samples = new Map<string, Sample>();
  private now = 0;

  add(label: string, at: number, event: Event, now: number): void {
    if (!timestamp(now) || !timestamp(at) || at > now) return;
    this.now = Math.max(now, this.now);
    const sample = this.samples.get(label) ?? {};
    if (event.type === 'usage.limits') {
      if (!sample.snapshot || sample.snapshot.at < at) {
        sample.snapshot = { at, primary: event.primary, secondary: event.secondary };
      }
    // 泛化 429 或暂时过载不代表订阅用尽，只有明确重置时间才建立限额记录。
    } else if (event.resetAt !== null && (!sample.hit || sample.hit.at < at)) {
      sample.hit = { at, resetAt: event.resetAt };
    }
    this.samples.set(label, sample);
  }

  result(): UsageLimit[] {
    const limits: UsageLimit[] = [];
    for (const [label, { snapshot, hit }] of this.samples) {
      const rows: UsageLimit[] = [];
      if (snapshot) {
        for (const slot of ['primary', 'secondary'] as const) {
          const window = snapshot[slot];
          if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 0 ||
              !active(this.now, snapshot.at, window.resetsAt, windowMinutes(window))) continue;
          const period = name(window, slot === 'primary' ? '主窗口' : '次窗口');
          rows.push({ label: label + ' · ' + period, usedPct: Math.min(100, window.usedPercent), resetAt: window.resetsAt });
        }
      }
      if (hit && (!snapshot || hit.at >= snapshot.at) && active(this.now, hit.at, hit.resetAt)) {
        // 命中同一重置时间时，更新快照的那一行。时间未知时不猜测是哪个窗口耗尽。
        const matched = rows.find(row => hit.resetAt !== null && row.resetAt === hit.resetAt && row.usedPct === 100) ??
          rows.find(row => hit.resetAt !== null && row.resetAt === hit.resetAt) ??
          rows.find(row => row.usedPct === 100 && (hit.resetAt === null || row.resetAt === null));
        if (matched) {
          matched.usedPct = 100;
          matched.resetAt ??= hit.resetAt;
        } else {
          rows.push({ label, usedPct: 100, resetAt: hit.resetAt });
        }
      }
      limits.push(...rows);
    }
    return limits;
  }
}
