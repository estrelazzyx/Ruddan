import { Button } from '@marina/ui';
import { useLazyComponent } from '../../lib/useLazyComponent.ts';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { useSectionFocus } from '../../lib/section-focus.ts';
import { DeviceRoutes } from './DeviceRoutes.tsx';
import { EnvironmentGroup } from './EnvironmentGroup.tsx';
import { settingsMessages } from './messages.ts';
import { ProviderPaths } from './ProviderPaths.tsx';
import { ProviderInstances } from './ProviderInstances.tsx';
import { NetworkGroup } from './NetworkGroup.tsx';
import { TelemetryGroup } from './TelemetryGroup.tsx';
import { SidebarPreferences } from './sidebar/SidebarPreferences.tsx';
import { ReadingPreferences, DiffPreferences, TerminalPreferences } from './preferences/DisplayPreferences.tsx';
import { ChatPreferences } from './preferences/ChatPreferences.tsx';
import { ShortcutPreferences } from './preferences/ShortcutPreferences.tsx';
import { QuickPreferences, BrowserPreferences } from './preferences/LocalPreferences.tsx';
import { DevicesPreferences, HostPreferences, AboutPreferences } from './preferences/WorkspacePreferences.tsx';
import { SectionPanel } from '../../app/shell/SectionNav.tsx';
import { useLocation } from '../../lib/router.ts';
import { SettingsLoadNotice, useSettings } from './save.tsx';

const loadBots = () => import('./bots/BotSettings.tsx').then(module => module.default);

const loadTriggers = () => import('./triggers/TriggerSettings.tsx').then(module => module.default);

function IntegrationPanel({ triggers = false }: { triggers?: boolean }) {
  const en = useLocale() === 'en';
  const t = useT();
  const { Component, failed, retry } = useLazyComponent(triggers ? loadTriggers : loadBots);
  const name = triggers ? 'triggers' : 'bots';
  const title = triggers ? (en ? 'Scheduled tasks & webhooks' : '定时任务与 Webhook') : (en ? 'Chat bots' : '聊天机器人');
  const focus = useSectionFocus<HTMLHeadingElement>(name);
  const id = triggers ? 'trigger-title' : 'bot-title';
  return <section className="m-settings__group" aria-labelledby={id}>
    <h2 id={id} data-section={name} ref={focus} tabIndex={-1}>{title}</h2>
    {Component ? <Component /> : failed ? <div role="alert" className="m-error">
      {t(settingsMessages, 'loadFailed')} <Button onClick={retry}>{t(settingsMessages, 'retry')}</Button>
    </div> : <p role="status">{en ? 'Loading…' : '正在加载…'}</p>}
  </section>;
}

interface Panels {
  routes: boolean;
  programs: boolean;
  accounts: boolean;
  manage: boolean;
  bots: boolean;
  triggers: boolean;
  edit: boolean;
}

export function SettingsPanels({ routes, programs, accounts, manage, bots, triggers, edit }: Panels) {
  const { settings } = useSettings();
  return <>
    <SectionPanel name="appearance" defer><ReadingPreferences /></SectionPanel>
    <SectionPanel name="chat" defer><ChatPreferences /></SectionPanel>
    <SectionPanel name="diff" defer><DiffPreferences /></SectionPanel>
    <SectionPanel name="keys" defer><ShortcutPreferences /></SectionPanel>
    <SectionPanel name="find" defer><QuickPreferences /></SectionPanel>
    <SectionPanel name="browser" defer><BrowserPreferences /></SectionPanel>
    <SectionPanel name="terminal" defer><TerminalPreferences /></SectionPanel>
    <SectionPanel name="devices" dispose><DevicesPreferences manage={manage} /></SectionPanel>
    <SectionPanel name="sidebar" defer><SidebarPreferences /></SectionPanel>
    <SectionPanel name="hosts" dispose><HostPreferences edit={edit} /></SectionPanel>
    <SectionPanel name="about" dispose><AboutPreferences /></SectionPanel>
    {routes && <SectionPanel name="routes"><DeviceRoutes /></SectionPanel>}
    {programs && <SectionPanel name="providers" defer><ProviderPaths /></SectionPanel>}
    {accounts && <SectionPanel name="instances" defer><ProviderInstances /></SectionPanel>}
    {bots && <SectionPanel name="bots" dispose><IntegrationPanel /></SectionPanel>}
    {triggers && <SectionPanel name="triggers" dispose><IntegrationPanel triggers /></SectionPanel>}
    {edit && <>
      <SectionPanel name="environment"><EnvironmentGroup /></SectionPanel>
      <SectionPanel name="network" defer><NetworkGroup /></SectionPanel>
      <SectionPanel name="privacy"><TelemetryGroup /></SectionPanel>
      {!settings && <HostSettingsStatus />}
    </>}
  </>;
}

function HostSettingsStatus() {
  const { query } = useLocation();
  const en = useLocale() === 'en';
  const { error } = useSettings();
  if (!['network', 'environment', 'cleanup', 'privacy'].includes(query.get('section') ?? query.get('panel') ?? '')) return null;
  return error ? <SettingsLoadNotice /> : <p role="status">{en ? 'Loading host settings…' : '正在加载主机设置…'}</p>;
}
