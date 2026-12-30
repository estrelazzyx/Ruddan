import type { ThreadSummary } from '@marina/contracts';
import type { Transport } from '../../../lib/transport.ts';
import { changeKind, fromThread, sameSource, type ModelChoice, type ModelSource } from '../models/choice.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';

/** Only a choice made in this side chat is staged. Never store permission in this record. */
interface Proposal { base: string; choice: ModelChoice; source: ModelSource }
export function useSideModel(client: Transport, view: ThreadSummary, fresh: boolean, chooseAgent: boolean) {
  const initial = fromThread(view);
  const origin = { ...initial, label:view.provider.label, capabilities:view.provider.capabilities };
  const identity = JSON.stringify([view.id, initial.driverId, initial.instanceId, initial.model, initial.effort]);
  const [proposal, set] = useVisitState<Proposal | null>('model', null, (fresh ? 'new-side.' : 'side.') + view.id, 'thread');
  const switching = !fresh && client.supports('thread.previewSwitch') && client.supports('thread.switchProvider');
  const variant = fresh && chooseAgent ? 'create' : switching ? 'switch' : 'turn';
  const candidate = proposal?.choice ?? initial;
  const kind = changeKind(initial,candidate,view.provider.capabilities);
  const changed = kind !== 'same';
  const direct = fresh && chooseAgent && changed;
  const preview = !fresh && kind === 'preview';
  const stale = !!proposal && changed && (proposal.base !== identity || (!direct && !switching && kind === 'preview'));
  const source = !stale && proposal && changed ? proposal.source : origin;
  const available = variant !== 'turn' || origin.capabilities.supportsTurnModel || origin.capabilities.supportsTurnEffort;
  const canTransfer = !preview || sameSource(initial,candidate) || view.mode === 'supervised';
  const pick = (choice: ModelChoice, source: ModelSource) =>
    set(changeKind(initial,choice,view.provider.capabilities) === 'same' ? null : { base:identity, choice, source });
  const deliver = async (message: {threadId:string; clientMessageId:string; text:string}) => {
    if (preview) {
      const target = { ...candidate, history:'auto' as const, maxChars:8192 };
      const checked = await client.call('thread.previewSwitch', {threadId:message.threadId, target});
      return client.call('thread.switchProvider',{...message, target, expectedVersion:checked.version});
    }
    if (direct || !changed) return client.call('thread.send',message);
    return client.call('thread.send',{...message,
      ...(candidate.model && candidate.model !== view.model && {model:candidate.model}),
      ...((candidate.effort || (view.effort && view.model === candidate.model)) && {effort:candidate.effort ?? null}),
    });
  };
  return {
    base:identity, picker:{variant, value:candidate, current:source} as const, changed, available, pick, deliver, preview, stale,
    source, canTransfer, clear:() => set(null), agent:direct ? candidate : undefined,
  };
}
