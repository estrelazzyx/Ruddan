import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { QuietHours } from '@marina/contracts';
import { isQuietHours, parseClock, quietHoursEnd, resolveQuietHours } from './quiet-hours.ts';

/** 用固定的时区（UTC+8，没有夏令时）算，结果不依赖跑测试的机器在哪里。 */
const TZ = 'Asia/Shanghai';
/** 2026-12-12 的某个本地时刻，换成时间戳。 */
const at = (day: number, hour: number, minute: number): number => Date.UTC(2026, 11, day, hour - 8, minute);

const night: QuietHours = { enabled: true, start: '22:00', end: '08:00' };
const nap: QuietHours = { enabled: true, start: '13:00', end: '14:00' };

describe('免打扰时段（FR-NTF-06）', () => {
  it('解析 HH:MM', () => {
    assert.equal(parseClock('00:00'), 0);
    assert.equal(parseClock('22:30'), 22 * 60 + 30);
    assert.equal(parseClock('24:00'), null);
    assert.equal(parseClock('7:00'), null);
    assert.equal(parseClock('23:60'), null);
    assert.equal(parseClock('abc'), null);
  });

  it('跨午夜的时段：晚上十点之后、到第二天早上八点之前都算', () => {
    assert.equal(isQuietHours(at(12, 23, 0), night, TZ), true);
    assert.equal(isQuietHours(at(13, 0, 0), night, TZ), true);
    assert.equal(isQuietHours(at(13, 7, 59), night, TZ), true);
    assert.equal(isQuietHours(at(13, 8, 0), night, TZ), false);
    assert.equal(isQuietHours(at(13, 12, 0), night, TZ), false);
    assert.equal(isQuietHours(at(13, 21, 59), night, TZ), false);
    assert.equal(isQuietHours(at(13, 22, 0), night, TZ), true);
  });

  it('不跨午夜的时段', () => {
    assert.equal(isQuietHours(at(12, 12, 59), nap, TZ), false);
    assert.equal(isQuietHours(at(12, 13, 0), nap, TZ), true);
    assert.equal(isQuietHours(at(12, 13, 30), nap, TZ), true);
    assert.equal(isQuietHours(at(12, 14, 0), nap, TZ), false);
  });

  it('没开、写错了、或长度为零，都当作没开：宁可多提醒，也不要整天不出声', () => {
    assert.equal(isQuietHours(at(12, 23, 0), { ...night, enabled: false }, TZ), false);
    assert.equal(isQuietHours(at(12, 23, 0), { enabled: true, start: '25:00', end: '08:00' }, TZ), false);
    assert.equal(isQuietHours(at(12, 23, 0), { enabled: true, start: '', end: '08:00' }, TZ), false);
    assert.equal(isQuietHours(at(12, 23, 0), { enabled: true, start: '08:00', end: '08:00' }, TZ), false);
    assert.deepEqual(resolveQuietHours({ enabled: true, start: '9点', end: '08:00' }), {
      enabled: false,
      startMinute: 0,
      endMinute: 0,
    });
  });

  it('时区名不认识时当作没开，不抛错', () => {
    assert.equal(isQuietHours(at(12, 23, 0), night, 'Mars/Olympus_Mons'), false);
  });

  it('同一个时刻在不同时区结论可以不同；不给时区就是主机的本地时间', () => {
    const eveningInShanghai = at(12, 23, 0);
    assert.equal(isQuietHours(eveningInShanghai, night, TZ), true);
    // 同一时刻在伦敦是下午三点。
    assert.equal(isQuietHours(eveningInShanghai, night, 'Europe/London'), false);
    assert.equal(typeof isQuietHours(eveningInShanghai, night), 'boolean');
  });

  it('算出免打扰什么时候结束：前半夜的终点在第二天早上，后半夜的终点在今天早上', () => {
    assert.equal(quietHoursEnd(at(12, 23, 0), night, TZ), at(13, 8, 0));
    assert.equal(quietHoursEnd(at(13, 2, 30), night, TZ), at(13, 8, 0));
    assert.equal(quietHoursEnd(at(12, 13, 10), nap, TZ), at(12, 14, 0));
    // 现在不在免打扰里。
    assert.equal(quietHoursEnd(at(12, 16, 0), night, TZ), null);
    assert.equal(quietHoursEnd(at(12, 23, 0), { ...night, enabled: false }, TZ), null);
  });

  it('从有秒数的时刻开始也在整分钟结束，跨越跳时和回拨遵循结束时当地时间', () => {
    assert.equal(quietHoursEnd(at(12, 23, 5) + 58913, night, TZ), at(13, 8, 0));
    const zone = 'America/New_York';
    const spring = Date.parse('2026-03-08T04:00:17Z');
    const fall = Date.parse('2026-11-01T03:00:17Z');
    assert.equal(quietHoursEnd(spring, night, zone), Date.parse('2026-03-08T12:00:00Z'));
    assert.equal(quietHoursEnd(fall, night, zone), Date.parse('2026-11-01T13:00:00Z'));
    assert.equal(quietHoursEnd(spring, { ...night, end: '02:30' }, zone), Date.parse('2026-03-08T07:00:00Z'));
    assert.equal(quietHoursEnd(fall, { ...night, end: '01:30' }, zone), Date.parse('2026-11-01T05:30:00Z'));
    assert.equal(quietHoursEnd(Date.parse('2026-11-01T06:10:00Z'), { ...night, end: '01:30' }, zone),
      Date.parse('2026-11-01T06:30:00Z'));
  });
});
