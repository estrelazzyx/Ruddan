import { readDocument, agentPrompt, askAgent, agentDraft, previewEdit, applyEdit } from './pr-collaboration.ts';
import { gitPreferences } from './git-preferences.ts';
import { projectGitOptions } from './workspace/git-preferences.ts';
import { linkedIssues } from './issues.ts';
import { armAutoMerge, mergePr, previewSquash } from './pr-merge.ts';
import { explainChanges, guideModel, guideSteps } from './review-guide.ts';
import { markOverlap } from './review-overlap.ts';
import { refreshPr, repairText, sendPrRepair } from './pr-review.ts';
import { linkedPr, planPublish, cancelPublish, executePublish } from './publish.ts';
import { comments, parseFiles } from './review-annotations.ts';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, realpath, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RpcError, type RpcParams, type RpcResult } from '@marina/contracts';
import { git, GitError, Repo, parseDiffFiles, redact } from '@marina/git-core';
import { assembleChangePackage, composeDescription } from '@marina/review-core';
import { invalid, optionalText, recordOf, textOf } from './params.ts';
import type { AppContext, Connection } from './rpc.ts';
import { holdWorkspace } from './workspace/usage.ts';
import type { ReviewMethod } from './review-methods.ts';

type Handlers = { [M in ReviewMethod]: (ctx: AppContext, conn: Connection, params: RpcParams<M>) => Promise<RpcResult<M>> };
const writing = new Set<string>();

async function repository<T>(ctx: AppContext, conn: Connection, raw: unknown, write: boolean,
  task: (repo: Repo, threadId: string) => Promise<T>): Promise<T> {
  if (conn.restrictToThread !== undefined || (write && (conn.transport || conn.sessionId))) {
    throw new RpcError('permission_denied', '访客不能浏览整个仓库，修改批注、回传意见和写入 Git 仅在本机开放');
  }
  const threadId = textOf(recordOf(raw), 'threadId');
  return withRepository(ctx, threadId, write, task);
}

async function withRepository<T>(ctx: AppContext, threadId: string, write: boolean,
  task: (repo: Repo, threadId: string) => Promise<T>): Promise<T> {
  const thread = ctx.orchestrator.getThread(threadId);
  if (!thread) throw new RpcError('not_found', '线程不存在');
  if (write && thread.isArchived) throw new RpcError('conflict', '线程已归档');
  if (thread.workspace === 'worktree' && thread.branch === null) throw new RpcError('conflict', '线程的工作树已清理');
  const release = holdWorkspace(ctx.orchestrator, threadId);
  try {
    const repo = await Repo.open(thread.cwd);
    if (await realpath(repo.root) !== await realpath(thread.cwd)) {
      throw new RpcError('unsupported', '请从 Git 仓库根目录创建线程，以免审查范围超出当前目录');
    }
    if (!write) return await task(repo, threadId);
    if (writing.has(repo.root)) throw new RpcError('conflict', '此仓库正在执行其他操作，请稍后刷新');
    writing.add(repo.root);
    try { return await task(repo, threadId); } finally { writing.delete(repo.root); }
  } catch (error) {
    if (error instanceof RpcError) throw error;
    if (error instanceof GitError) throw new RpcError(error.code === 'not-a-repository' ? 'unsupported' : 'unavailable', error.message);
    throw new RpcError('unavailable', '无法读取仓库，请检查目录与文件权限');
  } finally {
    release();
  }
}

// Git 的字面路径仍然匹配整棵子目录。文件与目录互换时，两边必须一起勾选。
function hasSelectedParent(paths: Set<string>, path: string) {
  for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
    if (paths.has(path.slice(0, i))) return true;
  }
  return false;
}

async function updateIndex(repo: Repo, threadId: string, params: RpcParams<'git.stage'>, unstage: boolean) {
  if (!Array.isArray(params.paths) || !params.paths.length || params.paths.length > 200) invalid('请选择 1 至 200 个文件');
  const options = { cwd: repo.root, reviewRead: true };
  if (unstage && (await git(['ls-files', '--unmerged', '-z'], options)).stdout) {
    throw new RpcError('conflict', '请先解决 Git 合并冲突');
  }
  const current = await review(repo, threadId, unstage ? 'staged' : 'uncommitted');
  checkSnapshot(current.hash, params);
  const selected = new Set(params.paths);
  const paths = new Set<string>();
  const removed = new Set<string>();
  const others: string[] = [];
  for (const file of current.pkg.diff) {
    const old = file.status === 'renamed' ? file.oldPath : null;
    if (!selected.delete(file.path)) {
      others.push(file.path);
      if (old) others.push(old);
      continue;
    }
    paths.add(file.path);
    if (file.status === 'deleted') removed.add(file.path);
    if (old) {
      paths.add(old);
      removed.add(old);
    }
  }
  if (selected.size) invalid(unstage ? '文件不在当前暂存区中' : '文件不在当前差异中');
  const parents = new Set<string>();
  for (const path of paths) {
    if (path.includes('\uFFFD')) throw new RpcError('unsupported', '无法可靠识别路径，请使用本地 Git');
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) parents.add(path.slice(0, i));
  }
  const overlaps = (path: string) => parents.has(path) || hasSelectedParent(paths, path);
  if (others.some(path => paths.has(path) || overlaps(path))) {
    throw new RpcError('conflict', '这个路径同时涉及文件和目录，请一起勾选相关条目');
  }

  if (!unstage) {
    // 工作区回到原样时，暂存区中仍可能有无法从本次选择看出的内容。
    // 拆开重命名以区分旧路径已从索引删除、只需再次暂存新路径的情况。
    const cached = (await git(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', '--'], options)).stdout;
    const done: string[] = [];
    for (const entry of parseDiffFiles('', cached)) {
      if (!paths.has(entry.path) && overlaps(entry.path)) {
        throw new RpcError('conflict', '还有关联路径只在暂存区中，请先核对已暂存的文件');
      }
      if (entry.status === 'deleted' && removed.has(entry.path)) done.push(entry.path);
    }
    for (const path of done) paths.delete(path);
    if (!paths.size) return {};
  }

  // 勾全后每组只需传最上层路径，避免 Git 尝试匹配已不存在的子文件。
  const outer = [...paths].filter(path => !hasSelectedParent(paths, path));
  const specs = outer.map(path => ':(top,literal)' + path);
  if (unstage) {
    const index = (await git(['ls-files', '-z', '--', ...specs], options)).stdout;
    if (index.split('\0').some(path => path && !paths.has(path))) {
      throw new RpcError('conflict', '暂存区中还有其他路径，请刷新核对');
    }
    await repo.unstage(outer, current.head);
  } else {
    await git(['add', '-A', '--', ...specs], { cwd: repo.root });
  }
  return {};
}

async function mergeSnapshot(ctx: AppContext, repo: Repo, id: string) {
  const snapshot = await review(repo, id, 'uncommitted');
  if ((await git(['status', '--porcelain', '-z'], { cwd: repo.root, reviewRead: true })).stdout) {
    throw new RpcError('conflict', '工作区或暂存区还有改动，请先处理后重新验证');
  }
  await ctx.verification.decorate(repo, snapshot, 'uncommitted', true);
  return snapshot;
}

type Turn = { turn: number; start_tree: string; start_head: string | null; end_tree: string | null; end_head: string | null };
function readSnapshot(ctx: AppContext, repo: Repo, threadId: string, source: string, requested?: string) {
  const turn = source === 'turn' ? ctx.orchestrator.store.db.raw.prepare(
    'SELECT r.* FROM review_turn r JOIN threads t ON t.id=r.thread_id AND t.turn_count=r.turn WHERE r.thread_id=?'
  ).get(threadId) as Turn | undefined : undefined;
  return review(repo, threadId, source, requested, turn);
}

export async function review(repo: Repo, threadId: string, source: string, requested?: string, turn?: Turn): Promise<RpcResult<'change.get'>> {
  if (source === 'turn' && !turn) throw new RpcError('unsupported', '缺少可区分本回合改动的检查点，请选择其他范围');
  if (source !== 'turn' && source !== 'uncommitted' && source !== 'branch' && source !== 'commits' && source !== 'staged') invalid('未知的差异范围');
  const cwd = repo.root;
  const run = async (args: string[], index?: string) => (await git(args, {
    cwd, reviewRead: true, maxOutputBytes: 2 * 1024 * 1024, ...(index ? { reviewIndex: index } : {}),
  })).stdout;
  const ref = async (name: string) => {
    try { return (await run(['rev-parse', '--verify', '--quiet', name + '^{commit}'])).trim(); }
    catch (error) { if (error instanceof GitError && error.exitCode === 1) return null; throw error; }
  };
  const head = await ref('HEAD');
  const branch = head ? await repo.currentBranch() : (await run(['symbolic-ref', '--short', 'HEAD'])).trim();
  let base = head;
  let baseBranch: string | null = null;
  if (source === 'commits') {
    if (!head) throw new RpcError('not_found', '仓库还没有提交');
    base = await ref(head + '^1');
  }
  if (source === 'branch') {
    if (requested && !/^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$/u.test(requested)) invalid('基准分支名不合法');
    if (!head) throw new RpcError('not_found', '仓库还没有提交');
    for (const name of requested ? [requested] : ['origin/HEAD', 'main', 'master']) {
      const sha = await ref('refs/heads/' + name) ?? await ref('refs/remotes/' + name);
      if (sha) {
        base = await repo.mergeBase(sha, head);
        baseBranch = name;
        break;
      }
    }
    if (!baseBranch) throw new RpcError('not_found', '找不到基准分支，请填写已存在的分支名');
  }
  const temporary = source === 'uncommitted' || source === 'branch' ? await mkdtemp(join(tmpdir(), 'marina-diff-')) : null;
  try {
    const index = temporary ? join(temporary, 'index') : undefined;
    if (index) {
      if (await run(['ls-files', '--unmerged', '-z'])) throw new RpcError('conflict', '请先解决 Git 合并冲突');
      const actual = resolve(cwd, (await run(['rev-parse', '--git-path', 'index'])).trim());
      try {
        const original = await stat(actual);
        await copyFile(actual, index);
        // 保留 Git 的 racy-clean 检查。新索引的写入时间若晚于原件，同秒、同大小的修改会被误判成未变化。
        const timestamp = Math.max(1, Math.floor(original.mtimeMs / 1000) - 1);
        await utimes(index, timestamp, timestamp);
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      // 在临时索引标记新文件，既不写入用户的暂存区，也不把新文件内容写入对象库。
      await run(['add', '-N', '--', '.'], index);
    }
    const empty = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
    const exclusions: string[] = [];
    if (turn) {
      if (!turn.end_tree) throw new RpcError('unsupported', '尚无本回合结束快照，请在回合结束后刷新或查看未提交改动');
      base = turn.start_tree;
      if (turn.start_head !== turn.end_head) {
        // 关闭重命名识别，移动前后的两个路径都排除。字面路径不能解释为通配符。
        const changed = await run(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z',
          turn.start_head ?? empty, turn.end_head ?? empty, '--']);
        if (Buffer.byteLength(changed) > 64000 || changed.includes('\uFFFD')) {
          throw new RpcError('unsupported', '提交涉及的路径过多或无法识别，无法可靠区分本回合改动');
        }
        for (const path of changed.split('\0')) if (path) exclusions.push(':(exclude,top,literal)' + path);
      }
    }
    const range = [base ?? empty];
    if (turn?.end_tree) range.push(turn.end_tree);
    if (source === 'commits' && head) range.push(head);
    if (source === 'staged') range.unshift('--cached');
    const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--ignore-submodules=none'];
    const diffText = await run([...args, '--full-index', '--src-prefix=a/', '--dst-prefix=b/', ...range, '--', ...exclusions], index);
    if (diffText.split('\n').length > 30000) throw new RpcError('unsupported', '差异超过三万行，请在本地 Git 中分批查看');
    const names = parseDiffFiles('', await run([...args, '--name-status', '-z', ...range, '--', ...exclusions], index));
    const pkg = assembleChangePackage({ threadId, source, base, head: turn?.end_tree ?? head, diffText,
      evidence: { status: 'missing', checks: [], boundCheckpointId: null, generatedAt: Date.now(), expiredAt: null } });
    if (names.length !== pkg.diff.length) throw new RpcError('conflict', '变更列表与内容不一致，请刷新');
    for (const [i, entry] of names.entries()) {
      const file = pkg.diff[i]!;
      file.path = entry.path;
      file.oldPath = entry.oldPath ?? null;
      file.status = entry.status === 'copied' ? 'added' : entry.status;
    }
    // 工作区合并差异相同时，部分暂存的内容仍可能变化。
    const digest = createHash('sha256').update(JSON.stringify(turn ? [threadId, branch, pkg.hash, turn.turn] : [threadId, branch, pkg.hash]));
    if (source === 'uncommitted') digest.update(await run(['diff', '--cached', '--raw', '--no-abbrev', '-z', '--']));
    return { pkg, branch, head, base, hash: digest.digest('hex'), baseBranch, root: cwd,
      ...(turn ? { turn: { number: turn.turn, excluded: exclusions.length } } : {}) };
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

// 仅使用匹配的回合边界内的助手文本。不截取残缺说明来判断哪些文件被提及。
function turnNotes(ctx: AppContext, threadId: string, turn: number): string {
  const rows = ctx.orchestrator.store.db.raw.prepare(`
    SELECT json_extract(payload,'$.type') AS kind, json_extract(payload,'$.turnId') AS turn,
      CASE WHEN json_extract(payload,'$.type')='text.delta' THEN json_extract(payload,'$.text') END AS text
    FROM events WHERE stream_id=? ORDER BY seq DESC LIMIT 8192`).iterate(threadId);
  let ended = false;
  let size = 0;
  const chunks: string[] = [];
  for (const row of rows) {
    if (row.kind === 'turn.end') {
      if (ended || row.turn !== String(turn)) return '';
      ended = true;
    } else if (row.kind === 'turn.started') {
      return ended && row.turn === String(turn) ? redact(chunks.reverse().join('').trim()) : '';
    } else if (ended && typeof row.text === 'string') {
      size += row.text.length;
      if (size > 32768) return '';
      chunks.push(row.text);
    }
  }
  return '';
}

function checkSnapshot(hash: string, params: unknown) {
  if (textOf(recordOf(params), 'expectedHash') !== hash) throw new RpcError('conflict', '差异已变化，请刷新后重新审查');
}

function withComments<T>(ctx: AppContext, conn: Connection, params: RpcParams<'change.annotate' | 'change.resolveAnnotation' | 'change.sendAnnotations'>,
  action: (notes: ReturnType<typeof comments>, threadId: string) => T | Promise<T>): Promise<T> {
  return repository(ctx, conn, params, true, async (repo, threadId) => {
    const source = textOf(params, 'source');
    const snapshot = await readSnapshot(ctx, repo, threadId, source, optionalText(params, 'baseBranch', 256));
    checkSnapshot(snapshot.hash, params);
    return action(comments(ctx.orchestrator.store, snapshot, source), threadId);
  });
}

export const reviewHandlers: Handlers = {
  'git.preferences': (ctx, conn, params) => gitPreferences(ctx, conn, params, false),
  'git.savePreferences': (ctx, conn, params) => gitPreferences(ctx, conn, params, true),
  'change.verify': (ctx, conn, params) => repository(ctx, conn, params, true, async (repo, threadId) => {
    ctx.verification.control(threadId, repo.root, params);
    return {};
  }),
  'change.guide': async (ctx, conn, params) => {
    if (conn.transport || conn.sessionId || conn.restrictToThread !== undefined) throw new RpcError('permission_denied', 'AI 导览仅在本机开放');
    const { model, language } = recordOf(params);
    if (language !== 'en' && language !== 'zh') invalid('未知导览语言');
    const configured = guideModel();
    if (!configured || configured.model !== model) throw new RpcError('unsupported', '请检查本机导览模型配置并刷新');
    const snapshot = await reviewHandlers['change.get'](ctx, conn, params);
    checkSnapshot(snapshot.hash, params);
    const steps = await explainChanges(snapshot.pkg, configured, language);
    const current = await reviewHandlers['change.get'](ctx, conn, params);
    checkSnapshot(current.hash, params);
    return { steps };
  },
  'change.describe': async (ctx, conn, params) => {
    const { source, style } = recordOf(params);
    if (source !== 'staged' && source !== 'branch') invalid('请选择已暂存或分支对比');
    if (style !== 'plain' && style !== 'conventional') invalid('未知说明风格');
    const snapshot = await reviewHandlers['change.get'](ctx, conn, params);
    checkSnapshot(snapshot.hash, params);
    const { pkg, branch, baseBranch } = snapshot;
    if (!pkg.diff.length) invalid('没有可生成说明的改动');
    const text = composeDescription({
      kind: source === 'staged' ? 'commit' : 'pull-request', style,
      files: parseFiles(snapshot, false),
      evidence: pkg.evidence, verificationSummaryOnly: true, verifying: !!pkg.verification?.running,
      riskFlags: pkg.riskFlags, unresolvedAnnotations: pkg.annotations.filter(a => !a.resolved).length,
      ...(branch && baseBranch ? { branch, baseBranch } : {}),
      ...(source === 'branch' ? { summary: '范围为分支对比，包含工作区未提交的改动。验证状态针对当前工作区。' } : {}),
    });
    return { text };
  },
  'change.get': (ctx, conn, params) => repository(ctx, conn, params, false, async (repo, threadId) => {
    const source = textOf(params, 'source');
    const snapshot = await readSnapshot(ctx, repo, threadId, source, optionalText(params, 'baseBranch', 256));
    await Promise.all([
      ctx.verification.decorate(repo, snapshot, source, !conn.transport && !conn.sessionId),
      markOverlap(ctx, snapshot),
    ]);
    snapshot.pkg.pr = linkedPr(ctx, threadId);
    const thread = ctx.orchestrator.getThread(threadId);
    if (!conn.transport && conn.sessionId === undefined && thread && !thread.isArchived) {
      const canSquash = snapshot.pkg.pr?.state === 'open' && /^https:\/\/(github|gitlab)\.com\//.test(snapshot.pkg.pr.url);
      if (source === 'branch' || source === 'staged' || canSquash) {
        const { preferences } = projectGitOptions(ctx.orchestrator.store.db, thread.projectId ?? repo.root);
        if (canSquash && preferences.preselectSquash) snapshot.preselectSquash = true;
        if (source === 'branch' || source === 'staged') snapshot.draftStyle = source === 'branch' ? preferences.prStyle : preferences.commitStyle;
      }
      snapshot.issues = linkedIssues(ctx.orchestrator.store.db, threadId);
      snapshot.remotes = (await git(['remote'], { cwd: repo.root })).stdout.split('\n').filter(Boolean);
    }
    const model = !conn.transport && !conn.sessionId ? guideModel()?.model : undefined;
    if (snapshot.pkg.diff.length) snapshot.guide = { steps: guideSteps(snapshot.pkg), ...(model ? { model } : {}) };
    if (snapshot.turn) snapshot.pkg.agentNotes = turnNotes(ctx, threadId, snapshot.turn.number);
    snapshot.pkg.annotations = comments(ctx.orchestrator.store, snapshot, source).list;
    return snapshot;
  }),
  'change.annotate': (ctx, conn, params) => withComments(ctx, conn, params, notes => notes.create(params)),
  'change.resolveAnnotation': (ctx, conn, params) => withComments(ctx, conn, params, notes => notes.resolve(params)),
  'change.previewAnnotations': (ctx, conn, params) => repository(ctx, conn, params, false, async (repo, threadId) => {
    const source = textOf(params, 'source');
    const snapshot = await readSnapshot(ctx, repo, threadId, source, optionalText(params, 'baseBranch', 256));
    checkSnapshot(snapshot.hash, params);
    return { text: comments(ctx.orchestrator.store, snapshot, source).compose(params.annotationIds) };
  }),
  'change.sendAnnotations': (ctx, conn, params) => withComments(ctx, conn, params, async (notes, threadId) => {
    const thread = ctx.orchestrator.getThread(threadId);
    if (!thread || thread.provider.capabilities.output !== 'structured') throw new RpcError('unsupported', '不能把审查意见作为终端命令执行');
    if (thread.status === 'waiting' || ctx.orchestrator.store.listOpenInboxItems(threadId).length) {
      throw new RpcError('conflict', '请先处理当前线程中的待办');
    }
    const text = notes.compose(params.annotationIds);
    const key = textOf(params, 'clientMessageId');
    const commandId = 'review-' + createHash('sha256').update(JSON.stringify([threadId, key, params.annotationIds])).digest('hex');
    const result = await ctx.orchestrator.execute({ type: 'thread.send', threadId, text, commandId,
      ...(thread.status === 'running' ? { followUp: 'queue' } : {}) });
    if (!result.ok) throw new RpcError(result.error.code, result.error.message);
    return { accepted: true, commandId, warning: result.warning };
  }),
  'git.unstage': (ctx, conn, params) => repository(ctx, conn, params, true, (repo, id) => updateIndex(repo, id, params, true)),
  'git.stage': (ctx, conn, params) => repository(ctx, conn, params, true, (repo, id) => updateIndex(repo, id, params, false)),
  'git.prWatch': async (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined || conn.transport || conn.sessionId) throw new RpcError('permission_denied', '只能在本机管理 PR 监视');
    const id = textOf(recordOf(params), 'threadId');
    if (params.action !== 'start') return ctx.prWatch.configure(id, params);
    return repository(ctx, conn, params, true, async () => ctx.prWatch.configure(id, params));
  },
  'git.previewSquash': (ctx, conn, params) => repository(ctx, conn, params, true, (_, id) => previewSquash(ctx, id, params)),
  'git.prRead': (ctx, conn, params) => repository(ctx, conn, params, true, async (_, id) => readDocument(ctx, id, params)),
  'git.prPrompt': (ctx, conn, params) => repository(ctx, conn, params, true, async (_, id) => agentPrompt(ctx, id, params)),
  'git.prAsk': (ctx, conn, params) => repository(ctx, conn, params, true, async (_, id) => askAgent(ctx, id, params)),
  'git.prDraft': (ctx, conn, params) => repository(ctx, conn, params, true, async (_, id) => agentDraft(ctx, id, params)),
  'git.prPreview': (ctx, conn, params) => repository(ctx, conn, params, true, async (_, id) => previewEdit(ctx, id, params)),
  'git.prApply': (ctx, conn, params) => repository(ctx, conn, params, true, async (_, id) => applyEdit(ctx, id, params)),
  'git.autoMerge': async (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined || conn.transport || conn.sessionId) throw new RpcError('permission_denied', '只能在本机管理自动合并');
    const id = textOf(recordOf(params), 'threadId');
    if (params.action === 'status') return ctx.autoMerge.status(id);
    if (params.action === 'cancel') return ctx.autoMerge.cancel(id, params.jobId);
    if (params.action !== 'start') invalid('未知自动合并操作');
    return repository(ctx, conn, params, true, repo => armAutoMerge(ctx, id, params, () => mergeSnapshot(ctx, repo, id),
      task => withRepository(ctx, id, true, current => task(() => mergeSnapshot(ctx, current, id)))));
  },
  'git.mergePr': (ctx, conn, params) => repository(ctx, conn, params, true, (repo, id) =>
    mergePr(ctx, id, params, () => mergeSnapshot(ctx, repo, id))),
  'git.refreshPr': (ctx, conn, params) => repository(ctx, conn, params, true, (_, id) => refreshPr(ctx, id, params)),
  'git.previewRepair': (ctx, conn, params) => repository(ctx, conn, params, true, async (_, id) => ({ text: repairText(ctx, id, params) })),
  'git.sendRepair': (ctx, conn, params) => repository(ctx, conn, params, true, (_, id) => sendPrRepair(ctx, id, params)),
  'git.publishPlan': (ctx, conn, params) => repository(ctx, conn, params, true, (repo, id) => planPublish(ctx, repo, id, params)),
  'git.cancelPublish': (ctx, conn, params) => repository(ctx, conn, params, true, async (_, id) => {
    cancelPublish(ctx, id, params);
    return {};
  }),
  'git.push': (ctx, conn, params) => repository(ctx, conn, params, true, async (repo, id) => {
    const result = await executePublish(ctx, repo, id, params, false);
    return { branch: result.branch };
  }),
  'git.createPr': (ctx, conn, params) => repository(ctx, conn, params, true, async (repo, id) => {
    const result = await executePublish(ctx, repo, id, params, true);
    return { pr: result.pr! };
  }),
  'git.commit': (ctx, conn, params) => repository(ctx, conn, params, true, async (repo, threadId) => {
    const message = textOf(params, 'message', 8000).trim();
    if (!message) invalid('请填写提交说明');
    const current = await review(repo, threadId, 'staged');
    checkSnapshot(current.hash, params);
    if (!current.pkg.diff.length) throw new RpcError('conflict', '暂存区没有可提交的更改');
    return { commitSha: await repo.commit(message) };
  }),
};
