import { RpcError, type LinkedIssue } from '@marina/contracts';
import { parseIssueRef } from '@marina/pr-flow/issues';
import type { Db } from './db.ts';
import { invalid } from './params.ts';

// 仅保存可重新构造的引用，绝不把查询参数、锚点或认证信息写到 PR。
export function issueRef(value: unknown): LinkedIssue | null {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x1f\\]/.test(value)) return null;
  const ref = parseIssueRef(value);
  if (!ref || ref.host.includes(':') || ref.url.length > 1024) return null;
  // Linear 不同工作区可以使用相同的工单编号，须保留原始工作区。
  if (ref.provider === 'linear') {
    const workspace = /^\/([A-Za-z0-9][A-Za-z0-9._-]*)\/issue\//.exec(new URL(value).pathname)?.[1];
    if (workspace) ref.url = 'https://' + ref.host + '/' + workspace + '/issue/' + ref.key;
  }
  return ref;
}

export function linkedIssues(db: Db, id: string): LinkedIssue[] {
  return db.raw.prepare('SELECT url FROM thread_issues WHERE thread_id=? ORDER BY rowid').all(id)
    .map(row => issueRef(row.url)).filter((ref): ref is LinkedIssue => !!ref);
}

export function recentIssues(db: Db) {
  const rows = db.raw.prepare(`SELECT i.url, t.id, t.title FROM thread_issues i JOIN threads t ON t.id=i.thread_id
    WHERE t.archived=0 ORDER BY t.updated_at DESC,i.rowid DESC LIMIT 200`).all();
  return rows.flatMap(row => {
    const ref = issueRef(row.url);
    return ref ? [{ ...ref, threadId: String(row.id), title: String(row.title) }] : [];
  });
}

export function updateIssue(db: Db, id: string, action: unknown, value: unknown) {
  const ref = issueRef(value);
  if (!ref) invalid('请填写 GitHub、GitLab、Jira 或 Linear 工单链接，或 GitHub 的 owner/repo#编号');
  if (action === 'add') {
    const existing = linkedIssues(db, id);
    if (existing.some(item => item.url === ref.url)) return existing;
    if (existing.length >= 20) throw new RpcError('conflict', '每个线程最多关联 20 个工单');
    db.raw.prepare('INSERT INTO thread_issues(thread_id,url) VALUES(?,?)').run(id, ref.url);
  } else if (action === 'remove') {
    db.raw.prepare('DELETE FROM thread_issues WHERE thread_id=? AND url=?').run(id, ref.url);
  } else invalid('未知工单操作');
  return linkedIssues(db, id);
}

export function issueBody(db: Db, id: string, body: string, expected: unknown) {
  if (expected === undefined) return body;
  const urls = linkedIssues(db, id).map(issue => issue.url);
  if (!Array.isArray(expected) || expected.length !== urls.length || urls.some((url, i) => url !== expected[i])) {
    throw new RpcError('conflict', '关联工单已变化，请刷新并重新核对');
  }
  const links = urls.filter(url => !body.split(/[\s<>()[\]]+/).includes(url));
  const result = links.length ? [body.trimEnd(), links.map(url => 'Related: ' + url).join('\n')].filter(Boolean).join('\n\n') : body;
  if (result.length > 50000) invalid('添加工单回链后 PR 描述超过 50000 个字符');
  return result;
}
