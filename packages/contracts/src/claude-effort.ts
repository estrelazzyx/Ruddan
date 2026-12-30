// https://code.claude.com/docs/en/model-config#adjust-effort-level
// “默认”和别名交由当前 Claude Code 解析，不在客户端将它们钉到某一个版本。
// ultracode 是额外的工作流开关，不属于推理档位。
// 只提供候选 ID，不代表当前账号已获得访问权。精确版本先于跟随程序更新的别名。
// https://platform.claude.com/docs/en/models/overview
export const claudeModelIDs: readonly string[] = Object.freeze([
  'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5',
  'claude-haiku-5-5', 'claude-fable-5-2',
  'sonnet', 'opus', 'haiku', 'fable',
]);

const full: readonly string[] = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const classic: readonly string[] = Object.freeze(['low', 'medium', 'high', 'max']);

export function claudeEffortLevels(model?: string | null): readonly string[] {
  const value = (model ?? 'default').toLowerCase().replace(/\[1m\]$/, '');
  if (/^(default|opus|sonnet|haiku|fable)$/.test(value)) return full;
  const match = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[-.](\d{1,2}))?(?:-\d{8})?$/.exec(value);
  if (!match) return [];
  const [, family, major, minor] = match;
  const version = Number(major) * 100 + Number(minor ?? 0);
  if (family === 'fable' || (family === 'opus' && version >= 407) || (family === 'sonnet' && version >= 500)
      || (family === 'haiku' && version >= 505)) return full;
  return version === 406 && (family === 'opus' || family === 'sonnet') ? classic : [];
}
