import { useEffect, useState } from 'react';
import { useTransport } from './transport.tsx';
import { useLocale } from '../lib/i18n/index.ts';

export function ConnectionStatus() {
  const transport = useTransport();
  const en = useLocale() === 'en';
  const [state, setState] = useState<'online' | 'offline' | 'reconnecting'>(transport.connectionState ?? 'reconnecting');
  const [detail, setDetail] = useState<string | null>(null);
  useEffect(() => transport.subscribe((event) => {
    if (event.type !== 'connection.health') return;
    setState(event.state); setDetail(event.detail);
  }), [transport]);
  if (transport.kind !== 'live') return <p className="m-connection">{en ? 'Demo data' : '演示数据'}</p>;
  const label = state === 'online' ? (transport.session?.kind === 'device'
      ? (en ? 'Remote · online' : '已连接远程主机')
      : (en ? 'Local · online' : '已连接本机服务'))
      : state === 'reconnecting' ? (en ? 'Connecting…' : '正在连接…')
      : (en ? 'Disconnected' : '连接已断开');
  return <p className="m-connection" data-state={state} role="status" title={detail || label}>
    {label}
  </p>;
}
