/**
 * 设置页共用的一份状态（FR-OPS-01）：环境级设置从 settings.get 取、经 settings.update 改，各分组都从这里读写。
 * 改默认运行模式或网络访问时服务端要求二次确认（FR-PRM-02、FR-ENV-05）：这里弹出对话框说明改的是什么，
 * 人点了确认才带着凭据重发；关掉对话框就什么都不改。
 *
 * 相对路径 import 一律带扩展名。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import { Button, Dialog, useToast } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import { useT } from '../../lib/i18n/index.ts';
import { TransportError, type ConfirmationRequired, type EnvironmentSettings, type EnvironmentSettingsPatch, type TelemetrySwitch } from '../../lib/transport.ts';
import { toTransportError } from '../threads/shared/hooks.ts';
import { settingsMessages } from './messages.ts';

/**
 * 需要二次确认的改动在对话框里怎么说。onSaved 在人确认、服务端也真的改了之后调用；
 * onFailure 把“确认之后仍然没保存成功”的原因交回发起它的分组。
 */
export interface SettingChange {
  title: string;
  body: string;
  onSaved?: () => void;
  onFailure?: (error: TransportError) => void;
}

export interface SettingsApi {
  /** 服务端给的那一份；没加载出来时为 null。 */
  settings: EnvironmentSettings | null;
  /** 没加载出来的原因。 */
  error: TransportError | null;
  /** 有操作正在保存。各分组据此禁用控件，免得两处改动交叉覆盖。 */
  busy: boolean;
  /** 保存一份补丁；返回没保存成功的原因，保存成功或者正在等人确认时返回 null。需要确认的改动在确认之后才生效。 */
  save: (patch: EnvironmentSettingsPatch, change?: SettingChange) => Promise<TransportError | null>;
  chooseTelemetry: (item: TelemetrySwitch, enabled: boolean) => Promise<TransportError | null>;
  reload: () => void;
}

const SettingsContext = createContext<SettingsApi | null>(null);

export function useSettings(): SettingsApi {
  const value = useContext(SettingsContext);
  if (!value) throw new Error('useSettings 只能在 SettingsSaveProvider 里用');
  return value;
}

/** 环境级设置没加载出来时的一条提示，带重试；加载出来了就什么都不显示。 */
export function SettingsLoadNotice(): JSX.Element | null {
  const t = useT();
  const api = useSettings();
  if (api.settings !== null || api.error === null) return null;
  return (
    <div className="m-error" role="alert">
      <span>{t(settingsMessages, 'loadFailed')}</span>
      <p className="m-error__detail">{api.error.message}</p>
      <Button onClick={api.reload}>{t(settingsMessages, 'retry')}</Button>
    </div>
  );
}

interface Pending {
  patch: EnvironmentSettingsPatch;
  token: string;
  change: SettingChange | null;
  /** 服务端给的一句话说明；分组没有给出更具体的说明时用它。 */
  summary: string | null;
}

export function SettingsSaveProvider(props: { children: ReactNode }): JSX.Element {
  const t = useT();
  const transport = useTransport();
  const { toast } = useToast();
  const [settings, setSettings] = useState<EnvironmentSettings | null>(null);
  const [error, setError] = useState<TransportError | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  // 保存成功之后，之前发出去的取数就不要再覆盖这一份了。
  const savedCount = useRef(0);

  const load = useCallback(async () => {
    const started = savedCount.current;
    try {
      const result = await transport.call('settings.get', {});
      if (started !== savedCount.current) return;
      setSettings(result.settings);
      setError(null);
    } catch (failure) {
      if (started !== savedCount.current) return;
      setError(toTransportError(failure));
    }
  }, [transport]);

  useEffect(() => {
    void load();
  }, [load]);
  // 重新连上、或者从别的窗口回到这一页时重新取：环境级设置别的设备也能改。
  useEffect(() => transport.subscribe((event) => {
    if (event.type === 'connection.health' && event.state === 'online') void load();
  }), [transport, load]);
  useEffect(() => {
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [load]);

  const save = useCallback<SettingsApi['save']>(async (patch, change) => {
    setBusy(true);
    try {
      const result = await transport.call('settings.update', { patch });
      savedCount.current += 1;
      setSettings(result.settings);
      return null;
    } catch (failure) {
      const issue = toTransportError(failure);
      const info = issue.data as ConfirmationRequired | undefined;
      if (issue.code !== 'confirmation_required' || !info?.confirmToken) return issue;
      setPending({ patch, token: info.confirmToken, change: change ?? null, summary: info.summary ?? null });
      return null;
    } finally {
      setBusy(false);
    }
  }, [transport]);

  const confirm = async (): Promise<void> => {
    const target = pending;
    setPending(null);
    if (!target) return;
    setBusy(true);
    try {
      const result = await transport.call('settings.update', { patch: target.patch, confirmToken: target.token });
      savedCount.current += 1;
      setSettings(result.settings);
      toast({ title: t(settingsMessages, 'saved'), tone: 'success' });
      target.change?.onSaved?.();
    } catch (failure) {
      const issue = toTransportError(failure);
      if (target.change?.onFailure) target.change.onFailure(issue);
      else setError(issue);
    } finally {
      setBusy(false);
    }
  };

  // 只提交当前点击的一项。旧窗口里的其他开关不能覆盖另一窗口刚刚撤销的选择。
  const chooseTelemetry = useCallback<SettingsApi['chooseTelemetry']>(async (item, enabled) => {
    setBusy(true);
    try {
      const result = await transport.call('telemetry.configure', { item, enabled });
      savedCount.current += 1;
      setSettings(result.settings);
      setError(null);
      return null;
    } catch (failure) { return toTransportError(failure); }
    finally { setBusy(false); }
  }, [transport]);

  const value = useMemo<SettingsApi>(
    () => ({ settings, error, busy, save, chooseTelemetry, reload: () => void load() }),
    [settings, error, busy, save, chooseTelemetry, load],
  );

  return (
    <SettingsContext.Provider value={value}>
      {props.children}
      <Dialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title={pending?.change?.title ?? t(settingsMessages, 'confirmTitle')}
        footer={
          <>
            <Button onClick={() => setPending(null)}>{t(settingsMessages, 'cancel')}</Button>
            <Button variant="primary" loading={busy} onClick={() => void confirm()}>
              {t(settingsMessages, 'confirm')}
            </Button>
          </>
        }
      >
        <p>{pending?.change?.body ?? pending?.summary}</p>
      </Dialog>
    </SettingsContext.Provider>
  );
}
