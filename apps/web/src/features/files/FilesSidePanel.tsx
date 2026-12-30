import { useEffect, useRef, useState } from 'react';
import type { RpcResult } from '@marina/contracts';
import { Icon } from '../../app/shell/Icon.tsx';
import { useRemoteSession, useTransport, useTransportStatus, useTransportSupports } from '../../app/transport.tsx';
import { copyText } from '../../lib/clipboard.ts';
import { useLocale } from '../../lib/i18n/index.ts';
import { useTransportCall } from '../threads/shared/hooks.ts';
import './FilesSidePanel.css';

type Selection = { folder: string; query: string; pages: number[] };
type View = { threadId: string; en: boolean };
type FileView = RpcResult<'workspace.preview'>;

function Refresh() {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
    <path d="M20 10a8 8 0 10-1 7M20 5v5h-5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function Failure({ code, retry, en }: { code: string; retry: () => void; en: boolean }) {
  const message = code === 'unsupported' ? (en ? 'Open a project chat to view files.' : '打开有项目的对话后即可浏览文件。')
    : code === 'not_found' || code === 'invalid_params' ? (en ? 'Unavailable or excluded from preview.' : '文件已移除或不在预览范围内。')
    : code === 'conflict' ? (en ? 'The file or worktree changed.' : '文件或工作树已改变。')
    : code === 'permission_denied' ? (en ? 'Access to project files is unavailable.' : '当前设备不能浏览项目文件。')
    : en ? 'Could not read this directory or file.' : '无法读取这个目录或文件。';
  return <div className="m-file-note" role="alert">{message}
    {code !== 'unsupported' && code !== 'permission_denied' &&
      <button type="button" onClick={retry}>{en ? 'Retry' : '重试'}</button>}
  </div>;
}

function Contents({ file, en }: { file: FileView; en: boolean }) {
  if (file.kind !== 'text') return <p className="m-file-note" role="status">
    {file.kind === 'binary' ? (en ? 'Only UTF-8 text can be previewed.' : '仅支持预览 UTF-8 文本。')
      : en ? 'This file is too large to preview.' : '文件过大或单行过长，无法预览。'}
  </p>;
  return <>
    {file.redacted && <p className="m-file-note" role="status">
      {en ? 'Recognized sensitive values are hidden.' : '已隐藏识别出的敏感信息。'}</p>}
    {file.text ? <pre tabIndex={0} data-file-content dir="ltr" aria-label={en ? 'Read-only preview' : '只读预览'}>
      <code>{file.text}</code>
    </pre> : <p className="m-file-note">{en ? 'Empty file' : '空文件'}</p>}
  </>;
}

function Preview({ threadId, path, en, back }: View & { path: string; back: () => void }) {
  const file = useTransportCall('workspace.preview', { threadId, path }, [threadId, path]);
  const [copied, setCopied] = useState<boolean>();
  const start = useRef<HTMLButtonElement>(null);
  useEffect(() => { start.current?.focus({ preventScroll: true }); }, []);
  return <div className="m-file-preview">
    <div className="m-file-heading">
      <button type="button" data-file-back className="m-icon-button" ref={start} onClick={back}
        title={en ? 'Back to files' : '返回文件'} aria-label={en ? 'Back to files' : '返回文件'}>
        <Icon name="back" size={16} />
      </button>
      <bdi dir="ltr" data-file-path title={path}>{path}</bdi>
      <button type="button" data-file-copy className="m-icon-button" aria-label={en ? 'Copy path' : '复制路径'}
        title={en ? 'Copy path' : '复制路径'} onClick={async () => setCopied(await copyText(path))}>
        <Icon name="copy" size={15} />
      </button>
      <button type="button" className="m-icon-button" disabled={file.refreshing} aria-label={en ? 'Reload file' : '刷新文件'} onClick={file.reload}>
        <Refresh />
      </button>
    </div>
    {copied !== undefined && <div role="status" className="m-file-note">
      {copied ? (en ? 'Relative path copied.' : '已复制相对路径。')
        : en ? 'Select and copy the path below.' : '请手动复制下方的相对路径。'}
      {!copied && <input readOnly value={path} aria-label={en ? 'Relative path' : '相对路径'} onFocus={e => e.currentTarget.select()} />}
    </div>}
    {file.error ? <Failure en={en} code={file.error.code} retry={file.reload} /> :
      file.loading || !file.data ? <p role="status">{en ? 'Reading…' : '读取中…'}</p> : <>
        <Contents file={file.data} en={en} />
        <small>{en ? 'Read only' : '只读'} · {file.data.bytes.toLocaleString()} B</small>
      </>}
  </div>;
}

type TreeProps = View & { folder: string; selected: string; open: (path: string) => void;
  enter: (folder: string) => void; depth: number };
type Entries = RpcResult<'workspace.files'>['entries'];

// Only explicitly expanded directories are read. Enter the folder for full pagination.
function Branch(props: TreeProps) {
  const { threadId, folder, en } = props;
  const list = useTransportCall('workspace.files', { threadId, path: folder, offset: 0 }, [threadId, folder]);
  if (list.error) return <Failure en={en} code={list.error.code} retry={list.reload} />;
  if (!list.data) return <p role="status">{en ? 'Loading…' : '正在加载…'}</p>;
  const { entries, nextOffset, limited } = list.data;
  return <ul className="m-file-branch" aria-label={folder}>
    <Rows {...props} entries={entries} />
    {nextOffset !== undefined || limited ? <li><button type="button" onClick={() => props.enter(folder)}>
      {en ? 'Open folder to see more' : '进入目录查看更多'}</button></li> :
      !entries.length && <li className="m-file-note">{en ? 'Empty folder' : '空目录'}</li>}
  </ul>;
}

function Rows({ entries, ...props }: TreeProps & { entries: Entries }) {
  const [expanded, expand] = useState<string[]>([]);
  const { en, folder, selected, depth } = props;
  return entries.map(({ path, kind }) => {
    const directory = kind === 'directory';
    const toggle = directory && depth < 6;
    const shown = expanded.includes(path);
    const label = shown ? (en ? 'Collapse' : '收起') : (en ? 'Expand' : '展开');
    return <li key={path}>
      <div className="m-file-entry">
        {toggle && <button type="button" data-file-expand={path} aria-expanded={shown} title={label}
          aria-label={label + ' ' + path} onClick={() => expand(old =>
            old.includes(path) ? old.filter(p => p !== path) : [...old, path])}>
          <Icon name={shown ? 'down' : 'right'} size={13} />
        </button>}
        <button type="button" data-entry={path} data-kind={kind} title={path}
          aria-current={selected === path ? 'true' : undefined}
          onClick={() => directory ? props.enter(path) : props.open(path)}>
          <Icon name={directory ? 'folder' : 'file'} size={15} />
          <bdi dir="ltr">{path.slice(folder ? folder.length + 1 : 0)}</bdi>
          {directory && <Icon name="right" size={13} />}
        </button>
      </div>
      {toggle && shown && <Branch {...props} folder={path} depth={depth + 1} />}
    </li>;
  });
}

function Browser({ threadId, en }: View) {
  const [{ folder, query, pages }, setPlace] = useState<Selection>({ folder: '', query: '', pages: [0] });
  const [search, setSearch] = useState('');
  const [path, select] = useState('');
  const area = useRef<HTMLUListElement>(null);
  const backTo = useRef<string>('');
  const offset = pages.at(-1)!;
  const [revision, refresh] = useState(0);
  const list = useTransportCall('workspace.files', {
    threadId, ...(folder && { path: folder }), ...(query && { query }), offset,
  }, [threadId, folder, query, offset]);
  const parts = folder ? folder.split('/') : [];
  const go = (next: string, term = '') => {
    select('');
    setPlace({ folder: next, query: term, pages: [0] });
    setSearch(term);
  };
  useEffect(() => {
    if (path || !area.current) return;
    if (backTo.current) {
      const target = Array.from(area.current.querySelectorAll<HTMLButtonElement>('button'))
        .find(b => b.dataset.entry === backTo.current);
      (target ?? area.current)?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest' });
      backTo.current = '';
    } else area.current.scrollTop = 0;
  }, [path, folder, query, offset, list.data]);
  const next = list.data?.nextOffset;
  const prompt = en ? 'Find files by name' : '按名称查找文件';
  return <div className="m-file-browser" data-selected={path ? '' : undefined}>
    <div className="m-file-directory">
      <div className="m-file-heading">
        <nav aria-label={en ? 'Directory path' : '目录路径'}>
          {['', ...parts].map((part, i) => <button type="button" key={i}
            aria-current={i === parts.length ? 'location' : undefined}
            onClick={() => go(parts.slice(0, i).join('/'))}>
            {i > 0 && <Icon name="right" size={12} />}{part || (en ? 'Project' : '项目')}
          </button>)}
        </nav>
        <button type="button" className="m-icon-button" onClick={() => { refresh(n => n + 1); list.reload(); }}
          aria-label={en ? 'Reload directory' : '刷新目录'} disabled={list.refreshing}><Refresh /></button>
      </div>
      <form role="search" className="m-file-search" onSubmit={e => { e.preventDefault(); go(folder, search.trim()); }}>
        <input type="search" maxLength={120} aria-label={prompt} placeholder={prompt}
          value={search} autoComplete="off" onChange={e => setSearch(e.currentTarget.value)} />
        <button type="submit" aria-label={en ? 'Search' : '查找'}><Icon name="search" size={15} /></button>
      </form>
      {query && <button type="button" data-file-clear onClick={() => go(folder)}>
        <Icon name="close" size={14} />{en ? 'Clear' : '取消查找'} · {query}
      </button>}
      {list.error ? <Failure en={en} code={list.error.code} retry={list.reload} /> :
        list.loading ? <p role="status">{en ? 'Loading…' : '正在加载…'}</p> :
        !list.data?.entries.length ? <p role="status" className="m-file-note">
          {query ? (en ? 'No matching files.' : '没有找到匹配的文件。') : en ? 'No files to display.' : '暂无可显示的文件。'}
        </p> : <ul className="m-file-list" ref={area} tabIndex={-1} aria-label={en ? 'Project files' : '项目文件'}>
          <Rows key={JSON.stringify([folder, query, offset, revision])} threadId={threadId} folder={folder}
            selected={path} depth={0} en={en} entries={list.data.entries} enter={go} open={select} />
        </ul>}
      {(offset > 0 || next !== undefined) && <div className="m-file-controls">
        <button type="button" disabled={!offset} onClick={() => setPlace({ folder, query, pages: pages.slice(0, -1) })}>{en ? 'Previous' : '上一页'}</button>
        <span>{pages.length}</span>
        <button type="button" disabled={next === undefined} onClick={() => {
          if (next !== undefined) setPlace({ folder, query, pages: [...pages, next] });
        }}>{en ? 'Next' : '下一页'}</button>
      </div>}
      {list.data?.limited && <p className="m-file-note">{en ? 'Partial results. Open a subfolder to narrow the search.' : '仅显示部分结果，请进入子目录缩小范围。'}</p>}
    </div>
    {path ? <Preview key={path} threadId={threadId} path={path} en={en} back={() => {
      backTo.current = path; select('');
    }} /> : <div className="m-file-placeholder">
      <Icon name="file" size={24} />{en ? 'Select a file to preview' : '选择文件以预览'}
    </div>}
  </div>;
}

export function FilesSidePanel({ threadId }: { threadId: string }) {
  const client = useTransport();
  const online = useTransportStatus() === 'online';
  const session = useRemoteSession();
  const list = useTransportSupports('workspace.files');
  const preview = useTransportSupports('workspace.preview');
  const en = useLocale() === 'en';
  const available = list && preview && session?.kind !== 'guest' && !session?.guestThreadId && session?.revokedAt == null;
  const key = JSON.stringify(['environmentId' in client && client.environmentId, session?.id, threadId]);
  return <section className="m-thread-files" data-files-panel aria-label={en ? 'Files' : '文件'}>
    {!online ? <p role="status">{en ? 'Reconnect to view files.' : '恢复连接后再查看文件。'}</p>
      : available ? <Browser key={key} threadId={threadId} en={en} />
      : <p role="status">{en ? 'Project files are unavailable on this device.' : '此设备无法浏览项目文件。'}</p>}
  </section>;
}
