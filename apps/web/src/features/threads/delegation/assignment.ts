// 只有本地草稿接收了内容才清掉原指令。选中引用没有 command，永不改主输入框。
export interface AssignmentOffer {
  text: string;
  command?: string;
}

export function joinAssignment(draft: string, text: string) {
  if (!text.trim()) return draft;
  if (!draft.trim()) return text;
  if (draft.trim() === text.trim() || draft.trimEnd().endsWith('\n\n' + text.trim())) return draft;
  return draft.trimEnd() + '\n\n' + text;
}
