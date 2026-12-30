import { invalid, recordOf } from '../params.ts';

export function checked(raw: unknown, fields: string[]) {
  const p = recordOf(raw);
  if (Object.keys(p).some(key => !fields.includes(key))) invalid('包含不支持的任务设置。');
  return p;
}
