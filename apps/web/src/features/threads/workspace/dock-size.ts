export const dockDefault: Record<string, number> = {
  agent: 53, user: 53, browser: 56, files: 49, diff: 55, pr: 44, side: 45, tasks: 49,
};

export function dockSize(width: number, height: number, wanted: number) {
  // 在两个可编辑窗格不足以水平排开时，上下分区。两个方向都保留调整空间。
  const stacked = width > 0 && width < 600;
  const extent = stacked ? height : width;
  if (!extent) return {stacked, min:30, max:70, actual:wanted};
  const min = Math.min(stacked ? 48 : 50, Math.max(24, Math.ceil((stacked ? 215 : 300) * 100 / extent)));
  const max = Math.max(stacked ? 52 : min, Math.min(75, Math.floor(100 - (stacked ? 206 : 324) * 100 / extent)));
  return {stacked, min, max, actual: Math.min(max, Math.max(min, wanted))};
}

export function dockPreference(tool: string, stacked: boolean) {
  if (stacked) return 'ruddan.dock.height.' + tool;
  if (tool === 'agent' || tool === 'user') return 'ruddan.terminal.width';
  return 'ruddan.dock.width.' + tool;
}
