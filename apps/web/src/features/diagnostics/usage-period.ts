export const MAX_RETENTION = 365;
export type Period = 7 | 30 | 90 | 'full';

export function validRetention(days: unknown): days is number {
  return typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= MAX_RETENTION;
}

export function usagePeriod(selected: Period, retention?: number) {
  const presets = [7, 30, 90] as const;
  if (!validRetention(retention)) return { ranges: [...presets], days: selected === 'full' ? 30 : selected };
  const ranges: number[] = presets.filter(days => days < retention);
  ranges.push(retention);
  return { ranges, days: selected === 'full' ? retention : Math.min(retention, selected) };
}

export function retentionEdit(current: number, text: string, acknowledged: boolean) {
  const days = Number(text);
  if (!/^\d+$/.test(text) || !validRetention(days)) return { days: null, shorter: false, canSave: false };
  const shorter = days < current;
  return { days, shorter, canSave: days !== current && (!shorter || acknowledged) };
}
