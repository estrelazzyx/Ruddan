import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CronParseError, nextRun, parseCron, previousRun } from './cron.ts';

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

test('FR-ORG-05 倒查严格排除当前时刻，跨年、闰日与时区都与正向迭代一致', () => {
  for (const [expression, at, zone] of [
    ['*/15 * * * *', '2026-12-11T10:15:00Z', 'UTC'],
    ['0 0 1 1 *', '2026-01-01T00:00:00Z', 'UTC'],
    ['0 9 29 2 *', '2024-02-29T01:00:00Z', 'Asia/Shanghai'],
    ['30 9 * * 1-5', '2026-12-11T03:45:00Z', 'Asia/Kathmandu'],
    ['30 2 * * *', '2025-03-10T06:30:00Z', 'America/New_York'],
    ['0 0 13 * 0', '2026-12-13T00:00:00Z', 'UTC'],
  ] as const) {
    const spec = parseCron(expression);
    const prev = previousRun(spec, new Date(at), zone)!;
    assert.ok(prev && prev.getTime() < Date.parse(at));
    assert.equal(iso(nextRun(expression, prev, zone)), iso(new Date(at)));
    assert.equal(iso(previousRun(spec, new Date(Date.parse(at) + 1), zone)), iso(new Date(at)));
  }
  assert.equal(previousRun('0 2 31 2 *', new Date('2026-01-01T00:00:00Z')), null);
});

test('FR-ORG-05 cron：下一次运行（UTC）', () => {
  const cases: [string, string, string | null][] = [
    ['*/15 * * * *', '2026-12-11T10:07:00Z', '2026-12-11T10:15:00.000Z'],
    // 不含 after 本身。
    ['*/15 * * * *', '2026-12-11T10:15:00Z', '2026-12-11T10:30:00.000Z'],
    ['0 0 1 1 *', '2026-12-11T00:00:00Z', '2027-01-01T00:00:00.000Z'],
    // 周五上午之后，下一个工作日 09:30。
    ['30 9 * * 1-5', '2026-12-11T10:00:00Z', '2026-12-14T09:30:00.000Z'],
    ['0 9 29 2 *', '2026-12-11T00:00:00Z', '2028-02-29T09:00:00.000Z'],
    ['@daily', '2026-12-11T10:07:00Z', '2026-12-12T00:00:00.000Z'],
    ['@hourly', '2026-12-11T10:07:00Z', '2026-12-11T11:00:00.000Z'],
    ['@weekly', '2026-12-11T10:07:00Z', '2026-12-13T00:00:00.000Z'],
    ['0 12 1,15 * *', '2026-12-11T10:07:00Z', '2026-12-15T12:00:00.000Z'],
    // 周也可以写 7。
    ['0 0 * * 7', '2026-12-11T10:07:00Z', '2026-12-13T00:00:00.000Z'],
    ['5 4 * * *', '2026-12-11T04:05:30Z', '2026-12-12T04:05:00.000Z'],
    // 日和周都写了具体值时，任意一个匹配即可：13 日是周日。
    ['0 0 13 * 0', '2026-12-11T00:00:00Z', '2026-12-13T00:00:00.000Z'],
    // 五年之内都不会发生的：2 月 31 日。
    ['* * 31 2 *', '2026-12-11T00:00:00Z', null],
  ];
  for (const [expression, after, expected] of cases) {
    assert.equal(iso(nextRun(expression, new Date(after))), expected, expression);
  }
});

test('FR-ORG-05 cron：按给定的时区计算，不依赖本机时区', () => {
  // 上海 08:30 之后的下一次 09:00，是 UTC 01:00。
  assert.equal(iso(nextRun('0 9 * * *', new Date('2026-12-11T00:30:00Z'), 'Asia/Shanghai')), '2026-12-11T01:00:00.000Z');
  assert.equal(iso(nextRun('0 9 * * *', new Date('2026-12-11T01:00:00Z'), 'Asia/Shanghai')), '2026-12-12T01:00:00.000Z');
  // 东京比上海早一小时，同一个时刻的下一次 09:00 是明天。
  assert.equal(iso(nextRun('0 9 * * *', new Date('2026-12-11T00:30:00Z'), 'Asia/Tokyo')), '2026-12-12T00:00:00.000Z');
  assert.throws(() => nextRun('* * * * *', new Date(0), 'Mars/Olympus'), CronParseError);
});

test('FR-ORG-05 cron：夏令时跳过去的时间不算，重复的时间只算第一次', () => {
  // 纽约 2027-03-14 02:00 把时钟拨到 03:00，这一天的 02:30 不存在：跳到第二天。
  assert.equal(iso(nextRun('30 2 * * *', new Date('2027-03-13T12:00:00Z'), 'America/New_York')), '2027-03-15T06:30:00.000Z');
  // 03:00 那一天照常，已是夏令时（UTC-4）。
  assert.equal(iso(nextRun('0 3 * * *', new Date('2027-03-13T12:00:00Z'), 'America/New_York')), '2027-03-14T07:00:00.000Z');
  // 2027-11-07 01:30 出现两次（夏令时与标准时各一次），取第一次。
  assert.equal(iso(nextRun('30 1 * * *', new Date('2027-11-06T12:00:00Z'), 'America/New_York')), '2027-11-07T05:30:00.000Z');
});

test('FR-ORG-05 cron：解析结果与写法', () => {
  const quarter = parseCron('*/15 * * * *');
  assert.deepEqual(
    quarter.minutes.map((allowed, value) => (allowed ? value : -1)).filter((value) => value >= 0),
    [0, 15, 30, 45],
  );
  assert.equal(quarter.dayRestricted, false);
  const workday = parseCron('0 9-17/4 1 1 1-5');
  assert.deepEqual(
    workday.hours.map((allowed, value) => (allowed ? value : -1)).filter((value) => value >= 0),
    [9, 13, 17],
  );
  assert.equal(workday.dayRestricted, true);
  assert.equal(workday.weekdayRestricted, true);
  // 周字段里 7 也是周日。
  const sunday = parseCron('0 0 * * 7');
  assert.equal(sunday.weekdays[0], true);
  assert.equal(sunday.weekdays[7], undefined);
});

test('FR-ORG-05 cron：非法表达式报错时指明第几段、第几列', () => {
  const cases: [string, number][] = [
    ['61 * * * *', 0],
    ['* * * *', 0],
    ['* * * * * *', 0],
    ['*/0 * * * *', 0],
    ['5-1 * * * *', 0],
    ['a * * * *', 0],
    ['* * 0 * *', 2],
    ['* * * 13 *', 3],
    ['* * * * 8', 4],
    ['', 0],
    ['1-5-7 * * *', 0],
    ['* 24 * * *', 1],
  ];
  for (const [expression, field] of cases) {
    assert.throws(
      () => parseCron(expression),
      (error: unknown) => error instanceof CronParseError && error.field === field,
      expression,
    );
  }
  assert.throws(
    () => parseCron('* * 0 * *'),
    (error: unknown) => error instanceof CronParseError && error.column === 4,
  );
  assert.match(
    (() => {
      try {
        parseCron('* * 0 * *');
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    })(),
    /第 3 段（日）/,
  );
});
