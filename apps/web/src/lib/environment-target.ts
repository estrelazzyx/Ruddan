/** 只有完全没指定目标时才使用当前环境。空值和多个来源均保留为无效目标。 */
export function environmentTarget(query: URLSearchParams): string | null {
  const targets = query.getAll('env');
  if (!targets.length) return null;
  return targets.length === 1 ? targets[0]! : '';
}
