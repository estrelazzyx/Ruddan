import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../../app/shell/Icon.tsx';
import { Button } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { SessionPorts, TerminalRecord, Transport } from '../../../lib/transport.ts';
import { toTransportError, useTransportEvents } from '../shared/hooks.ts';
import { TerminalView } from './TerminalView.tsx';

// 只在此连接的内存里保留选择。再次打开仍由 terminal.list 核对会话是否存活。
const shellChoices = new WeakMap<Transport, Map<string, string>>();

export function UserTerminal({ threadId, label, archived }: { threadId: string; label: string; archived: boolean }) {
  const transport = useTransport();
  const en = useLocale() === 'en';
  const [sessions, setSessions] = useState<TerminalRecord[]>([]);
  const scope = JSON.stringify([transport.session?.id, threadId]);
  const [selected, setSelected] = useState(() => shellChoices.get(transport)?.get(scope) ?? '');
  const [ports, setPorts] = useState<SessionPorts | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const initialOpen = useRef(true);
  const [version, reload] = useState(0);
  const current = sessions.find(item => item.id === selected);
  const live = sessions.filter(item => item.endedAt === null);

  useEffect(() => {
    if (!current || current.endedAt !== null) return;
    const choices = shellChoices.get(transport) ?? new Map<string, string>();
    choices.delete(scope);
    choices.set(scope, current.id);
    if (choices.size > 64) choices.delete(choices.keys().next().value!);
    shellChoices.set(transport, choices);
  }, [transport, scope, current]);

  useTransportEvents(event => {
    if ((event.type === 'terminal.ended' && event.threadId === threadId) ||
        (event.type === 'connection.health' && event.state === 'online')) reload(v => v + 1);
  });

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const load = async () => {
      const { users } = await transport.call('terminal.list', { threadId });
      if (!alive) return;
      const items = users.map(item => item.record);
      let latest = items.findLast(item => item.endedAt === null);
      // 刷新或重连可能先于首个列表返回。只在首次打开面板时接回或创建一次。
      if (!latest && !archived && initialOpen.current) {
        const { terminal } = await transport.call('terminal.createUser', { threadId, reuse: true });
        if (!alive) return;
        latest = terminal;
        items.push(terminal);
      }
      initialOpen.current = false;
      setSessions(items);
      setSelected(id => items.some(item => item.id === id && item.endedAt === null) ? id : latest?.id ?? items.at(-1)?.id ?? '');
      setError('');
    };
    void load().catch(err => { if (alive) setError(toTransportError(err).message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [threadId, version, transport, archived]);

  const act = async (action: 'new' | 'ports' | 'end') => {
    if (busy) return;
    if (action === 'end' && !window.confirm(en ? 'End this shell and its running tasks?' : '结束这个 Shell 和其中运行的任务？')) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'new') {
        const { terminal } = await transport.call('terminal.createUser', { threadId });
        initialOpen.current = false;
        setSessions(items => [...items, terminal]);
        setSelected(terminal.id);
      } else if (action === 'ports') {
        setPorts(await transport.call('terminal.ports', { terminalId: selected }));
      } else {
        await transport.call('terminal.close', { terminalId: selected });
        reload(v => v + 1);
      }
    } catch (err) { setError(toTransportError(err).message); }
    finally { setBusy(false); }
  };

  return <div className="m-user-terminal">
    <div className="m-user-terminal__tools">
      {live.length > 0 && <select aria-label={en ? 'Shell sessions' : '终端会话'} value={selected} disabled={busy}
        onChange={e => { setSelected(e.target.value); setPorts(null); }}>
        {live.map(item => <option key={item.id} value={item.id}>{item.command[0]?.split('/').at(-1)} · PID {item.pid}</option>)}
      </select>}
      <Button size="sm" data-new-shell="" disabled={busy || archived || loading} onClick={() => void act('new')}
        title={en ? 'New shell' : '新建终端'} aria-label={en ? 'New shell' : '新建终端'}>
        <Icon name="plus" size={15} /><span>{en ? 'New shell' : '新建终端'}</span>
      </Button>
      {current?.endedAt === null && <>
        <Button size="sm" disabled={busy} onClick={() => void act('ports')} data-shell-ports=""
          title={en ? 'View ports' : '查看端口'} aria-label={en ? 'View ports' : '查看端口'}>
          <Icon name="globe" size={15} /><span>{en ? 'Ports' : '查看端口'}</span>
        </Button>
        <Button size="sm" variant="danger" disabled={busy} onClick={() => void act('end')} data-shell-stop=""
          title={en ? 'End shell' : '结束终端'} aria-label={en ? 'End shell' : '结束终端'}>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16"><rect x="3" y="3" width="10" height="10"
            fill="none" stroke="currentColor" strokeWidth="1.6" rx="1.5" /></svg><span>{en ? 'End shell' : '结束终端'}</span>
        </Button>
      </>}
      <Button size="sm" variant="ghost" data-refresh-shell="" disabled={busy} title={en ? 'Refresh' : '刷新'}
        aria-label={en ? 'Refresh' : '刷新'} onClick={() => reload(v => v + 1)}>
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
          strokeLinecap="round" strokeLinejoin="round"><path d="M20 11a8 8 0 1 0-1.8 6M20 5v6h-6"/></svg>
      </Button>
    </div>
    {error && <p role="alert">{error}</p>}
    {current && <small title={current.cwd} dir="rtl"><bdi dir="ltr">{current.cwd}</bdi></small>}
    {current?.endedAt === null ? <>
      <TerminalView key={current.id} threadId={threadId} terminalId={current.id} label={label} session="user" />
      <small>{en ? 'Closing this panel keeps the shell running.' : '收起面板后终端仍会运行。'}</small>
      {ports?.sessionId === selected && <div className="m-user-terminal__ports">
        {ports.unavailable || (ports.ports.length === 0 ? (en ? 'No listening TCP ports' : '当前没有监听中的 TCP 端口') :
          ports.ports.map(port => <div key={port.pid + ':' + port.url}>
            {port.processName} · <a href={port.url} target="_blank" rel="noopener noreferrer">{port.url}</a>
            {port.allInterfaces && (en ? ' · All interfaces' : ' · 监听所有网卡')}
          </div>))}
      </div>}
    </> : current ? <p role="status">{current.endReason === 'lost' ? (en ? 'Session lost' : '宿主已丢失此会话') :
      (en ? 'Shell ended' : '终端已结束') + (current.exitCode === null ? '' : ' · ' + current.exitCode)}</p> :
      !error && <p role="status">{loading && !archived ? (en ? 'Opening…' : '正在打开终端…') : (en ? 'No running shells' : '没有运行中的终端')}</p>}
  </div>;
}
