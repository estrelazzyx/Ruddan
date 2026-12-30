// Codex model/list 的离线候选。保持现有菜单顺序，未知模型与程序默认值不猜测档位。
const range = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const six = Object.freeze(range.slice(0, 6));
const five = Object.freeze(range.slice(0, 5));
const models = new Map<string, readonly string[]>([
  ['gpt-6.3-astra', range],
  ...['6.2-sol', '6.2-astra', '6-astra', '6.1-sol', '6.1-terra', '6-sol', '5.6-sol', '5.6-terra']
    .map((id): [string, readonly string[]] => ['gpt-' + id, six]),
  ['gpt-6-luna', five], ['gpt-5.6-luna', five], ['gpt-5.5', Object.freeze(range.slice(0, 4))],
]);

export const codexModelIDs = Object.freeze([...models.keys()]);

export function codexEffortLevels(model?: string | null): readonly string[] {
  return model ? models.get(model) ?? [] : [];
}
