import type { FirstRunStep, OnboardingView, ScanSummary, Transport, TransportError } from '../../lib/transport.ts';
import type { welcomeMessages } from './messages.ts';

export const order: FirstRunStep[] = ['disclose', 'scan', 'project', 'firstMessage'];
export const isHost = (t: Pick<Transport, 'kind' | 'connectionState' | 'session' | 'supports'>) =>
  t.kind === 'live' && t.connectionState === 'online' && t.session === null &&
  t.supports('onboarding.get') && t.supports('onboarding.firstMessage') && t.supports('onboarding.dismiss');

export function candidates(summary: ScanSummary) {
  const keys = new Set([...summary.usable, ...(summary.selectable ?? [])]);
  return summary.agents.filter(a => keys.has(a.id) && !['notInstalled', 'notLoggedIn', 'overrideInvalid', 'unsupportedVersion'].includes(a.status));
}

export function currentStep(view: OnboardingView, results: boolean) {
  return results && view.next === 'project' && view.state?.scan ? 'scan' : view.next;
}

export function errorKey(error: Pick<TransportError, 'code' | 'data'>): keyof typeof welcomeMessages['en'] {
  const reason = (error.data as { reason?: string } | null)?.reason;
  if (reason === 'E_DESTINATION_EXISTS') return 'exists';
  if (reason === 'E_CLONE_FAILED' || reason === 'E_TIMEOUT') return 'cloneFail';
  switch (error.code) {
    case 'conflict': return 'conflict';
    case 'invalid_params': return 'invalid';
    case 'not_found': return 'missing';
    case 'outcome_unknown':
    case 'offline': return 'disconnected';
    default: return 'error';
  }
}

export function joinFolder(root: string, name: string) {
  return root.replace(/[\\/]+$/, '') + (root.startsWith('/') ? '/' : '\\') + name;
}

export function threadRoute(id: string) {
  return '/threads/' + encodeURIComponent(id);
}
