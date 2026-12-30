import { useId, useMemo } from 'react';
import { Switch } from '@marina/ui';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useSectionFocus } from '../../../lib/section-focus.ts';
import { useThreadDirectory } from '../../threads/shared/useThreadDirectory.ts';
import { rowSelectProps, SettingRow } from '../Row.tsx';
import { defaults, projectGroups, toggle, type ProjectOrder, type RailView } from './preferences.ts';
import { useSidebar } from './useSidebar.ts';
import './SidebarPreferences.css';

export function SidebarPreferences() {
  const heading = useId();
  const focus = useSectionFocus<HTMLHeadingElement>('sidebar');
  const en = useLocale() === 'en';
  const { prefs, update, id, temporary } = useSidebar();
  const threads = useThreadDirectory(!!id);
  const groups = useMemo(() => projectGroups(threads.data?.threads ?? [], prefs), [threads.data, prefs]);

  function move(from: number, to: number) {
    const keys = groups.map(group => group.key);
    if (!groups[to] || groups[from]?.pinned !== groups[to]?.pinned) return;
    keys.splice(to, 0, keys.splice(from, 1)[0]!);
    update({ order: 'manual', manual: keys.concat(prefs.manual.filter(key => !keys.includes(key))) });
  }

  return <section className="m-settings__group m-sidebar-prefs" aria-labelledby={heading}>
    <h2 data-section="sidebar" id={heading} ref={focus} tabIndex={-1}>{en ? 'Projects' : '项目'}</h2>
    {!id ? <p className="m-form__hint">{en ? 'Connect to a host with access to chats.' : '连接可查看对话的环境后即可调整。'}</p> : <>
      <p className="m-form__hint">{en ? 'Applies to this environment in this browser. On a phone, open Chats → Projects.'
        : '仅对这个浏览器中的当前环境生效。手机上从「对话 → 项目」查看项目目录。'}</p>
      {temporary && <p role="status">{en ? 'Storage unavailable. Changes last only in this tab.' : '存储不可用，改动只在当前标签页保留。'}</p>}
      <div data-setting="sidebarView">
        <SettingRow label={en ? 'Desktop sidebar' : '桌面侧栏视图'}>
          {field => <select className="m-select" {...rowSelectProps(field, false)} value={prefs.view}
            onChange={event => update({ view: event.target.value as RailView })}>
            <option value="projects">{en ? 'By project' : '按项目分组'}</option>
            <option value="recent">{en ? 'Recent chats' : '最近对话'}</option>
            <option value="active">{en ? 'Active chats' : '仅看活跃对话'}</option>
          </select>}
        </SettingRow>
      </div>
      <div data-setting="sidebarOrder">
        <SettingRow label={en ? 'Project order' : '项目排序'} hint={en ? 'Pinned projects always come first.' : '置顶项目始终排在前面。'}>
          {field => <select className="m-select" {...rowSelectProps(field, true)} value={prefs.order}
            onChange={event => {
              const order = event.target.value as ProjectOrder;
              update(order === 'manual' && !prefs.manual.length ? { order, manual: groups.map(g => g.key) } : { order });
            }}>
            <option value="recent">{en ? 'Latest activity' : '最近活动'}</option>
            <option value="name">{en ? 'Project name' : '项目名称'}</option>
            <option value="manual">{en ? 'Manual' : '手动顺序'}</option>
          </select>}
        </SettingRow>
      </div>
      <div data-setting="sidebarLimit">
        <SettingRow label={en ? 'Chats shown per project' : '每个项目初始显示的对话数'}
          hint={en ? 'Show more reveals older chats. The current chat stays in view.' : '点「查看更多」展开较早的对话，正在查看的对话会保留。'}>
          {field => <select className="m-select" {...rowSelectProps(field, true)} value={prefs.limit}
            onChange={event => update({ limit: Number(event.target.value) })}>
            {[3, 5, 10, 30].map(n => <option key={n}>{n}</option>)}
          </select>}
        </SettingRow>
      </div>
      <div data-setting="sidebarSummary">
        <Switch checked={prefs.summary} onChange={summary => update({ summary })}
          label={en ? 'Activity in collapsed projects' : '收起项目时显示活动摘要'}
          description={en ? 'Count chats that need you or are still working.' : '显示待处理和进行中的对话数。'} />
      </div>
      <div data-setting="sidebarBranch">
        <Switch checked={prefs.branch} onChange={branch => update({ branch })}
          label={en ? 'Branch names in project groups' : '项目分组中显示分支名'}
          description={en ? 'Show the branch reported by each chat. A folder marks a worktree.' : '显示对话已记录的分支，文件夹图标表示独立工作树。'} />
      </div>
      <div className="m-sidebar-pins" data-setting="sidebarPins">
        <h3>{en ? 'Pin and arrange projects' : '置顶与调整项目顺序'}</h3>
        <p className="m-form__hint">{en ? 'Move projects within their pinned or unpinned group to switch to manual order.'
          : '在置顶或未置顶的项目中上移、下移，会切换到手动排序。'}</p>
        {threads.error && <button type="button" onClick={threads.reload}>{en ? 'Reload projects' : '重新加载项目'}</button>}
        {!groups.length && !threads.error && <p className="m-form__hint">{threads.loading ? (en ? 'Loading…' : '加载中…') :
          en ? 'Projects appear here once they have unarchived chats.' : '有未归档对话的项目会出现在这里。'}</p>}
        {groups.map((group, i) => {
          const name = group.title || (en ? 'No project' : '临时对话');
          const pin = en ? (group.pinned ? 'Unpin ' : 'Pin ') + name : (group.pinned ? '取消置顶' : '置顶') + name;
          return <div className="m-sidebar-project" key={group.id}>
            <div><strong>{name}</strong>{group.id && <span title={group.id} dir="auto">{group.id}</span>}</div>
            <div>
              {group.id && <button type="button" className="m-icon-button" title={pin} aria-label={pin} aria-pressed={group.pinned}
                onClick={() => update({ pinned: toggle(prefs.pinned, group.key) })}>
                <Icon name="pinned" filled={group.pinned} />
              </button>}
              {[-1, 1].map(step => {
                const label = (step < 0 ? (en ? 'Move up ' : '上移') : (en ? 'Move down ' : '下移')) + name;
                return <button type="button" className="m-icon-button" key={step} data-move={step}
                  disabled={groups[i + step]?.pinned !== group.pinned} title={label} aria-label={label}
                  onClick={() => move(i, i + step)}><Icon name="up" /></button>;
              })}
            </div>
          </div>;
        })}
        <button type="button" className="m-sidebar-reset" onClick={() => update(defaults)}>
          {en ? 'Reset sidebar preferences' : '恢复侧栏默认设置'}
        </button>
      </div>
    </>}
  </section>;
}
