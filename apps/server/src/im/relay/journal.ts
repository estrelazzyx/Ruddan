import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { PlatformEvent } from '@marina/im-gateway';
import { BATCH_BYTES, DAY, MAX_WAITING, eventKeys, installation, type Delivery, type Policy, type RequestCopy } from './protocol.ts';
import type { ReceiverRoute } from './config.ts';

type Actor = Pick<PlatformEvent,'userId'|'chatId'|'topicId'>;
type Packet = Pick<Delivery,'raw'|'private'>;
type Authorization = {policy:Policy; at:number};

/** 自托管收件机单独的私有 SQLite。平台凭据、令牌不进库，正文在落盘前用独立绑定密钥保护。 */
export class Journal {
  private readonly db:DatabaseSync;
  private readonly keys=new Map<string,Buffer>();
  private readonly scopes=new Map<string,string>();
  constructor(file:string, routes:ReceiverRoute[]) {
    this.db=new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=2000');
    this.db.exec("CREATE TABLE IF NOT EXISTS owners (binding TEXT PRIMARY KEY,at INTEGER NOT NULL,payload BLOB NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS retired (binding TEXT NOT NULL,revision TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(binding,revision));" +
      "CREATE TABLE IF NOT EXISTS deliveries (binding TEXT NOT NULL, event TEXT NOT NULL, source TEXT, actor TEXT NOT NULL, " +
      "id TEXT PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL, payload BLOB, UNIQUE(binding,event), UNIQUE(binding,source));" +
      'CREATE INDEX IF NOT EXISTS pending_by_binding ON deliveries(binding,state,at);');
    for (const route of routes) {
      this.keys.set(route.id, Buffer.from(hkdfSync('sha256',route.token,route.id,'ruddan/receiver/storage/1',32)));
      this.scopes.set(route.id,installation(route.token,route.credentials,'receiver-scope-v1'));
    }
    for (const row of this.db.prepare('SELECT binding FROM owners').all()) {
      const id=String(row.binding);
      if (this.keys.has(id)) {
        try { this.owner(id); }
        catch { this.close(); throw new Error('收件机令牌与已有队列不匹配，请在轮换前用原令牌完成核对。'); }
      }
    }
  }

  private seal(id:string,context:string,value:unknown) {
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',this.keys.get(id)!,iv);
    cipher.setAAD(Buffer.from(context));
    const data=cipher.update(JSON.stringify(value),'utf8');
    return Buffer.concat([iv,data,cipher.final(),cipher.getAuthTag()]);
  }
  private unseal<T>(id:string,context:string,value:Uint8Array):T {
    const d=createDecipheriv('aes-256-gcm',this.keys.get(id)!,value.subarray(0,12));
    d.setAAD(Buffer.from(context));
    d.setAuthTag(value.subarray(-16));
    return JSON.parse(Buffer.concat([d.update(value.subarray(12,-16)),d.final()]).toString('utf8'));
  }
  private atomic(fn:()=>void) {
    this.db.exec('BEGIN IMMEDIATE');
    try { fn();this.db.exec('COMMIT'); }
    catch (e) { this.db.exec('ROLLBACK');throw e; }
  }

  owner(id:string):Authorization|undefined {
    const row=this.db.prepare('SELECT * FROM owners WHERE binding=?').get(id);
    if (!row) return;
    const value=this.unseal<{scope:string;policy:Policy}>(id,'policy',row.payload as Uint8Array);
    // 更换平台账号后，必须由持有相同新凭据的主机先建立授权。
    if (!value.scope || value.scope!==this.scopes.get(id)) return;
    return {at:Number(row.at),policy:value.policy};
  }

  register(id:string,policy:Policy,at:number) {
    if (this.db.prepare('SELECT 1 FROM retired WHERE binding=? AND revision=?').get(id,policy.revision)) {
      throw new Error('该版本的收件授权已失效。');
    }
    const old=this.owner(id);
    if (old && old.policy.revision===policy.revision && old.at>at-60_000 &&
        JSON.stringify(old.policy)===JSON.stringify(policy)) return;
    this.atomic(()=>{
      if (!old || old.policy.revision!==policy.revision || old.policy.platform!==policy.platform) {
        if (old) this.retire(id,old.policy.revision,at);
        this.redact(id);
      }
      if (policy.private && !old?.policy.private) this.makePrivate(id);
      const payload=this.seal(id,'policy',{scope:this.scopes.get(id),policy});
      this.db.prepare('INSERT OR REPLACE INTO owners VALUES(?,?,?)').run(id,at,payload);
    });
  }

  private makePrivate(id:string) {
    const save=this.db.prepare("UPDATE deliveries SET payload=? WHERE binding=? AND id=?");
    for (const row of this.db.prepare('SELECT id,payload FROM deliveries WHERE binding=? AND payload IS NOT NULL').all(id)) {
      const key=String(row.id);
      const packet=this.unseal<Packet>(id,key,row.payload as Uint8Array);
      if (!packet.private) save.run(this.seal(id,key,{...packet,private:true}),id,key);
    }
  }

  private retire(id:string,revision:string,at:number) {
    this.db.prepare('INSERT OR IGNORE INTO retired VALUES(?,?,?)').run(id,revision,at);
  }

  forget(id:string,revision:string,at:number) {
    const current=this.owner(id)?.policy.revision===revision;
    this.atomic(()=>{
      this.retire(id,revision,at);
      if (!current) return;
      this.redact(id);
      this.db.prepare('DELETE FROM owners WHERE binding=?').run(id);
    });
    return current;
  }

  private redact(id:string) {
    this.db.prepare("UPDATE deliveries SET payload=NULL,state='done' WHERE binding=? AND payload IS NOT NULL").run(id);
  }

  prune(now:number) {
    this.db.prepare("UPDATE deliveries SET payload=NULL,state='done' WHERE payload IS NOT NULL AND at<=?").run(now-DAY);
    this.db.prepare('DELETE FROM deliveries WHERE at<=?').run(now-7*DAY);
    this.db.prepare('DELETE FROM retired WHERE at<=?').run(now-7*DAY);
    // 24 小时按收件时刻计，不能在主机授权到期时提前清掉最后一批已经承诺保管的任务。
    this.db.prepare('DELETE FROM owners WHERE at<=? AND NOT EXISTS (SELECT 1 FROM deliveries d '+
      'WHERE d.binding=owners.binding AND d.payload IS NOT NULL)').run(now-DAY);
  }

  private actor(id:string,event:Actor) {
    return createHmac('sha256',this.keys.get(id)!).update(JSON.stringify([
      event.userId,event.chatId,event.topicId??null,
    ])).digest('hex');
  }

  /** 给迟到的回执复查原编号是否还能撤回，不解密或读取派活正文。 */
  deliveryState(id:string,key:string,now:number) {
    const state=this.db.prepare('SELECT state FROM deliveries WHERE binding=? AND id=? AND at>?')
      .get(id,key,now-DAY)?.state;
    return state==='waiting' || state==='offered' || state==='done' ? state : undefined;
  }

  /** 与领取使用相同的有效期，不能等下一轮清理后才释放名额。 */
  pending(id:string,now:number,event?:Actor) {
    const row=this.db.prepare("SELECT count(*) AS n,coalesce(sum(length(payload)),0) AS bytes FROM deliveries " +
      "WHERE payload IS NOT NULL AND binding=? AND at>?"+(event?' AND actor=?':''))
      .get(id,now-DAY,...(event?[this.actor(id,event)]:[]))!;
    return {count:Number(row.n),bytes:Number(row.bytes)};
  }

  /** Returns a receipt only after a durable, unique insert. Non-task callbacks have no durable payload. */
  record(id:string,event:PlatformEvent,now:number,packet:Packet|null,live:boolean) {
    const {eventId,source}=eventKeys(event);
    if (this.db.prepare('SELECT 1 FROM deliveries WHERE binding=? AND (event=? OR source=?)').get(id,eventId,source)) return 'duplicate';
    if (Number(this.db.prepare('SELECT count(*) AS n FROM deliveries WHERE binding=? AND at>=?').get(id,now-60_000)?.n)>=60) {
      return 'busy';
    }
    const key='Q-'+randomBytes(8).toString('hex').toUpperCase();
    const encrypted=packet && this.seal(id,key,packet);
    if (encrypted) {
      const pending=this.pending(id,now);
      if (pending.count>=MAX_WAITING || pending.bytes+encrypted.length>16*BATCH_BYTES) return 'full';
    }
    this.db.prepare("INSERT INTO deliveries(binding,event,source,actor,id,at,state,payload) VALUES(?,?,?,?,?,?,?,?)")
      .run(id,eventId,source,this.actor(id,event),key,now,!packet?'done':live?'live':'waiting',encrypted);
    return key;
  }

  ack(id:string,key:string) {
    this.db.prepare("UPDATE deliveries SET state='done',payload=NULL WHERE binding=? AND id=? AND state IN ('offered','live')").run(id,key);
  }

  cancel(id:string,event:PlatformEvent,key:string,now:number) {
    return !!this.db.prepare("UPDATE deliveries SET state='done',payload=NULL WHERE binding=? AND id=? AND actor=? AND state='waiting' AND at>?")
      .run(id,key,this.actor(id,event),now-DAY).changes;
  }

  /** No acknowledgement or a restarted receiver always means manual review on the target host. */
  next(id:string,now:number):Delivery|undefined {
    const row=this.db.prepare("SELECT * FROM deliveries WHERE binding=? AND at>? AND payload IS NOT NULL ORDER BY rowid LIMIT 1")
      .get(id,now-DAY);
    if (!row) return;
    const key=String(row.id);
    const packet=this.unseal<{raw:RequestCopy; private:boolean}>(id,key,row.payload as Uint8Array);
    this.db.prepare("UPDATE deliveries SET state='offered' WHERE binding=? AND id=? AND state='waiting'").run(id,key);
    return {key,at:Number(row.at),held:true,recheck:row.state==='live',...packet};
  }

  close() {
    this.db.close();
    for (const key of this.keys.values()) key.fill(0);
    this.keys.clear();
  }
}
