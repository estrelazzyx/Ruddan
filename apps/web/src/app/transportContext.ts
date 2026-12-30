/**
 * 传输的 React 上下文与取用它的钩子。
 *
 * 单独成一个文件，而且只以类型方式依赖 lib/transport.ts（运行时没有任何依赖）：
 * 契约、连接库改动触发热更新时，这个模块不会被重新求值，上下文的身份保持不变。
 * 否则上下文一换，树上已有的供给者就对不上新的钩子，整页会白。
 * 真正创建传输的供给者在 ./transport.tsx。
 *
 * 相对路径 import 一律带扩展名。
 */
import { createContext, useContext } from 'react';
import type { Transport } from '../lib/transport.ts';

export const TransportProviderContext = createContext<Transport | null>(null);

export function useTransport(): Transport {
  const transport = useContext(TransportProviderContext);
  if (!transport) throw new Error('useTransport() 必须在 <TransportProvider> 内使用');
  return transport;
}
