import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocale } from '../../lib/i18n/index.ts';
import { DispatchError, type Job, type Problem } from './queue.ts';
import { onQueueChange, savedOutbox, tabOutbox } from './storage.ts';
import { readCatalog, type Catalog, type Target } from './targets.ts';

const reasons: Record<Problem, [string, string]> = {
  unavailable: ['环境或权限已变化，请重新核对。', 'The connection or access changed. Check again.'],
  changed: ['项目、智能体或对话已变化，请核对目标。', 'The project, agent or chat changed. Review the destination.'],
  stale: ['另一个窗口已更新这项任务，请核对最新队列。', 'Another window updated this task. Check the latest queue.'],
  earlier: ['请先处理这个环境中更早的任务。', 'Handle the earlier task for this environment first.'],
  invalid: ['请检查任务内容。', 'Check the task details.'],
  storage: ['无法更新本机队列。请检查浏览器存储后刷新。', 'Could not update this queue. Check browser storage and reload.'],
  receipt: ['没有收到完整回执，请先核对原环境里的对话。', 'The receipt is missing. Check the chat in the original environment first.'],
  full: ['本机最多保留 50 项待发任务，请先处理队列。', 'Handle queued tasks first. This browser holds up to 50 pending tasks.'],
};

type Outcome = string | { job: Pick<Job, 'id' | 'revision'>; message: string };

export function useQueue(owner: string, temporary: boolean) {
  const en = useLocale() === 'en';
  const [box] = useState(() => temporary ? tabOutbox(owner) : savedOutbox(owner));
  const [rows, setRows] = useState<Job[]>();
  const [issue, setIssue] = useState('');
  const [outcome, setNote] = useState<Outcome>('');
  // 同一标签页也可能收到本次提交的变更通知。仅在这项任务被再次修改时撤掉旧回执。
  const note = typeof outcome === 'string' ? outcome : rows?.some(row =>
    row.id === outcome.job.id && row.revision === outcome.job.revision) ? outcome.message : '';
  const [busy, setBusy] = useState(false);
  const gate = useRef(false);
  const epoch = useRef(0);
  const reload = useCallback(async () => {
    const version = ++epoch.current;
    try {
      const state = await box.read();
      if (version === epoch.current) setRows(state);
    } catch {
      if (version === epoch.current) setIssue(reasons.storage[en ? 1 : 0]);
    }
  }, [box, en]);
  useEffect(() => {
    void reload();
    const stop = onQueueChange(() => void reload());
    return () => { epoch.current++; stop(); };
  }, [reload]);

  const run = async (operation: () => Promise<Outcome>) => {
    if (gate.current) return;
    gate.current = true;
    setBusy(true);
    setIssue('');
    setNote('');
    try {
      setNote(await operation());
    } catch (error) {
      setIssue(error instanceof DispatchError ? reasons[error.code][en ? 1 : 0] :
        en ? 'Unable to confirm. Check the queue and the original chat before trying again.'
          : '暂时无法确认，请先检查队列和原环境的对话。');
    } finally {
      await reload();
      gate.current = false;
      setBusy(false);
    }
  };
  return { box, rows, busy, issue, note, run, reload, clearNote: () => setNote('') };
}

export type Queue = ReturnType<typeof useQueue>;
export type DirectoryData = Record<string, Catalog | 'error'>;

// 只在用户打开派活页面时读已授权的项目和账号。各环境独立呈现，不等待慢主机。
export function useCatalogs(list: readonly Target[]) {
  const [data, set] = useState<DirectoryData>({});
  const [revision, change] = useState(0);
  // 仅重读刚上线、重新配对或手动刷新的来源。B 的连接波动不关闭正在核对的 A。
  const active = useRef(new Map<string, { client: Target['client']; revision: number }>());
  useEffect(() => () => active.current.clear(), []);
  useEffect(() => {
    const keep = new Set<string>();
    const pending = active.current;
    const online = list.filter(item => item.status() === 'online');
    for (const item of online) {
      const previous = pending.get(item.key);
      if (previous?.client === item.client && previous.revision === revision) keep.add(item.key);
    }
    for (const key of pending.keys()) if (!keep.has(key)) pending.delete(key);
    set(old => Object.fromEntries(Object.entries(old).filter(([key]) => keep.has(key))));
    for (const item of online) {
      if (keep.has(item.key)) continue;
      const request = { client: item.client, revision };
      pending.set(item.key, request);
      const done = (result: Catalog | 'error') => {
        if (pending.get(item.key) === request && item.status() === 'online') set(old => ({ ...old, [item.key]: result }));
      };
      void readCatalog(item).then(done, () => done('error'));
    }
  }, [list, revision]);
  return { data, refresh: () => change(value => value + 1) };
}

export function alternatives(list: readonly Target[], data: DirectoryData, except: string) {
  return list.filter(item => {
    const info = data[item.key];
    return item.key !== except && item.status() === 'online' && info && info !== 'error' &&
      info.projects.length > 0 && info.agents.length > 0;
  });
}
