import type { ImSignal, ImSignalCode } from '@marina/contracts';

const known=new Set<ImSignalCode>(['bad-signature','stale-timestamp','malformed','decrypt-failed','unconfigured',
  'challenge','ignored','noActor','chat','sender','approver','command','cardsOff','duplicate','rateLimited',
  'accepted','held','offline','forwarded','invalidRun','compressed','tooLarge','proxy','wrongRoute']);
const lifetime=15*60_000;

/** Never relay headers, request content, chat/user IDs or opaque text as diagnostic evidence. */
export function readSignal(value:unknown,now:number):ImSignal|undefined {
  const v=value as ImSignal|null;
  if (!v || !known.has(v.code) || !Number.isSafeInteger(v.at) || v.at>now+30_000 || now-v.at>=lifetime) return;
  return {code:v.code,at:v.at};
}

/** At most one in-memory observation per configured route. Only a matching revision can read it. */
export class CallbackSignals {
  private readonly latest=new Map<string,{revision:string;signal:ImSignal}>();
  note(id:string,revision:string,code:ImSignalCode,at:number) {
    this.latest.set(id,{revision,signal:{code,at}});
  }
  last(id:string,revision:string,now:number) {
    const latest=this.latest.get(id);
    if (latest?.revision!==revision) return;
    const signal=readSignal(latest.signal,now);
    if (!signal) this.clear(id);
    return signal;
  }
  clear(id:string) { this.latest.delete(id); }
}
