/**
 * 「当前环境」分组：新线程的默认运行模式（要二次确认，FR-PRM-02）、工作树的默认值与清理策略（FR-WS-03）、
 * 闲置回收（FR-THR-08）、保持主机唤醒（FR-ENV-04）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { Input, Switch } from '@marina/ui';
import { DEFAULT_WORKTREE_KEEP_DAYS } from '@marina/contracts';
import { useTransport, useTransportStatus } from '../../app/transport.tsx';
import { useSectionFocus } from '../../lib/section-focus.ts';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { TransportError, type EnvironmentSettings, type KeepAwakeState, type PermissionMode, type WorktreeCleanup } from '../../lib/transport.ts';
import { useTransportCall } from '../threads/shared/hooks.ts';
import { MODE_HINT_KEY, MODE_LABEL_KEY } from '../threads/shared/components.tsx';
import { sharedMessages } from '../threads/shared/messages.ts';
import { FailureNotice, SettingRow, rowSelectProps } from './Row.tsx';
import { settingsMessages } from './messages.ts';
import { useSettings, type SettingChange } from './save.tsx';
import { IDLE_CHOICES } from './idle-choices.ts';

const MODES: readonly PermissionMode[] = ['supervised', 'autoAcceptEdits', 'auto', 'fullAccess'];
const CLEANUP_LABEL: Record<WorktreeCleanup, 'cleanupAsk' | 'cleanupAutoOnMerge' | 'cleanupKeepDays'> = {
  ask: 'cleanupAsk',
  autoOnMerge: 'cleanupAutoOnMerge',
  keepDays: 'cleanupKeepDays',
};
const CLEANUP_HINT: Record<WorktreeCleanup, 'cleanupAskHint' | 'cleanupAutoHint' | 'cleanupKeepHint'> = {
  ask: 'cleanupAskHint',
  autoOnMerge: 'cleanupAutoHint',
  keepDays: 'cleanupKeepHint',
};

const POWER_LABEL = {
  off: 'powerOff', checking: 'powerChecking', acOnly: 'powerAutomatic', active: 'powerActive',
  battery: 'powerBattery', unknownPower: 'powerUnknown', unavailable: 'powerFailed', unsupported: 'powerUnsupported',
} as const satisfies Record<KeepAwakeState, string>;

export function EnvironmentGroup(): JSX.Element | null {
  const t = useT();
  const heading = useId();
  const en = useLocale() === 'en';
  const focus = useSectionFocus<HTMLHeadingElement>('environment');
  const cleanupFocus = useSectionFocus<HTMLSelectElement>('cleanup');
  const api = useSettings();
  const current = api.settings;
  const enabled = current?.keepAwake === true;
  const env = useTransportCall('env.status', {}, [enabled]);
  const live = useTransport().kind === 'live';
  const online = useTransportStatus() === 'online';
  const power = env.data?.keepAwakeState;
  const powerLabel = !live ? 'powerDemo' : !online || env.error ? 'powerOffline' :
    env.loading ? 'powerChecking' : power && POWER_LABEL[power] || 'powerMissing';
  const refresh = env.reload;
  useEffect(() => {
    if (!enabled || !live || !online || power === 'unsupported') return;
    const update = (): void => { if (document.visibilityState === 'visible') refresh(); };
    const timer = window.setInterval(update, power === 'checking' ? 1200 : 10_000);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [enabled, live, online, power, refresh]);
  const [failure, setFailure] = useState<TransportError | null>(null);

  const save = async (patch: Partial<EnvironmentSettings>, change?: SettingChange): Promise<void> => {
    setFailure(null);
    const issue = await api.save(patch, change);
    if (issue) setFailure(issue);
  };

  if (!current) return null;
  const disabled = api.busy;
  const minutes = current.idleReclaimMs === null ? 0 : Math.round(current.idleReclaimMs / 60_000);
  const idleChoices = [...new Set([...IDLE_CHOICES, minutes])].filter(Boolean).sort((a, b) => a - b);
  const keepDays = current.keepDays ?? DEFAULT_WORKTREE_KEEP_DAYS;


  return (
    <section className="m-settings__group" aria-labelledby={heading} aria-busy={disabled}>
      <h2 data-section="environment" ref={focus} tabIndex={-1} id={heading}>{en ? 'Sessions' : '会话'}</h2>
      {env.data ? <p className="m-form__hint">{t(settingsMessages, 'envHint', { name: env.data.name })}</p> : null}

      <SettingRow setting="defaultMode" label={t(settingsMessages, 'defaultMode')} hint={t(sharedMessages, MODE_HINT_KEY[current.defaultMode])}>
        {(id) => (
          <select
            className="m-select"
            {...rowSelectProps(id, true)}
            disabled={disabled}
            value={current.defaultMode}
            onChange={(event) => {
              const mode = event.target.value as PermissionMode;
              void save({ defaultMode: mode }, {
                title: t(settingsMessages, 'modeConfirmTitle'),
                body: t(settingsMessages, 'modeConfirmBody', { mode: t(sharedMessages, MODE_LABEL_KEY[mode]) }),
                onFailure: setFailure,
              });
            }}
          >
            {MODES.map((mode) => (
              <option key={mode} value={mode}>
                {t(sharedMessages, MODE_LABEL_KEY[mode])}
              </option>
            ))}
          </select>
        )}
      </SettingRow>

      <div data-setting="worktree">
        <Switch
          checked={current.newThreadsUseWorktree}
          onChange={(checked) => void save({ newThreadsUseWorktree: checked })}
          disabled={disabled}
          label={t(settingsMessages, 'worktreeDefault')}
          description={t(settingsMessages, 'worktreeDefaultHint')}
        />
      </div>

      <SettingRow setting="cleanup" label={t(settingsMessages, 'worktreeCleanup')} hint={t(settingsMessages, CLEANUP_HINT[current.worktreeCleanup])}>
        {(id) => (
          <select
            className="m-select"
            {...rowSelectProps(id, true)}
            disabled={disabled}
            ref={cleanupFocus}
            value={current.worktreeCleanup}
            onChange={(event) => {
              const mode = event.target.value as WorktreeCleanup;
              void save(mode === 'keepDays' ? { worktreeCleanup: mode, keepDays } : { worktreeCleanup: mode });
            }}
          >
            {(Object.keys(CLEANUP_LABEL) as WorktreeCleanup[]).map((mode) => (
              <option key={mode} value={mode}>
                {t(settingsMessages, CLEANUP_LABEL[mode])}
              </option>
            ))}
          </select>
        )}
      </SettingRow>

      {current.worktreeCleanup === 'keepDays' ? (
        <SettingRow label={t(settingsMessages, 'keepDays')} hint={t(settingsMessages, 'keepDaysHint')}>
          {(id) => (
            <KeepDaysInput
              id={id}
              describedBy={`${id}-hint`}
              value={keepDays}
              disabled={disabled}
              onSave={(days) => save({ keepDays: days })}
              onInvalid={() => setFailure(new TransportError('invalid_params', t(settingsMessages, 'keepDaysInvalid')))}
            />
          )}
        </SettingRow>
      ) : null}

      <SettingRow setting="idle" label={t(settingsMessages, 'idleReclaim')} hint={t(settingsMessages, 'idleHint')}>
        {(id) => (
          <select
            className="m-select"
            {...rowSelectProps(id, true)}
            disabled={disabled}
            value={minutes}
            onChange={(event) => {
              const picked = Number(event.target.value);
              void save({ idleReclaimMs: picked === 0 ? null : picked * 60_000 });
            }}
          >
            {idleChoices.map((value) => (
              <option key={value} value={value}>
                {t(settingsMessages, 'idleMinutes', { minutes: value })}
              </option>
            ))}
            <option value={0}>{t(settingsMessages, 'idleNever')}</option>
          </select>
        )}
      </SettingRow>

      <div data-setting="awake">
        <Switch
          checked={current.keepAwake}
          onChange={(checked) => void save({ keepAwake: checked })}
          disabled={disabled}
          label={t(settingsMessages, 'keepAwake')}
          description={t(settingsMessages, 'keepAwakeHint')}
        />
      </div>
      {enabled && <p className="m-form__hint" role="status" data-power-state={powerLabel}>
        {t(settingsMessages, powerLabel)}
      </p>}
      <p className="m-form__hint">{t(settingsMessages, 'keepAwakeNote')}</p>

      <FailureNotice error={failure} label={t(settingsMessages, 'saveFailed')} />
    </section>
  );
}

/**
 * “保留天数”：先改在输入框里，回车或者离开输入框时才保存，不是每敲一个数字就发一次。
 * 回车时输入框不一定还带着焦点，所以两处都会提交；同一次修改只提交一次。
 */
function KeepDaysInput(props: {
  id: string;
  describedBy: string;
  value: number;
  disabled: boolean;
  onSave: (days: number) => Promise<void>;
  onInvalid: () => void;
}): JSX.Element {
  const [draft, setDraft] = useState('');
  const latest = useRef('');
  const edit = (value: string): void => {
    latest.current = value;
    setDraft(value);
  };
  const commit = (value: string): void => {
    if (latest.current === '') return;
    edit('');
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) props.onInvalid();
    else if (parsed !== props.value) void props.onSave(parsed);
  };
  return (
    <Input
      id={props.id}
      type="number"
      inputMode="numeric"
      min={1}
      max={365}
      step={1}
      className="m-set-row__number"
      aria-describedby={props.describedBy}
      disabled={props.disabled}
      value={draft === '' ? String(props.value) : draft}
      onChange={(event) => edit(event.target.value)}
      onBlur={(event) => commit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        commit(event.currentTarget.value);
        event.currentTarget.blur();
      }}
    />
  );
}
