import { createHash } from 'node:crypto';
import { RpcError, type Annotation, type RpcResult, type RpcParams } from '@marina/contracts';
import { redact } from '@marina/git-core';
import { annotate, composeAnnotationMessage, followAnnotation, ReviewError, type AnchoredAnnotation, type ParsedFile } from '@marina/review-core';
import { invalid, optionalInt, recordOf, textOf } from './params.ts';
import type { Store } from './store.ts';

type Snapshot = RpcResult<'change.get'>;
type Row = { anchor: string; command_id: string; resolved: number };

// 定位只需要比较内容是否相同。数据库中只保存逐行摘要，回传时再从当前差异提取代码。
export function parseFiles(snapshot: Snapshot, digest: boolean): ParsedFile[] {
  return snapshot.pkg.diff.map(file => ({
    ...file, kind: file.status, oldMode: null, newMode: null,
    hunks: file.hunks.map(hunk => ({
      ...hunk, heading: null,
      lines: hunk.lines.map(line => ({
        ...line, noNewline: false,
        text: digest ? createHash('sha256').update(line.text.trim()).digest('hex') : line.text,
      })),
    })),
  }));
}

function visible(a: AnchoredAnnotation, location: Annotation['location'] = 'attached'): Annotation {
  const { id, path, side, line, endLine, body, resolved, createdAt } = a;
  return { id, path, side, line, endLine, body, resolved, createdAt, location };
}

export function comments(store: Store, snapshot: Snapshot, source: string) {
  const db = store.db.raw;
  const threadId = snapshot.pkg.threadId;
  const scope = JSON.stringify([source, snapshot.turn?.number ?? snapshot.baseBranch]);
  const rows = db.prepare('SELECT anchor, command_id, resolved FROM review_annotations WHERE thread_id=? AND scope=? ORDER BY rowid')
    .all(threadId, scope) as unknown as Row[];
  let digests: ParsedFile[] | undefined;
  const fingerprints = () => digests ??= parseFiles(snapshot, true);
  const located = rows.map(row => {
    const original = JSON.parse(row.anchor) as AnchoredAnnotation;
    return followAnnotation({ ...original, resolved: !!row.resolved }, fingerprints());
  });
  return {
    list: located.map(({ annotation, state }) => visible(annotation, state)),
    create(params: RpcParams<'change.annotate'>) {
      const command = textOf(params, 'commandId');
      const prior = rows.findIndex(row => row.command_id === command);
      if (prior >= 0) {
        const item = located[prior]!;
        return { annotation: visible(item.annotation, item.state) };
      }
      const value = recordOf(params.annotation);
      const line = optionalInt(value, 'line', 1, 2 ** 31 - 1);
      const side = value.side;
      if (!line || (side !== 'new' && side !== 'old')) invalid('请选择有效的行号和侧边');
      const endLine = optionalInt(params, 'endLine', line, line + 49) ?? line;
      try {
        const note = annotate({ path: textOf(value, 'path', 4096), line, side, body: textOf(value, 'body', 4000) }, fingerprints(), { endLine });
        db.prepare('INSERT INTO review_annotations(thread_id, scope, id, command_id, anchor) VALUES (?, ?, ?, ?, ?)')
          .run(threadId, scope, note.id, command, JSON.stringify(note));
        return { annotation: visible(note) };
      } catch (error) {
        if (error instanceof ReviewError) invalid(error.message);
        throw error;
      }
    },
    resolve(params: RpcParams<'change.resolveAnnotation'>) {
      if (typeof params.resolved !== 'boolean') invalid('resolved 必须为布尔值');
      const result = db.prepare('UPDATE review_annotations SET resolved=? WHERE thread_id=? AND scope=? AND id=?')
        .run(Number(params.resolved), threadId, scope, textOf(params, 'annotationId'));
      if (!result.changes) throw new RpcError('not_found', '找不到这条批注');
      return {};
    },
    compose(ids: unknown) {
      if (!Array.isArray(ids) || !ids.length || ids.length > 30 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
        invalid('请选择 1 至 30 条不同的批注');
      }
      const selected = located.map(item => item.annotation).filter(note => ids.includes(note.id) && !note.resolved);
      if (selected.length !== ids.length) throw new RpcError('conflict', '批注不存在或已经解决，请刷新');
      const batch = composeAnnotationMessage(selected, { files: parseFiles(snapshot, false), redact });
      if (batch.deferred.length || batch.text.length > 20000) invalid('批注和代码合计过长，请减少本次选择');
      // 暂存区和提交快照可能与当前工作区不同，告知智能体行号所指的版本。
      const version = source === 'staged' ? '暂存区' : source === 'commits' ? '提交 ' + snapshot.head : '当前工作区';
      return batch.text.replace('行号对应当前工作区里的文件', '行号对应' + version + '里的文件');
    },
  };
}
