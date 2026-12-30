import { useId, useState } from 'react';
import { gitBranchPrefix, gitPrefixConflict, worktreeSlug, type GitDraftStyle, type GitPreferencesSnapshot, type ProjectGitPreferences } from '@marina/contracts';
import { Button, Input, Switch } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link, useLocation } from '../../../lib/router.ts';
import { toTransportError, useTransportCall } from '../../threads/shared/hooks.ts';
import { SettingRow, rowSelectProps } from '../Row.tsx';
import './git-preferences.css';

type Draft = { projectRoot: string; revision: number; prefs: ProjectGitPreferences; mode: 'project' | 'none' | 'custom' };

function initial(data: GitPreferencesSnapshot): Draft {
  const { branchPrefix } = data.preferences;
  return { projectRoot: data.projectRoot, revision: data.revision, prefs: data.preferences,
    mode: branchPrefix === null ? 'project' : branchPrefix ? 'custom' : 'none' };
}

export function GitPreferences() {
  const en = useLocale() === 'en';
  const heading = useId();
  const transport = useTransport();
  const online = useTransportStatus() === 'online';
  const host = transport.kind === 'live' && !transport.session && transport.supports('git.preferences');
  const list = useTransportCall('project.list', {}, [], host);
  const projects = list.data?.projects ?? [];
  const { query } = useLocation();
  const setting = query.get('setting') ?? '';
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const p of projects) {
    if (names.has(p.title)) duplicates.add(p.title);
    names.add(p.title);
  }
  const [selection, select] = useState('');
  const [edit, setEdit] = useState<Draft | null>(null);
  const [saved, setSaved] = useState<GitPreferencesSnapshot | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const projectRoot = selection || edit?.projectRoot || projects[0]?.root || '';
  const result = useTransportCall('git.preferences', { projectRoot }, [projectRoot], host && !!projectRoot);
  const latest = result.data;
  const data = latest && saved?.projectRoot === projectRoot && saved.revision > latest.revision ? saved : latest;
  const draft = data && edit?.projectRoot === projectRoot ? edit : data && initial(data);
  const disabled = !online || pending || result.refreshing || !transport.supports('git.savePreferences');
  const discard = () => !edit || window.confirm(en ? 'Discard unsaved Git settings?' : '放弃尚未保存的 Git 设置？');
  const clear = () => { setEdit(null); setSaved(null); setNotice(null); };
  const refresh = () => {
    if (!discard()) return;
    clear();
    if (projectRoot) result.reload();
    else list.reload();
  };
  const save = async () => {
    if (!edit || !data || !draft || disabled || data.revision !== edit.revision) return;
    setPending(true);
    setNotice(null);
    try {
      const updated = await transport.call('git.savePreferences', {
        projectRoot, expectedRevision: draft.revision, preferences: draft.prefs,
      });
      select(projectRoot);
      setSaved(updated);
      setEdit(null);
      setNotice({ error: false, text: en ? 'Project settings saved.' : '已保存此项目的 Git 设置。' });
    } catch (err) {
      const e = toTransportError(err);
      setNotice({ error: true, text: e.code === 'conflict'
        ? (en ? 'Another window saved changes. Reload to see them.' : '其他窗口已修改设置，请刷新后核对。')
        : en ? 'Could not save. Refresh the branches and try again.' : e.message });
    } finally { setPending(false); }
  };

  if (!host) return null;
  const error = result.error ?? list.error;
  // 无可用仓库时，搜索结果落在可以解决问题的项目选择或打开项目链接上。
  const unavailable = !list.loading && !result.loading && !data &&
    ['gitBranchPrefix', 'gitBase', 'gitPrStyle', 'gitCommitStyle', 'gitSquash'].includes(setting);
  return <section className="m-settings__group m-git-prefs" aria-labelledby={heading}>
    <h3 id={heading}>{en ? 'Git and branches' : 'Git 与分支'}</h3>
    <div data-setting={unavailable ? setting : undefined}>
    <SettingRow setting="gitProject" label={en ? 'Project' : '项目'}
      hint={en ? 'Saved on this host. No repository files are edited.' : '保存在这台主机，不改动仓库文件。'}>
      {id => <select className="m-select" {...rowSelectProps(id, true)} value={projectRoot}
        disabled={pending || !projects.length} title={projectRoot} onChange={e => {
          if (!discard()) return;
          select(e.target.value);
          clear();
        }}>
        {!projects.length && <option value="">{en ? 'No project' : '暂无项目'}</option>}
        {projects.map(p => <option key={p.id} title={p.root} value={p.root}>
          {p.title}{duplicates.has(p.title) ? ' · ' + p.root : ''}
        </option>)}
      </select>}
    </SettingRow>
    {!list.loading && !list.error && !projectRoot && <p className="m-form__hint">
      <Link to="/threads">{en ? 'Open a project in Chats' : '前往对话打开项目'}</Link></p>}
    </div>
    {projectRoot && <details className="m-git-prefs__path" key={projectRoot}>
      <summary>{en ? 'Show project path' : '查看项目路径'}</summary>
      <code dir="auto">{projectRoot}</code>
    </details>}
    {list.loading || result.loading ? <p role="status">{en ? 'Reading project…' : '正在读取项目…'}</p> :
      error ? <div className="m-git-prefs__bar"><span role="alert">{error.code === 'unsupported'
        ? (en ? 'Select the root folder of a Git repository.' : '请选择 Git 仓库的根目录。')
        : en ? 'Could not load project settings.' : error.message}</span>
        <Button type="button" size="sm" disabled={pending} onClick={refresh}>{en ? 'Reload' : '刷新'}</Button></div> :
      data && draft && <Options key={projectRoot} data={data} draft={draft} disabled={disabled}
        dirty={!!edit} update={change => { setNotice(null); setEdit(change); }}
        save={() => void save()} refresh={refresh} />}
    {notice && <small role={notice.error ? 'alert' : 'status'}>{notice.text}</small>}
  </section>;
}

function Options({ data, draft, disabled, dirty, update, save, refresh }: {
  data: GitPreferencesSnapshot; draft: Draft; disabled: boolean; dirty: boolean;
  update: (value: Draft) => void; save: () => void; refresh: () => void;
}) {
  const en = useLocale() === 'en';
  const { mode, prefs } = draft;
  const { baseBranch, branchPrefix } = prefs;
  const prefix = mode === 'project' ? data.projectPrefix : mode === 'none' ? '' : gitBranchPrefix(branchPrefix ?? '');
  const conflict = gitPrefixConflict(prefix, data.branches);
  const invalid = mode === 'custom' && (!prefix || !!conflict);
  const missing = !!baseBranch && !data.branches.includes(baseBranch);
  const changed = draft.revision !== data.revision;
  const current = data.currentBranch ?? 'HEAD';
  const set = (patch: Partial<ProjectGitPreferences>, nextMode = mode) => update({ ...draft, mode: nextMode, prefs: { ...prefs, ...patch } });
  const style = (key: 'prStyle' | 'commitStyle', label: string) =>
    <SettingRow setting={key === 'prStyle' ? 'gitPrStyle' : 'gitCommitStyle'} label={label}>
      {id => <select className="m-select" {...rowSelectProps(id, false)} disabled={disabled} value={prefs[key]}
        onChange={e => set({ [key]: e.target.value as GitDraftStyle })}>
        <option value="conventional">{en ? 'Type prefix (feat, fix…)' : '加类型前缀（feat、fix 等）'}</option>
        <option value="plain">{en ? 'Plain text' : '不加前缀'}</option>
      </select>}
    </SettingRow>;

  return <>
    <SettingRow setting="gitBranchPrefix" label={en ? 'New branch prefix' : '新分支前缀'}
      hint={en ? 'Applies when a chat creates a worktree.' : '对话新建工作树时使用。'}>
      {id => <div className="m-git-prefs__prefix">
        <select className="m-select" {...rowSelectProps(id, true)} disabled={disabled} value={mode} onChange={e => {
          const value = e.target.value as Draft['mode'];
          set({ branchPrefix: value === 'project' ? null : value === 'none' ? '' : data.projectPrefix }, value);
        }}>
          <option value="project">{en ? 'Project default' : '项目默认'} · {data.projectPrefix}</option>
          <option value="custom">{en ? 'Custom prefix' : '自定义前缀'}</option>
          <option value="none">{en ? 'No prefix' : '不加前缀'}</option>
        </select>
        {mode === 'custom' && <Input disabled={disabled} value={branchPrefix ?? ''} maxLength={65} autoCapitalize="off"
          aria-invalid={invalid} aria-label={en ? 'Custom branch prefix' : '自定义分支前缀'} placeholder="team/feature/"
          onChange={e => set({ branchPrefix: e.target.value })} />}
      </div>}
    </SettingRow>
    {conflict ? <small data-prefix-conflict="" role="alert">{en
      ? <>A local branch named <bdi>{conflict}</bdi> already exists. Choose another prefix to create worktrees.</>
      : <>本地已有分支“<bdi>{conflict}</bdi>”，请更换前缀再新建工作树。</>}</small> :
      invalid ? <small role="alert">{en ? 'Use up to 64 letters, numbers, dots, dashes, underscores or slashes.' :
      '每段以字母、数字或下划线开头，可用点、连字符和斜杠，最多 64 个字符。'}</small> :
      <div className="m-git-prefs__sample" data-branch-example="">{en ? 'Example' : '命名示例'}
        <code>{prefix}{worktreeSlug(en ? 'Fix toolbar' : '修复工具栏')}-a1b2c3</code></div>}
    <SettingRow setting="gitBase" label={en ? 'New worktrees start from' : '新工作树起点'}
      hint={en ? 'Existing worktrees stay on their current branches.' : '不会切换已有工作树的分支。'}>
      {id => <select className="m-select" {...rowSelectProps(id, true)} disabled={disabled}
        value={baseBranch === null ? 'project' : baseBranch === '' ? 'current' : 'branch/' + baseBranch}
        onChange={e => set({ baseBranch: e.target.value === 'project' ? null : e.target.value === 'current' ? '' : e.target.value.slice(7) })}>
        <option value="project">{en ? 'Project default' : '项目默认'} · {data.projectBase ?? 'HEAD'}</option>
        <option value="current">{en ? 'Current checkout' : '当前检出'} · {current}</option>
        {missing && <option value={'branch/' + baseBranch} disabled>{baseBranch}</option>}
        <optgroup label={en ? 'Local branches' : '本地分支'}>
          {data.branches.map(b => <option key={b} value={'branch/' + b}>{b}</option>)}
        </optgroup>
      </select>}
    </SettingRow>
    {missing && <small role="alert">{en ? 'This branch is gone. Choose another starting point.' : '此分支已不存在，请重新选择起点。'}</small>}
    {style('commitStyle', en ? 'Commit message' : '提交说明')}
    {style('prStyle', en ? 'Pull request description' : 'PR 描述')}
    <p className="m-form__hint">{en ? 'You can override each style when drafting in Review.' : '生成说明时仍可在审查页单独调整。'}</p>
    <div data-setting="gitSquash">
      <Switch label={en ? 'Preselect squash merge' : '预选压缩合并'}
        description={en ? 'On GitHub and GitLab, combine commits and remove recognized agent credits. Preview and confirmation are still required. Auto-merge stays off.'
          : '在 GitHub 和 GitLab 上预选合并为一条提交并移除已识别的智能体共同署名。仍需预览和确认，不会开启自动合并。'}
        disabled={disabled} checked={!!prefs.preselectSquash} onChange={preselectSquash => set({ preselectSquash })} />
    </div>
    {changed && <small role="alert">{en ? 'Another window saved changes. Reload to see them.' : '其他窗口已修改设置，请刷新后核对。'}</small>}
    <div className="m-git-prefs__bar">
      <Button type="button" size="sm" variant="primary" data-git-save="" disabled={disabled || invalid || missing || !dirty || changed} onClick={save}>
        {en ? 'Save for project' : '保存到此项目'}</Button>
      <Button type="button" size="sm" data-git-reset="" disabled={disabled || changed} onClick={() => set({
        branchPrefix: null, baseBranch: null, commitStyle: 'conventional', prStyle: 'conventional', preselectSquash: false,
      }, 'project')}>{en ? 'Restore defaults' : '恢复默认'}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={refresh}>{en ? 'Reload' : '刷新'}</Button>
    </div>
  </>;
}
