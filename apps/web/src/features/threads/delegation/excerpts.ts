import type { ThreadEvent } from '../../../lib/transport.ts';
import { buildBlocks } from '../detail/blocks.ts';

export type Excerpt = { seq: number; speaker: 'user' | 'assistant'; text: string };

// Only the visible chat's text is available. Pick from a snapshot so a streaming reply cannot
// silently extend an excerpt that is being checked. Never include raw tool or approval payloads.
export function recentExcerpts(thread: string, events: readonly ThreadEvent[]): Excerpt[] {
  const rows = buildBlocks(events.filter(row => row.threadId === thread));
  const choices: Excerpt[] = [];
  for (let n = rows.length - 1; n >= 0 && choices.length < 20; n--) {
    const row = rows[n]!;
    if ((row.kind === 'user' || row.kind === 'assistant') && row.text.trim()) {
      choices.push({ seq: row.seq, speaker: row.kind, text: row.text });
    }
  }
  return choices;
}

export function appendExcerpt(draft: string, title: string, text: string) {
  if (!text.trim()) return draft;
  const quote = [title, ...text.trim().split(/\r\n?|\n/)].map(line => '> ' + line).join('\n');
  if (draft.trimEnd().endsWith(quote)) return draft;
  return draft + (draft ? '\n\n' : '') + quote + '\n\n';
}
