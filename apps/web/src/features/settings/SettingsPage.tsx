/**
 * 设置页（FR-OPS-01）：设备级设置只存本机；环境级设置存在当前环境，连上来的设备看到同一份。
 * 各分组共用一份状态与保存流程（见 save.tsx）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useState, type JSX } from 'react';
import { Button } from '@marina/ui';
import { useTransport, useTransportStatus, useGuestIntent, useRemoteSession } from '../../app/transport.tsx';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { isHost } from '../onboarding/model.ts';
import { welcomeMessages } from '../onboarding/messages.ts';
import { Link, Redirect, useLocation } from '../../lib/router.ts';
import { environmentTarget } from '../../lib/environment-target.ts';
import { useLazyComponent } from '../../lib/useLazyComponent.ts';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { canManageTriggers } from './triggers/available.ts';
import { canManageBots } from './bots/available.ts';
import { DeviceGroup } from './DeviceGroup.tsx';
import { settingsMessages } from './messages.ts';
import { Icon } from '../../app/shell/Icon.tsx';
import { SectionNav, SectionPanel, useActiveSection } from '../../app/shell/SectionNav.tsx';
import { SettingsSaveProvider, useSettings } from './save.tsx';
import { canManagePaths } from './provider-path.ts';
import { canManageInstances } from './provider-instance.ts';
import { pathMessages } from './provider-path-messages.ts';
import { instanceMessages } from './instance-messages.ts';
import { RepeatSearch, SettingsFinder } from './preferences/SettingsFinder.tsx';
import { desktopBridge } from '../notifications/desktop.ts';
import { settingTargets, type MaybeSection } from './preferences/indexing.ts';
import './settings.css';
import './preferences/preferences.css';

const loadRules = () => import('./EnvironmentRules.tsx').then(module => module.EnvironmentRules);

// 断线时仍保留搜索、设备偏好和管理入口，联网读取表单不会令入口换位。
const loadPanels = () => import('./SettingsPanels.tsx').then(module => module.SettingsPanels);

function TargetedSettings({ env }: { env: string }) {
  const t = useT();
  const { Component, failed, retry } = useLazyComponent(loadRules);
  return <div className="m-page m-settings m-settings--rules m-manage">
    <Link className="m-jump-back" to="/settings"><Icon name="back" size={15} />{t(settingsMessages, 'batchBack')}</Link>
    <header className="m-page-head">
      <h1>{t(settingsMessages, env === 'all' ? 'batch' : 'batchOne')}</h1>
    </header>
    {Component ? <Component env={env} /> : failed ? <div role="alert" className="m-error">
      {t(settingsMessages, 'loadFailed')} <Button onClick={retry}>{t(settingsMessages, 'retry')}</Button>
    </div> : <p role="status">{t(settingsMessages, 'batchLoading')}</p>}
  </div>;
}

export default function SettingsPage(): JSX.Element {
  const { query } = useLocation();
  const env = environmentTarget(query);
  // 即使目标为空、重复、尚未连上，也不能启动当前环境的读写流程。
  if (env !== null) return <TargetedSettings key={env} env={env} />;
  if (query.get('section') === 'notices') return <Redirect to="/settings/notifications" />;
  return <SettingsSaveProvider><SettingsSections /></SettingsSaveProvider>;
}

function SettingsSections() {
  const [repeat, repeatSearch] = useState(0);
  const { Component, failed, retry } = useLazyComponent(loadPanels);
  const t = useT();
  const en = useLocale() === 'en';
  const transport = useTransport();
  const online = useTransportStatus() === 'online';
  const links = useInboxEnvironments();
  const { settings, error } = useSettings();
  const session = useRemoteSession();
  const guest = useGuestIntent();
  const programs = online && !session && canManagePaths(transport, guest);
  const accounts = online && !session && canManageInstances(transport, guest);
  const triggers = online && !session && !guest && canManageTriggers(transport);
  const bots = online && !session && !guest && canManageBots(transport);
  const routes = transport.session?.kind === 'device' && !!transport.deviceRoutes;
  const edit = transport.kind !== 'live' || transport.supports('settings.update');
  const manage = transport.kind !== 'live' || transport.supports('session.list');
  const notices = transport.kind !== 'live' || transport.supports('settings.get');
  const items: MaybeSection[] = [
    ['device', t(settingsMessages, 'deviceTitle')],
    ['appearance', en ? 'Appearance' : '外观'],
    ['chat', en ? 'Chat' : '聊天'],
    programs && ['providers', t(pathMessages, 'title')],
    accounts && ['instances', t(instanceMessages, 'title')],
    ['diff', en ? 'Diffs & PRs' : '差异与 PR'],
    ['keys', en ? 'Shortcuts' : '快捷键'],
    ['find', en ? 'Quick find' : '快找'],
    edit && ['environment', en ? 'Sessions' : '会话'],
    ['browser', en ? 'Browser' : '浏览器'],
    ['terminal', en ? 'Terminal' : '终端'],
    ['devices', en ? 'Devices' : '设备'],
    triggers && ['triggers', en ? 'Scheduled tasks' : '定时任务'],
    ['sidebar', en ? 'Projects' : '项目'],
    ['hosts', en ? 'Environments' : '环境'],
    routes && ['routes', en ? 'Connection routes' : '连接地址'],
    edit && ['network', t(settingsMessages, 'networkTitle')],
    bots && ['bots', en ? 'Chat bots' : '聊天机器人'],
    edit && ['privacy', t(settingsMessages, 'telemetryTitle')],
    ['about', en ? 'About' : '关于'],
  ];
  const related: [string, string, string][] = [];
  if (notices) related.push(['notices', en ? 'Notification settings' : '通知设置', '/settings/notifications']);
  if (manage) related.push(['pairing', en ? 'Pairing & sharing' : '设备配对与共享', '/settings/pairing']);
  if (links) related.push(['rules', en ? 'All environments' : '多环境设置', '/settings?env=all']);
  const entries = settingTargets(items, en, related, {
    agent: transport.supports('thread.create') && transport.supports('provider.adapters'),
    git: isHost(transport) && transport.supports('git.preferences'), host: edit, desktopAlerts: !!desktopBridge(),
  });
  return (
      <RepeatSearch.Provider value={repeat}><div className="m-page m-settings m-indexed">
        <header className="m-page-head">
          <h1>{t(settingsMessages, 'title')}</h1>
          <SettingsFinder entries={entries} ready={!!Component} onRepeat={() => repeatSearch(n => n + 1)} />
          {online && isHost(transport) && <Link to="/welcome">{t(welcomeMessages, 'name')}</Link>}
        </header>
        <SectionNav ready={!!settings} loading={!Component && !failed || edit && !settings && !error} items={items}
          groups={{ device: en ? 'Preferences' : '个人偏好', [edit ? 'environment' : 'browser']: en ? 'Workspace' : '工作区',
            devices: en ? 'Connections & projects' : '连接与项目',
            [bots ? 'bots' : edit ? 'privacy' : 'about']:
              en ? 'Services & support' : '服务与支持' }}
          related={related.map(([key, title, to]) => <Link key={key} to={to}
            title={key === 'rules' ? t(settingsMessages, 'batchRules') : undefined}>
            <Icon name={key === 'notices' ? 'bell' : key === 'rules' ? 'branch' : 'monitor'} size={16} />{title}<Icon name="right" size={14} />
          </Link>)}>
          <SectionPanel name="device"><DeviceGroup /></SectionPanel>
          {Component ? <Component {...{ routes, programs, accounts, manage, bots, triggers, edit }} /> :
            <PendingPanel failed={failed} retry={retry} />}
        </SectionNav>
      </div></RepeatSearch.Provider>
  );
}

function PendingPanel({ failed, retry }: { failed: boolean; retry: () => void }) {
  const active = useActiveSection();
  const en = useLocale() === 'en';
  if (!active || active === 'device') return null;
  return failed ? <div role="alert" className="m-error">
    {en ? 'Could not load settings.' : '设置暂时无法加载。'}
    <Button onClick={retry}>{en ? 'Retry' : '重试'}</Button>
  </div> : <p role="status">{en ? 'Loading…' : '正在加载…'}</p>;
}
