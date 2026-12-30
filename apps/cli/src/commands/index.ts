/**
 * 命令树。各组命令与根上的 rpc、serve 共用上下文和回执。
 * main.ts 只认这里列出来的东西，所以新加一条命令只需要写一个 Leaf 再登记进来。
 */
import type { Leaf } from '../context.ts';
import * as env from './env.ts';
import * as pair from './pair.ts';
import { rpc } from './rpc.ts';
import { serve } from './serve.ts';
import * as threads from './threads.ts';
import { delegationGroup } from './delegate.ts';
import { checkpointGroup, workspaceGroup } from './workspace.ts';

export interface Group {
  name: string;
  summary: string;
  usage: string;
  detail: string[];
  leaves: Leaf[];
}

export const GROUPS: Group[] = [
  { name: 'pair', ...pair.group, leaves: pair.leaves },
  { name: 'env', ...env.group, leaves: env.leaves },
  { name: 'thread', ...threads.threadGroup, leaves: threads.threadLeaves },
  { name: 'inbox', ...threads.inboxGroup, leaves: threads.inboxLeaves },
  delegationGroup,
  checkpointGroup,
  workspaceGroup,
];

export const ROOT: Leaf[] = [rpc, serve];

export const allLeaves = (): Leaf[] => [...GROUPS.flatMap((group) => group.leaves), ...ROOT];

/** 命令词里最长的那条能对上的命令。 */
export function findLeaf(words: readonly string[]): Leaf | null {
  let found: Leaf | null = null;
  for (const leaf of allLeaves()) {
    if (leaf.path.length <= words.length && leaf.path.every((word, index) => word === words[index])) {
      if (found === null || leaf.path.length > found.path.length) found = leaf;
    }
  }
  return found;
}
