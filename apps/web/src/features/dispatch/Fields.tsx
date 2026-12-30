import { useLocale } from '../../lib/i18n/index.ts';
import { driverName } from '../threads/models/choice.ts';
import { agentKey, type Agent, type Catalog, type Choice, type Selection, type Target } from './targets.ts';

export const displayName = (host: Target) => host.name + ' · ' + host.address;
export const displayAgent = (agent: Agent, en: boolean) =>
  driverName(agent.driver, en) + ' · ' + (agent.label || (en ? 'Default' : '默认配置'));

export function HostSelect({ items, current, pick }: {
  items: Target[]; current?: Target; pick: (item: Target | undefined) => void;
}) {
  const en = useLocale() === 'en';
  return <label>{en ? 'Run on' : '执行环境'}
    <select required data-dispatch-host="" value={current?.id ?? ''}
      onChange={event => pick(items.find(item => item.id === event.currentTarget.value))}>
      <option value="">{en ? 'Choose an environment' : '选择环境'}</option>
      {items.map(item => <option key={item.key} value={item.id}>{displayName(item)}
        {item.status() === 'offline' ? (en ? ' · Offline' : ' · 离线') : ''}</option>)}
    </select>
  </label>;
}

export function ProjectAgent({ info, selection, choose, showPath = true }: {
  info?: Catalog | 'error'; selection: Selection; choose: (next: Selection) => void; showPath?: boolean;
}) {
  const { project, root, agent } = selection;
  const en = useLocale() === 'en';
  if (!info) return <p role="status">{en ? 'Checking projects and agents…' : '正在核对项目和智能体…'}</p>;
  if (info === 'error') return <p role="alert">{en ? 'Could not read this environment. Try refreshing.' : '暂时无法读取目标环境，请刷新重试。'}</p>;
  if (!info.projects.length) return <p role="status">{en ? 'Open a project on that host first.' : '请先在目标环境打开一个项目。'}</p>;
  if (!info.agents.length) return <p role="status">{en ? 'This environment needs a supervised chat agent.' : '目标环境需要支持监督模式的对话智能体。'}</p>;
  const folder = info.projects.find(p => p.id === project && p.root === root);
  const source = agent && info.agents.find(a => agentKey(a) === agentKey(agent));
  return <>
    <div className="m-dispatch__pair">
      <label>{en ? 'Project' : '项目'}
        <select required data-dispatch-project="" value={folder?.id ?? ''} onChange={e => {
          const entry = info.projects.find(p => p.id === e.currentTarget.value);
          choose({ ...selection, project: entry?.id, root: entry?.root });
        }}>
          <option value="">{en ? 'Choose a project' : '选择项目'}</option>
          {info.projects.map(p => <option key={p.id} value={p.id}>{p.title} · {p.root}</option>)}
        </select>
      </label>
      <label>{en ? 'Agent' : '智能体'}
        <select required data-dispatch-agent="" value={source ? agentKey(source) : ''} onChange={e => {
          choose({ ...selection, agent: info.agents.find(a => agentKey(a) === e.currentTarget.value) });
        }}>
          <option value="">{en ? 'Choose an agent' : '选择智能体'}</option>
          {info.agents.map(a => <option key={agentKey(a)} value={agentKey(a)}>{displayAgent(a, en)}</option>)}
        </select>
      </label>
    </div>
    {((project && !folder) || (agent && !source)) && <p role="alert">
      {en ? 'A previous selection is no longer available. Choose again.' : '原选择已不可用，请重新选择。'}
    </p>}
    {showPath && folder && <small dir="auto">{folder.root}</small>}
  </>;
}

export function ReviewTarget({ target, choice, prompt }: { target: Target; choice: Choice; prompt?: string }) {
  const en = useLocale() === 'en';
  return <div className="m-dispatch__review" data-dispatch-review="">
    <bdi>{displayName(target)}</bdi>
    <code dir="auto">{choice.root}</code>
    <span>{displayAgent(choice.agent, en)} · {en ? 'Supervised' : '监督模式'}</span>
    {prompt && <p dir="auto">{prompt}</p>}
  </div>;
}
