/**
 * 最小的 cron 解析器（FR-ORG-05：按间隔或 cron 运行一条提示词）。
 *
 * 五段：分、时、日、月、周。每段支持 `*`、单个值、列表、范围、步进；另有 `@hourly`、`@daily`、`@weekly`、`@monthly`、`@yearly`。
 * 周字段里 7 也算周日。日和周都写了具体值时，任意一个匹配即可（和常见 cron 实现一致）。
 * 计算下一次运行时按给定的时区走，不依赖本机时区。
 */
export const FIELD_NAMES = ['分', '时', '日', '月', '周'] as const;
const FIELD_RANGES: readonly (readonly [number, number])[] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];

const ALIASES: Readonly<Record<string, string>> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

export class CronParseError extends Error {
  /** 出错的是第几段，0 到 4。 */
  readonly field: number;
  /** 出错位置在表达式里的列。 */
  readonly column: number;

  constructor(message: string, field: number, column: number) {
    super(message);
    this.name = 'CronParseError';
    this.field = field;
    this.column = column;
  }
}

export interface CronSpec {
  readonly minutes: readonly boolean[];
  readonly hours: readonly boolean[];
  /** 下标 0 不用。 */
  readonly days: readonly boolean[];
  readonly months: readonly boolean[];
  readonly weekdays: readonly boolean[];
  /** 日、周两段是不是写了具体值（不是单独一个 `*`）。 */
  readonly dayRestricted: boolean;
  readonly weekdayRestricted: boolean;
}

function parseField(text: string, index: number, column: number): { allowed: boolean[]; restricted: boolean } {
  const [low, high] = FIELD_RANGES[index] ?? [0, 0];
  const name = FIELD_NAMES[index] ?? '';
  const allowed: boolean[] = new Array<boolean>(high + 1).fill(false);
  if (text === '*') {
    for (let value = low; value <= high; value += 1) allowed[value] = true;
    return { allowed, restricted: false };
  }
  for (const part of text.split(',')) {
    const [rangeText, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (stepText !== undefined && (!/^\d+$/.test(stepText) || step < 1)) {
      throw new CronParseError(`第 ${index + 1} 段（${name}）的步进不是正整数：“${part}”`, index, column);
    }
    let start = low;
    let end = high;
    if (rangeText !== '*') {
      const bounds = rangeText?.split('-') ?? [];
      const parse = (raw: string | undefined): number => {
        if (raw === undefined || !/^\d+$/.test(raw)) {
          throw new CronParseError(`第 ${index + 1} 段（${name}）里有不是数字的内容：“${part}”`, index, column);
        }
        return Number(raw);
      };
      if (bounds.length === 1) {
        start = parse(bounds[0]);
        end = start;
      } else if (bounds.length === 2) {
        start = parse(bounds[0]);
        end = parse(bounds[1]);
      } else {
        throw new CronParseError(`第 ${index + 1} 段（${name}）的范围写多了或写少了：“${part}”`, index, column);
      }
      // 周字段里 7 也是周日。
      const ceiling = index === 4 && end === 7 ? 7 : high;
      if (start < low || start > ceiling || end > ceiling) {
        throw new CronParseError(`第 ${index + 1} 段（${name}）的取值要在 ${low} 到 ${high} 之间：“${part}”`, index, column);
      }
      if (start > end) {
        throw new CronParseError(`第 ${index + 1} 段（${name}）的范围起止写反了：“${part}”`, index, column);
      }
    }
    for (let value = start; value <= end; value += step) {
      allowed[index === 4 ? value % 7 : value] = true;
    }
  }
  return { allowed, restricted: true };
}

export function parseCron(expression: string): CronSpec {
  const text = expression.trim();
  const expanded = ALIASES[text.toLowerCase()] ?? text;
  if (expanded.length === 0) throw new CronParseError('cron 表达式是空的', 0, 0);
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new CronParseError(`cron 表达式应当是 5 段，这里是 ${fields.length} 段：“${expression}”`, 0, 0);
  }
  // 记下每一段的起始列，报错时能指到位置。
  const columns: number[] = [];
  let cursor = 0;
  for (const field of fields) {
    cursor = expanded.indexOf(field, cursor);
    columns.push(cursor);
    cursor += field.length;
  }
  const parsed = fields.map((field, index) => parseField(field, index, columns[index] ?? 0));
  const [minute, hour, day, month, weekday] = parsed;
  if (!minute || !hour || !day || !month || !weekday) throw new CronParseError('cron 表达式不完整', 0, 0);
  day.allowed[0] = false;
  return {
    minutes: minute.allowed,
    hours: hour.allowed,
    days: day.allowed,
    months: month.allowed,
    weekdays: weekday.allowed,
    dayRestricted: day.restricted,
    weekdayRestricted: weekday.restricted,
  };
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (found === undefined) {
    try {
      found = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      throw new CronParseError(`不认识的时区：${timeZone}`, 0, 0);
    }
    formatters.set(timeZone, found);
  }
  return found;
}

/** 某个时刻在给定时区里的墙上时间。 */
function wallAt(epochMs: number, timeZone: string): WallClock & { second: number } {
  const parts = new Map<string, number>();
  for (const part of formatter(timeZone).formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') parts.set(part.type, Number(part.value));
  }
  return {
    year: parts.get('year') ?? 1970,
    month: parts.get('month') ?? 1,
    day: parts.get('day') ?? 1,
    hour: parts.get('hour') ?? 0,
    minute: parts.get('minute') ?? 0,
    second: parts.get('second') ?? 0,
  };
}

function wallToEpoch(wall: WallClock, timeZone: string): number {
  const target = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0);
  // 先把墙上时间当成 UTC 猜一个时刻，量出那个时刻的时区偏移再修正；偏移在修正前后可能不同，所以多量几次。
  let guess = target;
  for (let round = 0; round < 4; round += 1) {
    const here = wallAt(guess, timeZone);
    const asUtc = Date.UTC(here.year, here.month - 1, here.day, here.hour, here.minute, here.second, 0);
    const next = target - (asUtc - guess);
    if (next === guess) return guess;
    guess = next;
  }
  return guess;
}

function toWall(epochMs: number): WallClock {
  const date = new Date(epochMs);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
  };
}

function fromWall(wall: WallClock): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0);
}

function addMinutes(wall: WallClock, minutes: number): WallClock {
  return toWall(fromWall(wall) + minutes * 60_000);
}

function sameWall(a: WallClock, b: WallClock): boolean {
  return fromWall(a) === fromWall(b);
}

function dayMatches(spec: CronSpec, wall: WallClock): boolean {
  const dayOk = spec.days[wall.day] === true;
  const weekdayOk = spec.weekdays[new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay()] === true;
  if (!spec.dayRestricted && !spec.weekdayRestricted) return true;
  if (!spec.dayRestricted) return weekdayOk;
  if (!spec.weekdayRestricted) return dayOk;
  return dayOk || weekdayOk;
}

/**
 * 严格早于 before 的最近一次，沿用 nextRun 的夏令时择时规则。
 * 长期休眠后只需要最近几次补跑，从当前时间倒查，不从几个月前逐分钟重放。
 */
export function previousRun(expression: string | CronSpec, before: Date, timeZone = 'UTC'): Date | null {
  const spec = typeof expression === 'string' ? parseCron(expression) : expression;
  const beforeMs = before.getTime();
  if (!Number.isFinite(beforeMs)) return null;
  let wall: WallClock = wallAt(beforeMs - 1, timeZone);
  const limit = fromWall({ ...wall, year: wall.year - 5 });
  while (fromWall(wall) >= limit) {
    if (!spec.months[wall.month]) {
      wall = toWall(Date.UTC(wall.year, wall.month - 1, 0, 23, 59));
    } else if (!dayMatches(spec, wall)) {
      wall = addMinutes({ ...wall, hour: 0, minute: 0 }, -1);
    } else if (!spec.hours[wall.hour]) {
      wall = addMinutes({ ...wall, minute: 0 }, -1);
    } else {
      if (spec.minutes[wall.minute]) {
        const epoch = wallToEpoch(wall, timeZone);
        if (epoch < beforeMs && sameWall(wallAt(epoch, timeZone), wall)) return new Date(epoch);
      }
      wall = addMinutes(wall, -1);
    }
  }
  return null;
}

/**
 * after 之后（不含 after）的第一次运行时刻；五年之内都没有返回 null。
 */
export function nextRun(expression: string | CronSpec, after: Date, timeZone = 'UTC'): Date | null {
  const spec = typeof expression === 'string' ? parseCron(expression) : expression;
  const afterMs = after.getTime();
  const start = wallAt(afterMs, timeZone);
  let wall = addMinutes({ ...start }, 1);
  const limit = { ...wall, year: wall.year + 5 };
  for (let guard = 0; guard < 6_000_000; guard += 1) {
    if (fromWall(wall) > fromWall(limit)) return null;
    if (!spec.months[wall.month]) {
      wall = toWall(Date.UTC(wall.year, wall.month, 1, 0, 0, 0, 0));
      continue;
    }
    if (!dayMatches(spec, wall)) {
      wall = addMinutes({ ...wall, hour: 0, minute: 0 }, 1440);
      continue;
    }
    if (!spec.hours[wall.hour]) {
      wall = addMinutes({ ...wall, minute: 0 }, 60);
      continue;
    }
    if (!spec.minutes[wall.minute]) {
      wall = addMinutes(wall, 1);
      continue;
    }
    const epoch = wallToEpoch(wall, timeZone);
    // 换算回来的墙上时间和要求的不一致，说明这个时刻不存在（夏令时跳过去了）；还在 after 之前的也不算。
    if (epoch > afterMs && sameWall(wallAt(epoch, timeZone), wall)) return new Date(epoch);
    wall = addMinutes(wall, 1);
  }
  return null;
}
