import { Fragment, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AgentMark, Icon } from '../../../app/shell/Icon.tsx';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransportCall } from '../shared/hooks.ts';
import { modelSources } from './sources.ts';
import { driverName, effortName, modelName, type ModelChoice, type ModelSource } from './choice.ts';
import { listModels, readStars, rowKey, sourceKey, type ModelRow } from './catalog.ts';
import type { PickerProps } from './ModelButton.tsx';
import './ModelPicker.css';

function useSources(current: ModelSource, variant: PickerProps['variant'], prepared?: ModelSource[]) {
  const client = useTransport();
  const en = useLocale() === 'en';
  const multiple = variant !== 'turn' && !prepared;
  const host = 'environmentId' in client ? String(client.environmentId) : '';
  const identity = [host, client.session?.id];
  const adapters = useTransportCall('provider.adapters', {}, identity, multiple && client.supports('provider.adapters'));
  const profiles = useTransportCall('provider.instances', {}, identity, multiple && client.supports('provider.instances'));
  const sources = prepared ?? (multiple && !adapters.data ? [current]
    : modelSources(adapters.data?.adapters ?? [], profiles.data?.instances ?? [], current, variant, en));
  return {
    sources, storage: 'marina.models.v1.' + JSON.stringify(identity),
    error: adapters.error || profiles.error,
    retry: () => { adapters.reload(); profiles.reload(); },
  };
}

function useAnchoredDialog(anchor: HTMLButtonElement) {
  const panel = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const dialog = panel.current!;
    const viewport = window.visualViewport;
    const place = () => {
      const gap = 8;
      const vw = viewport?.width ?? window.innerWidth;
      const vh = viewport?.height ?? window.innerHeight;
      const x = viewport?.offsetLeft ?? 0;
      const y = viewport?.offsetTop ?? 0;
      const r = anchor.getBoundingClientRect();
      const phone = vw < 620;
      const w = Math.min(vw - 2 * gap, phone ? 470 : 462);
      // 位于页面中部的输入框上下都有空间时，缩短可滚动列表，避免菜单压住模型按钮。
      const above = r.top - y - 2 * gap;
      const below = vh - (r.bottom - y) - 2 * gap;
      const room = Math.max(above, below);
      const h = Math.min(vh - 2 * gap, phone ? 422 : room >= 230 ? Math.min(374, room) : 374);
      const left = phone ? (vw - w) / 2 : Math.min(vw - w - gap, Math.max(gap, r.right - w - x));
      const position = above >= h ? r.top - y - h - gap : r.bottom - y + gap;
      const top = phone ? vh - h - gap : Math.max(gap, Math.min(vh - gap - h, position));
      Object.assign(dialog.style, { top: (y + top) + 'px', left: (x + left) + 'px', width: w + 'px', height: h + 'px' });
    };
    place();
    dialog.showModal();
    if (window.matchMedia('(pointer: fine)').matches) search.current?.focus({ preventScroll: true });
    window.addEventListener('resize', place);
    const layout = new ResizeObserver(place);
    layout.observe(anchor.closest('.m-start, .m-sheet, .m-thread__conversation') ?? anchor);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    return () => {
      window.removeEventListener('resize', place);
      layout.disconnect();
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
      dialog.close();
      if (anchor.isConnected) anchor.focus({ preventScroll: true });
    };
  }, [anchor]);
  return { panel, search };
}

export default function ModelPicker({ value, current, reported, variant, anchor, onClose, onPick, onHistory, sources: prepared }: PickerProps) {
  const en = useLocale() === 'en';
  const uid = useId();
  const { panel, search } = useAnchoredDialog(anchor);
  const { sources, storage, error, retry } = useSources(current, variant, prepared);
  const [stars, setStars] = useState(() => readStars(storage));
  const [tab, setTab] = useState(value.driverId);
  const [profiles, setProfiles] = useState(() => new Map([[value.driverId, sourceKey(value)]]));
  const profile = profiles.get(tab);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<string | null>(null);
  const [detail, setDetail] = useState<ModelRow | null>(null);
  const [help, setHelp] = useState(false);
  const [level, setLevel] = useState(0);
  const drivers = Array.from(new Set(sources.map(s => s.driverId)));
  const configs = sources.filter(s => s.driverId === tab);
  // 每个智能体记住本次选择的账号，账号消失后要求用户重选。
  const selected = profile ? configs.find(s => sourceKey(s) === profile) : configs[0];
  const favorites = tab === '*';
  const starred = (row: ModelRow) => stars.some(item => rowKey(item) === row.key);
  const choices = favorites ? sources : selected ? [selected] : [];
  const rows = choices.flatMap(source => listModels(source, value, stars, en, query)).filter(row =>
    (!favorites || starred(row)) && (variant !== 'turn' ||
      (row.source.capabilities.supportsTurnModel ? row.model || !value.model : row.model === value.model)));
  const currentKey = rowKey(value);
  const visible = rows.find(r => r.key === active) ?? (!query.trim() && rows.find(r => r.key === currentKey) || rows[0]);
  const index = visible ? rows.indexOf(visible) : -1;
  const focus = () => {
    if (window.matchMedia('(pointer: fine)').matches) search.current?.focus({ preventScroll: true });
  };
  const toggleStar = (row: ModelRow) => {
    const { driverId, instanceId, model } = row;
    const next = starred(row) ? stars.filter(x => rowKey(x) !== row.key) : [{ driverId, instanceId, model }, ...stars].slice(0, 100);
    setStars(next);
    try { localStorage.setItem(storage, JSON.stringify(next)); } catch { /* 只在本次菜单中生效。 */ }
  };
  const pick = (row: ModelRow, effort = row.effort) => {
    const { driverId, instanceId, model } = row;
    onClose();
    onPick({ driverId, instanceId, model, ...(effort ? { effort } : {}) }, row.source);
  };
  const showLevels = (row: ModelRow) => {
    // 空档仅在选择页表示恢复默认，外部模型标识和收藏不包含这个占位值。
    const levels = row.driverId === 'claude' ? ['', ...row.levels] : row.levels;
    setDetail({ ...row, levels });
    setActive(row.key);
    setLevel(Math.max(0, levels.indexOf(row.effort ?? '')));
  };
  const back = () => { setHelp(false); setDetail(null); requestAnimationFrame(focus); };
  const activate = (driver: string) => {
    setTab(driver);
    setHelp(false);
    setDetail(null);
    setActive(null);
    setQuery('');
    requestAnimationFrame(focus);
  };
  const keyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const key = event.key;
    const count = detail?.levels.length ?? rows.length;
    if (key === 'Escape') {
      event.preventDefault();
      if (help || detail) back(); else onClose();
    } else if (key === 'ArrowLeft' && (detail || help)) { event.preventDefault(); back(); }
    else if (help) return;
    else if (event.target instanceof HTMLSelectElement) return;
    else if (count && (key === 'ArrowDown' || key === 'ArrowUp')) {
      event.preventDefault();
      const next = ((detail ? level : index) + (key === 'ArrowDown' ? 1 : -1) + count) % count;
      if (detail) setLevel(next);
      else { setActive(rows[next]!.key); focus(); }
    } else if (key === 'ArrowRight' && !detail && visible?.levels.length && !query) {
      event.preventDefault(); showLevels(visible);
    } else if (key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      if (detail) pick(detail, detail.levels[level]); else if (visible) pick(visible);
    }
  };
  useLayoutEffect(() => {
    const item = document.getElementById(uid + '-' + (detail ? 'level-' + level : index));
    item?.scrollIntoView({ block: 'nearest' });
    if (detail) item?.focus({ preventScroll: true });
  }, [uid, index, detail, level, tab, profile, query, help]);
  const label = en ? 'Select model' : '选择模型';
  const reasoning = en ? 'Reasoning effort' : '推理强度';
  const saved = en ? 'Favorites' : '收藏';
  const guide = en ? 'Models and sign-in' : '模型与登录说明';
  const subtitle = (s: ModelSource) => s.instanceId ? s.label : driverName(s.driverId, en);
  const groups = en ? { version: 'Specific versions', alias: 'Auto · follows Claude Code', saved: 'Other models' }
    : { version: '指定版本', alias: '自动跟随 Claude Code', saved: '其他模型' };
  return <dialog ref={panel} className="m-picker" aria-label={label} data-model-menu=""
    onCancel={e => { e.preventDefault(); if (help || detail) back(); else onClose(); }}
    onKeyDown={keyDown} onClick={e => {
      e.stopPropagation();
      if (e.target !== e.currentTarget) return;
      const box = e.currentTarget.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) onClose();
    }}>
    <aside className="m-picker__rail" aria-label={en ? 'Agent' : '智能体'}>
      <button type="button" aria-label={saved} title={saved} aria-pressed={!help && favorites} onClick={() => activate('*')} data-model-tab="favorites">
        <Icon name="star" filled={favorites} size={18} /><span>{saved}</span>
      </button>
      {drivers.map(id => <button type="button" key={id} title={driverName(id, en)} aria-label={driverName(id, en)}
        aria-pressed={!help && id === tab} data-model-tab={id} onClick={() => activate(id)}>
        <AgentMark id={id} size={19} /><span className="m-picker__full">{driverName(id, en)}</span>
        <span className="m-picker__short">{id === 'claude' ? 'Claude' : id === 'opencode' ? 'OpenCode' : driverName(id, en)}</span>
      </button>)}
      <button type="button" title={guide} aria-label={guide} aria-pressed={help} data-model-help=""
        onClick={() => { if (help) back(); else { setDetail(null); setHelp(true); } }}><Icon name="help" size={17} /><span>{en ? 'Sign-in help' : '登录帮助'}</span></button>
    </aside>
    <div className="m-picker__main">
      {help ? <>
        <div className="m-picker__bar">
          <button type="button" className="m-icon-button" aria-label={en ? 'Back' : '返回'} onClick={back}><Icon name="back" /></button>
          <strong>{guide}</strong>
          <button type="button" className="m-icon-button" aria-label={en ? 'Close' : '关闭'} onClick={onClose}><Icon name="close" /></button>
        </div>
        <section className="m-picker__items m-picker__help" aria-label={guide} tabIndex={0}>
          <h3>{en ? 'Available models' : '哪些模型能用？'}</h3>
          <p>{en ? 'Suggestions are local. Availability depends on the installed app and your account. Choose the default to use the app’s own model.'
            : '这里显示本地候选。实际可用的模型由主机上的程序版本和账号决定。选“默认”可沿用程序配置。'}</p>
          {tab === 'claude' && <p>{en
            ? 'Choose a version to send its exact ID. An alias follows the host’s Claude Code settings. Opus and Sonnet 5.6 require Claude Code 2.1.354 or newer.'
            : '指定版本会使用完整模型 ID。自动跟随时，由主机的 Claude Code 决定版本。Opus 和 Sonnet 5.6 需要 Claude Code 2.1.354 或更新版本。'}</p>}
          <h3>{en ? 'Sign in on the host' : '如何登录？'}</h3>
          <p>{en ? 'On the host, sign in through the agent’s official app. Do not enter passwords or tokens in Ruddan.'
            : '请在运行智能体的主机上打开官方程序完成登录。请勿在 Ruddan 中输入密码或令牌。'}</p>
          <p>{en ? 'For a separate profile, open Settings → Agent accounts on the host and view its sign-in command.'
            : '使用独立账号时，请在主机的“设置 → 智能体账号”中找到对应账号，查看登录命令。'}</p>
        </section>
      </> : detail ? <>
        <div className="m-picker__bar">
          <button type="button" className="m-icon-button" aria-label={en ? 'Back' : '返回'} onClick={back}><Icon name="back" /></button>
          <strong>{detail.name}</strong>
          <button type="button" className="m-icon-button" aria-label={en ? 'Close' : '关闭'} onClick={onClose}><Icon name="close" /></button>
        </div>
        <div className="m-picker__items">
          <p>{detail.driverId === 'claude' ? 'Claude' : 'Codex'} · {reasoning}</p>
          {detail.levels.map((item, i) => <button type="button" key={item} className="m-picker__level" data-effort={item || 'default'}
            id={uid + '-level-' + i} aria-pressed={(detail.effort ?? '') === item} onClick={() => pick(detail, item)}>
            {item ? effortName(item, en, detail.driverId) : (en ? 'Claude Code default' : '跟随 Claude Code 默认')}
            {item && !en && <small>{effortName(item, true)}</small>}
            {(detail.effort ?? '') === item && <Icon name="check" size={15} />}
          </button>)}
          {detail.driverId === 'claude' && <p>{en ? 'Applies from the next message. Your account may limit the level.'
            : '从下一条消息起沿用，实际档位受账号设置限制。'}</p>}
        </div>
      </> : <>
        <div className="m-picker__bar">
          <Icon name="search" size={16} />
          <input type="search" aria-label={en ? 'Find a model' : '搜索模型'} placeholder={favorites || !selected?.capabilities.supportsModelSelection
            ? (en ? 'Find a model…' : '搜索模型…') : (en ? 'Model name or ID…' : '搜索模型或输入 ID…')}
            ref={search} value={query} autoComplete="off" maxLength={200} spellCheck={false}
            aria-controls={uid + '-list'} aria-activedescendant={visible ? uid + '-' + index : undefined}
            onChange={e => { setQuery(e.target.value); setActive(null); }} />
          <button type="button" className="m-icon-button" aria-label={en ? 'Close' : '关闭'} onClick={onClose}><Icon name="close" size={15} /></button>
        </div>
        {(configs.length > 1 || (!selected && configs.length > 0)) && <label className="m-picker__account">
          <span>{en ? 'Account' : '账号'}</span>
          <select className="m-picker__config" value={selected ? sourceKey(selected) : ''}
          aria-label={en ? 'Agent account' : '智能体账号'} onChange={e => { setProfiles(new Map(profiles).set(tab, e.target.value)); setActive(null); }}>
          {!selected && <option disabled value="">{en ? 'Select a profile' : '请重新选择账号配置'}</option>}
          {configs.map(s => <option key={sourceKey(s)} value={sourceKey(s)} data-instance={s.instanceId ?? ''}>{s.instanceId ? s.label : (en ? 'App default' : '沿用程序登录')}</option>)}
        </select></label>}
        {reported && selected?.driverId === 'claude' && current.instanceId === selected.instanceId && !query &&
          <p className="m-picker__last" data-last-turn="" title={reported}>
            {en ? 'Last turn · ' : '上轮实际使用 · '}{modelName(reported).replace(/^Claude /, '')}
          </p>}
        <div className="m-picker__items" id={uid + '-list'} role="group" aria-label={label}>
          {rows.length === 0 && <p className="m-picker__empty">{favorites && !stars.length
            ? en ? 'Click the star beside a model to save it here.' : '点击模型旁的星标，将常用模型收藏到这里。'
            : en ? 'No matching models' : '没有匹配的模型'}</p>}
          {rows.map((row, i) => {
            const isStar = starred(row);
            const starLabel = isStar ? (en ? 'Unfavorite' : '取消收藏') : (en ? 'Favorite' : '收藏');
            const group = !favorites && !query.trim() && row.group && rows[i - 1]?.group !== row.group ? row.group : null;
            return <Fragment key={row.key}>
              {group && <h3 className="m-picker__group">{groups[group]}</h3>}
              <div className="m-picker__item" data-active={i === index} data-model-kind={row.custom ? 'custom' : row.group}
              onPointerMove={e => { if (e.pointerType === 'mouse' && i !== index) setActive(row.key); }}>
              <button type="button" data-model-id={row.model ?? ''} id={uid + '-' + i} className="m-picker__pick"
                aria-pressed={currentKey === row.key} title={row.model ?? row.name} onClick={() => pick(row)}>
                <span className="m-picker__tick">{currentKey === row.key && <Icon name="check" size={15} />}</span>
                <span className="m-picker__identity">
                  <span>{row.custom && <small>{en ? 'Use ID · ' : '使用 ID · '}</small>}
                    {!favorites && row.driverId === 'claude' && row.model && row.name.startsWith('Claude ')
                      ? <><span className="m-picker__brand">Claude </span>{row.name.slice(7)}</> : row.name}</span>
                  {favorites ? <small>{subtitle(row.source)}</small>
                    : row.group === 'version' ? <small dir="ltr">{row.model}</small>
                    : row.group === 'alias' && query.trim() ? <small>{en ? 'Auto' : '自动跟随'}</small> : null}
                </span>
              </button>
              {row.model && <button type="button" className="m-picker__star" data-model-star={row.model} aria-pressed={isStar}
                aria-label={starLabel + ' ' + row.name} title={starLabel} onClick={() => toggleStar(row)}>
                <Icon name="star" filled={isStar} size={14} /></button>}
              {row.levels.length > 0 && <button type="button" data-model-levels={row.model ?? ''} className="m-picker__levels"
                aria-label={row.name + ' · ' + reasoning} title={reasoning} onClick={() => showLevels(row)}>
                {row.effort ? <span>{effortName(row.effort, en, row.driverId)}</span>
                  : row.driverId === 'claude' ? <span>{en ? 'Effort' : '强度'}</span> : <Icon name="sliders" size={14} />}<Icon name="right" size={13} /></button>}
            </div></Fragment>;
          })}
        </div>
        {(error || onHistory || visible?.levels.length) && <div className="m-picker__foot">
          {error ? <button type="button" onClick={retry}>{en ? 'Reload agents' : '重新加载智能体'}</button>
            : onHistory ? <button type="button" data-switch-open="" onClick={() => { onClose(); onHistory(); }}>
              <Icon name="clock" size={15} />{en ? 'Session & history' : '新会话与历史'}
              <Icon name="right" size={13} />
            </button>
            : <small>{en ? 'Set effort on the right of a model.' : '在模型右侧设置推理强度'}</small>}
        </div>}
      </>}
    </div>
  </dialog>;
}
