export const agents = ['codex', 'claude'] as const;

export function historyProvider(value: unknown): value is (typeof agents)[number] {
  return agents.some(provider => provider === value);
}
