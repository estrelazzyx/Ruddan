// 只查当前可见的记录。打开侧栏里的查找时，不能误用主对话。
type Target = { open: (text?: string) => void; close: () => void };
const mounted = new WeakMap<Element, Target>();
let active: Target | undefined;

export function attachFind(node: Element, open: Target['open'], close: Target['close']) {
  const target = { open, close };
  mounted.set(node, target);
  return () => {
    if (active === target) active = undefined;
    mounted.delete(node);
  };
}

export function findMessages(source: Element | null = null, text?: string): boolean {
  const pane = source?.closest('[data-workspace-panel], .m-thread__tool-sheet');
  const log = source?.closest('.m-related');
  const region = log ?? pane;
  const area = region ? region.querySelectorAll('.m-related__scroll') : document.querySelectorAll('.m-thread .m-transcript');
  if (area.length !== 1 || !area[0]!.getClientRects().length) return false;
  const target = mounted.get(area[0]!);
  if (!target) return false;
  if (active && target !== active) active.close();
  active = target;
  target.open(text);
  return true;
}
