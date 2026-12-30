import { useEffect, useReducer, useState } from 'react';

/**
 * 按需请求组件。加载失败由当前界面提示并提供重试入口，避免刷新页面丢失未发送文字。
 * load 需在模块顶层声明，或通过 useCallback 保持稳定。
 */
export function useLazyComponent<T>(load: () => Promise<T>) {
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const [result, setResult] = useState<{
    load: typeof load; attempt: number; Component?: T; failed: boolean;
  }>();

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(load).then(
      Component => { if (active) setResult({ load, attempt, Component, failed: false }); },
      () => { if (active) setResult({ load, attempt, failed: true }); },
    );
    return () => { active = false; };
  }, [load, attempt]);

  const current = result?.load === load && result.attempt === attempt ? result : undefined;
  return { Component: current?.Component, failed: current?.failed ?? false, retry };
}
