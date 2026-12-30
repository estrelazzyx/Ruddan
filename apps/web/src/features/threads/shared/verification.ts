import type { EvidenceStatus } from '@marina/contracts';
import type { Tone } from '@marina/ui';

type Verification = EvidenceStatus | 'running';
const checks = {
  running: ['正在验证', 'Checking', 'accent', 'Checking the workspace. The result will appear here.'],
  missing: ['无验证证据', 'No evidence', 'warning', 'No evidence. Check the project settings and working tree.'],
  skipped: ['验证已跳过', 'Skipped', 'warning', 'Verification skipped. No evidence available.'],
  failed: ['验证失败', 'Checks failed', 'danger', 'Verification failed. Review the check output.'],
  expired: ['验证已过期', 'Out of date', 'warning', 'Verification expired. Run the checks again.'],
  passed: ['验证通过', 'Verified', 'success', 'Checks passed. Ready for review.'],
} as const satisfies Record<Verification, readonly [string, string, Tone, string]>;

export function checkState(reason: string | null | undefined, en: boolean) {
  if (!reason?.startsWith('verify:')) return null;
  const status = reason.slice(7) as Verification;
  if (!Object.hasOwn(checks, status)) return null;
  const values = checks[status];
  return { status, label: values[en ? 1 : 0], tone: values[2], description: values[3] };
}
