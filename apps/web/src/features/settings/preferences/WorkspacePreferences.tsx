import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useInboxEnvironments } from '../../inbox/InboxEnvironments.tsx';
import { openHostManager } from '../../../lib/tools-history.ts';
import { isHost } from '../../onboarding/model.ts';
import { useTransportCall } from '../../threads/shared/hooks.ts';
import { PreferencesGroup } from './controls.tsx';

function DeviceList() {
  const en = useLocale() === 'en';
  const current = useTransportCall('session.list', {}, []);
  const devices = current.data?.devices.filter(d => d.state === 'active') ?? [];
  return <>
    <h3>{en ? 'Paired devices' : '已配对设备'}</h3>
    {current.loading ? <p role="status">{en ? 'Loading…' : '正在读取…'}</p>
      : current.error ? <button type="button" className="m-action-link" onClick={current.reload}>{en ? 'Retry' : '重试'}</button>
      : devices.length ? <ul className="m-prefs__facts">{devices.map(device => <li key={device.id}>
        <bdi>{device.name}</bdi><span>{device.lastSeenAt ? new Date(device.lastSeenAt).toLocaleString(en ? 'en' : 'zh-CN') :
          (en ? 'Never connected' : '尚未连接')}</span>
      </li>)}</ul> : <p className="m-form__hint">{en ? 'No paired devices.' : '还没有已配对的设备。'}</p>}
    <Link className="m-prefs__link" to="/settings/pairing">{en ? 'Pair a device or manage access' : '配对新设备或管理访问权限'}<Icon name="right" /></Link>
  </>;
}

export function DevicesPreferences({ manage }: { manage: boolean }) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const session = transport.session;
  return <PreferencesGroup name="devices" title={en ? 'Devices' : '设备'}>
    <h3>{en ? 'This device' : '当前设备'}</h3>
    <ul className="m-prefs__facts">
      <li>{en ? 'Connection' : '连接方式'}<span>{isHost(transport) ? (en ? 'Local' : '本机') :
        session?.kind === 'guest' ? (en ? 'Guest' : '访客') : (en ? 'Paired' : '配对连接')}</span></li>
      {session && <li>{en ? 'Session expires after inactivity at' : '无操作时会话将于以下时间到期'}<span>
        {new Date(session.idleExpiresAt).toLocaleString(en ? 'en' : 'zh-CN')}</span></li>}
      {session && <li>{en ? 'Terminal control' : '操作终端'}<span>{session.scopes.includes('terminal:operate') ?
        (en ? 'Allowed' : '已授权') : (en ? 'Unavailable' : '未授权')}</span></li>}
    </ul>
    {manage && <DeviceList />}
    {session?.kind === 'device' && transport.deviceRoutes &&
      <Link className="m-prefs__link" to="/settings?panel=routes">{en ? 'Connection routes' : '管理连接地址'}<Icon name="right" /></Link>}
  </PreferencesGroup>;
}

export function HostPreferences({ edit }: { edit: boolean }) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const links = useInboxEnvironments();
  const online = useTransportStatus() === 'online';
  const env = useTransportCall('env.status', {}, [], transport.supports('env.status'));
  const states = en ? { online: 'Online', connecting: 'Connecting', offline: 'Offline', revoked: 'Revoked', blocked: 'Blocked' } :
    { online: '在线', connecting: '连接中', offline: '离线', revoked: '已撤销', blocked: '连接受限' };
  return <PreferencesGroup name="hosts" title={en ? 'Environments' : '环境'}
    hint={en ? 'An environment runs your projects and agents. Pair another computer here to switch between them.'
      : '每个环境都有自己的项目和智能体。可在此管理当前连接及已配对的其他电脑。'}>
    <h3>{en ? 'Current environment' : '当前环境'}</h3>
    <ul className="m-prefs__facts">
      <li><bdi>{env.data?.name ?? (en ? 'Current host' : '当前主机')}</bdi><span>{online ? states.online : states.offline}</span></li>
    </ul>
    {edit && <Link className="m-prefs__link" to="/settings?panel=network">{en ? 'Remote access' : '远程访问'}<Icon name="right" /></Link>}
    {links && <>
      <h3>{en ? 'Other computers' : '其他电脑'}</h3>
      {!!links.hosts.length && <ul className="m-prefs__facts">{links.hosts.map(host => <li key={host.id}>
        <bdi>{host.name}</bdi><span>{states[host.state]}</span>
      </li>)}</ul>}
      <button type="button" className="m-prefs__link" onClick={() => openHostManager()}>
        {en ? 'Add or manage environments' : '添加与管理环境'}<Icon name="right" />
      </button>
      <Link className="m-prefs__link" to="/settings?env=all">{en ? 'Compare and edit rules' : '查看与批量修改环境规则'}<Icon name="right" /></Link>
    </>}
  </PreferencesGroup>;
}

export function AboutPreferences() {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const available = transport.supports('env.status');
  const env = useTransportCall('env.status', {}, [], available);
  return <PreferencesGroup name="about" title={en ? 'About' : '关于'}>
    <h3 className="m-prefs__brand" lang="en">Ruddan</h3>
    <p className="m-form__hint">{en ? 'A workspace for coding agents, conversations and code review.' : '智能体、对话与代码审查工作区'}</p>
    {available && <>
      {env.data ? <ul className="m-prefs__facts">
        <li>{en ? 'Host version' : '主机版本'}<span>{env.data.version}</span></li>
        <li>{en ? 'Protocol' : '协议版本'}<span>{env.data.protocol}</span></li>
      </ul> : env.error ? <button type="button" className="m-action-link" onClick={env.reload}>{en ? 'Retry' : '重新读取版本'}</button>
        : <p role="status">{en ? 'Loading…' : '正在读取版本…'}</p>}
      <Link className="m-prefs__link" to="/diagnostics">{en ? 'Usage & diagnostics' : '用量与诊断'}<Icon name="right" /></Link>
    </>}
    {isHost(transport) && <Link className="m-prefs__link" to="/welcome">{en ? 'Setup guide' : '使用向导'}<Icon name="right" /></Link>}
  </PreferencesGroup>;
}
