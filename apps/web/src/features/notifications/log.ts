/**
 * 这个标签页里发过的本机通知（FR-NTF-09）：人回到页面时能看见自己不在的时候提醒过什么，点一条直达。
 * 只在内存里，刷新就清空；供没有通知队列的旧主机使用。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useSyncExternalStore } from 'react';
import type { LocalNotice } from './engine.ts';

export interface NoticeLogEntry extends LocalNotice {
  id: number;
  at: number;
}

/** 最多留这么多条，够回看一阵子。 */
const LIMIT = 50;

let entries: NoticeLogEntry[] = [];
let counter = 0;
const listeners = new Set<() => void>();

export function recordNotice(notice: LocalNotice, at: number = Date.now()): void {
  counter += 1;
  entries = [...entries, { ...notice, id: counter, at }].slice(-LIMIT);
  for (const listener of listeners) listener();
}

export function readNoticeLog(): NoticeLogEntry[] {
  return entries;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNoticeLog(): NoticeLogEntry[] {
  return useSyncExternalStore(subscribe, readNoticeLog, readNoticeLog);
}
