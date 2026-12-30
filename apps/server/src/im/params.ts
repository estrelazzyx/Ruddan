import type { ImRevision } from '@marina/contracts';
import { recordOf, textOf } from '../params.ts';

export function revision(value: unknown): ImRevision {
  const p = recordOf(value);
  return { id:textOf(p,'id'), expectedRevision:textOf(p,'expectedRevision') };
}
