import assert from 'node:assert/strict';
import { it } from 'node:test';
import { formatRelativeTime } from './format.ts';

it('线程列表的相对时间在分钟、小时和天的边界均可显示，Intl 方法保留接收者', () => {
  const now = Date.UTC(2026, 11, 11, 14);
  assert.equal(formatRelativeTime(now - 180000, now, 'en'), '3 minutes ago');
  assert.equal(formatRelativeTime(now - 7200000, now, 'en'), '2 hours ago');
  assert.equal(formatRelativeTime(now - 172800000, now, 'en'), '2 days ago');
  assert.equal(formatRelativeTime(now + 180000, now, 'zh-CN'), '3分钟后');
});
