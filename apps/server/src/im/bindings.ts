import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, chmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcError, type ImActivity, type ImBinding, type ImListing, type ImPlatform, type ImRevision, type ImRule } from '@marina/contracts';
import { platformConfigFields, validatePlatformConfig } from '@marina/im-gateway/config';
import type { PlatformConfig } from '@marina/im-gateway';
import { localTasks } from './progress.ts';
import { CARD_TTL, HISTORY_WINDOW } from './retention.ts';
import { DAY, linkOf, type RelayLink } from './relay/protocol.ts';
import { agentSpec } from '../managed.ts';
import type { Orchestrator } from '../orchestrator/index.ts';
import { invalid, optionalText, recordOf, textOf, type Params } from '../params.ts';

const platforms: ImPlatform[] = ['feishu','telegram','dingtalk','wecom','slack','discord'];
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export type Rule = ImRule & { id: string; revision: string; keyfile: string };
type Row = { id: string; revision: string; keyfile: string; rules: string };
type ConnectionState = NonNullable<ImBinding['relay']>;

export function relayConfig(raw:unknown) {
  try { return linkOf(raw); }
  catch { return invalid('请填写自托管收件机的 HTTPS 源地址和独立的 32–128 位连接令牌。'); }
}
function from(row: Row): Rule {
  return { ...JSON.parse(row.rules), id:row.id, revision:row.revision, keyfile:row.keyfile };
}

function ids(p: Params, name: string, required: boolean) {
  const source = p[name];
  if (!Array.isArray(source) || source.length > 100 || (required && !source.length) ||
    !source.every(v => typeof v === 'string' && v.length <= 256 && /^[^\s\p{Cc}*,，]+$/u.test(v))) {
    invalid('会话和人员必须逐个填写平台 ID，不能使用通配符。');
  }
  return [...new Set(source as string[])];
}

function flag(p: Params,key: string) {
  const value = p[key];
  if (typeof value !== 'boolean') invalid('请明确选择是否启用和保护通知隐私。');
  return value;
}

export function revision(value: unknown): ImRevision {
  const p = recordOf(value);
  return { id:textOf(p,'id'), expectedRevision:textOf(p,'expectedRevision') };
}

function validateRule(core: Orchestrator, obj: unknown): ImRule {
  const p = recordOf(obj);
  if (Object.keys(p).some(k => !['name','platform','environmentId','projectId','driverId','providerInstanceId',
    'model','effort','chatIds','senderIds','approverIds','privacy','enabled','locale','approvalCards'].includes(k))) invalid('存在未知的机器人配置项。');
  const platform = textOf(p,'platform') as ImPlatform;
  if (!platforms.includes(platform)) invalid('不支持该聊天平台。');
  const environmentId = textOf(p,'environmentId');
  if (core.environment.id !== environmentId) invalid('只能绑定当前主机。');
  const projectId = textOf(p,'projectId',4096);
  const enabled = flag(p,'enabled');
  if (enabled && (!core.modules.projects.byRoot(projectId) || core.modules.projects.realPath(projectId) !== projectId)) {
    invalid('请从这台主机已打开的项目中选择。');
  }
  const locale = p.locale;
  if (locale !== 'zh' && locale !== 'en') invalid('不支持此通知语言。');
  const name = textOf(p,'name',64).trim();
  if (!name || /\p{Cc}/u.test(name)) invalid('请填写机器人名称。');
  const rule: ImRule = {
    name, platform, environmentId, projectId, enabled, locale,
    driverId: textOf(p,'driverId',64), providerInstanceId:optionalText(p,'providerInstanceId'),
    model: optionalText(p,'model',200), effort: optionalText(p,'effort',32),
    chatIds:ids(p,'chatIds',true), senderIds:ids(p,'senderIds',true),
    approverIds:ids(p,'approverIds',false), privacy:flag(p,'privacy'),
  };
  if (p.approvalCards !== undefined) {
    if (!['wecom','dingtalk'].includes(platform) || typeof p.approvalCards !== 'boolean') invalid('该平台不支持切换卡片审批方式。');
    rule.approvalCards = p.approvalCards;
  }
  if (platform === 'dingtalk' && rule.chatIds.some(id => !/^(group|user):.+$/.test(id))) invalid('钉钉会话 ID 需带 group: 或 user: 前缀。');
  if (enabled) agentSpec(core, rule);
  return rule;
}

export function credentials(platform: ImPlatform, value: unknown): PlatformConfig {
  const data = recordOf(value);
  const { required, optional } = platformConfigFields(platform);
  const allowed = new Set<string>([...required,...optional]);
  if (Object.keys(data).some(k=>!allowed.has(k))) invalid('含有其他平台的凭据字段。');
  const config: PlatformConfig = { platform };
  for (const key of [...required,...optional]) if (data[key] !== undefined && data[key] !== '') {
    config[key] = textOf(data,key,4096);
  }
  const errors = validatePlatformConfig(config);
  if (errors.length) invalid('请核对凭据字段 ' + errors.join('、'));
  return config;
}

/** 凭据独立于 SQLite、设置快照和诊断。用新文件完成写入，再在事务里切换版本。 */
export class Bindings {
  readonly db;
  readonly core: Orchestrator;
  private readonly directory: string;
  private readonly listeners = new Set<() => void>();
  private readonly connections = new Map<string, Omit<ConnectionState,'url'>>();
  private pending = false;

  subscribe(listener:()=>void) {
    this.listeners.add(listener);
    return ()=>this.listeners.delete(listener);
  }

  changed() {
    if (this.pending || !this.listeners.size) return;
    this.pending = true;
    setImmediate(()=>{
      this.pending = false;
      for (const listener of this.listeners) {
        try { listener(); } catch { /* 连接已关闭时不影响其他窗口 */ }
      }
    });
  }

  constructor(core: Orchestrator, dataDir: string) {
    this.core = core;
    this.db = core.store.db.raw;
    this.directory = join(dataDir,'im-credentials');
    core.store.db.ensureSchema('im-bots',[`
      CREATE TABLE im_bindings(id TEXT PRIMARY KEY, revision TEXT NOT NULL, rules TEXT NOT NULL, keyfile TEXT NOT NULL);
      CREATE TABLE im_changes(command TEXT PRIMARY KEY, binding TEXT NOT NULL, revision TEXT NOT NULL, request TEXT NOT NULL);
      CREATE TABLE im_inputs(id TEXT PRIMARY KEY, binding TEXT NOT NULL, revision TEXT NOT NULL, event TEXT NOT NULL,
        actor TEXT NOT NULL, chat TEXT NOT NULL, action TEXT NOT NULL, content TEXT, state TEXT NOT NULL, at INTEGER NOT NULL,
        thread TEXT, UNIQUE(binding,event));
      CREATE INDEX im_input_time ON im_inputs(binding,at);
      CREATE TABLE im_jobs(thread TEXT PRIMARY KEY REFERENCES threads(id), binding TEXT NOT NULL, revision TEXT NOT NULL,
        chat TEXT NOT NULL, actor TEXT NOT NULL, input TEXT NOT NULL UNIQUE, active INTEGER NOT NULL, cursor INTEGER NOT NULL);
      CREATE INDEX im_jobs_active ON im_jobs(binding,active);
      CREATE TABLE im_choices(token TEXT PRIMARY KEY, binding TEXT NOT NULL, revision TEXT NOT NULL, chat TEXT NOT NULL,
        thread TEXT NOT NULL, item TEXT NOT NULL UNIQUE, expiry INTEGER NOT NULL, claimed TEXT);
      CREATE TABLE im_outputs(id TEXT PRIMARY KEY, binding TEXT NOT NULL, revision TEXT NOT NULL, chat TEXT NOT NULL,
        thread TEXT, action TEXT NOT NULL, content TEXT, state TEXT NOT NULL, at INTEGER NOT NULL, token TEXT, dedupe TEXT UNIQUE);
      CREATE INDEX im_output_time ON im_outputs(binding,at);
    `, `
      ALTER TABLE im_inputs ADD COLUMN source_message TEXT;
      CREATE UNIQUE INDEX im_input_source ON im_inputs(binding,source_message) WHERE source_message IS NOT NULL;
      CREATE INDEX im_queued_outputs ON im_outputs(state) WHERE state='queued';
      CREATE INDEX im_queued_inputs ON im_inputs(state) WHERE state='queued';
    `, `
      ALTER TABLE im_jobs ADD COLUMN task_ref TEXT;
      ALTER TABLE im_jobs ADD COLUMN outcome TEXT;
      -- 既有任务可能是在隐私模式下派发的，升级后不为它们补发编号。
      CREATE UNIQUE INDEX im_job_reference ON im_jobs(task_ref) WHERE task_ref IS NOT NULL;
      CREATE INDEX im_job_sender ON im_jobs(binding,revision,chat,actor);
      ALTER TABLE im_outputs ADD COLUMN expose_ref INTEGER NOT NULL DEFAULT 0;
    `, `
      CREATE TABLE im_run_guards (
        input TEXT PRIMARY KEY, binding TEXT NOT NULL, event TEXT NOT NULL, source_message TEXT,
        received INTEGER NOT NULL, ended INTEGER, UNIQUE(binding,event), UNIQUE(binding,source_message)
      );
    `]);
  }

  activeAccounts(): ReadonlySet<string> {
    const rows = this.db.prepare(`SELECT DISTINCT json_extract(rules,'$.providerInstanceId') AS account FROM im_bindings
      WHERE json_extract(rules,'$.enabled')=1 AND json_type(rules,'$.providerInstanceId')='text'`).all();
    return new Set(rows.map(row => String(row.account)));
  }

  find(id: string): Rule | null {
    const row = this.db.prepare('SELECT * FROM im_bindings WHERE id=?').get(id);
    return row ? from(row as unknown as Row) : null;
  }

  current(edit: ImRevision) {
    const rule = this.find(edit.id);
    if (!rule || rule.revision !== edit.expectedRevision) throw new RpcError('conflict','配置已变化，请刷新后重试。');
    return rule;
  }

  live(id: string, rev: string) {
    const b = this.find(id);
    return b?.enabled && b.revision === rev && b.environmentId === this.core.environment.id ? b : null;
  }

  private file(key: string) {
    if (!/^[0-9a-f-]{36}$/.test(key)) throw new Error('Invalid local bot record');
    const dir = lstatSync(this.directory);
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('Invalid bot directory');
    return join(this.directory, key + '.json');
  }

  read(rule: Rule): PlatformConfig | null {
    return this.bundle(rule)?.config ?? null;
  }

  /** 平台适配器拿不到自托管令牌。配置缺失时绝不切回直连。 */
  bundle(rule: Rule): {config:PlatformConfig; relay?:RelayLink} | null {
    try {
      const fd = openSync(this.file(rule.keyfile), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > 65536 || (process.platform !== 'win32' && (stat.mode & 0o077))) return null;
        const {platform, relay, ...fields} = JSON.parse(readFileSync(fd,'utf8'));
        if (platform!==rule.platform) return null;
        const config=credentials(platform,fields);
        const target=relay===undefined?undefined:linkOf(relay);
        if (target && Object.values(config).includes(target.token)) return null;
        return {config,...(target ? {relay:target} : {})};
      } finally { closeSync(fd); }
    } catch { return null; }
  }

  connection(id:string,state:ConnectionState['state']|null) {
    const previous=this.connections.get(id);
    if (!state) { this.connections.delete(id); return; }
    this.connections.set(id,{state,lastConnectedAt:state==='online'?this.core.now():previous?.lastConnectedAt??null});
    if (previous?.state!==state) this.changed();
  }

  private write(config: PlatformConfig, relay?:RelayLink) {
    const key = randomUUID();
    try {
      mkdirSync(this.directory,{mode:0o700,recursive:true});
      const file = this.file(key);
      if (process.platform !== 'win32') chmodSync(this.directory,0o700);
      const fd = openSync(file,'wx',0o600);
      try { writeFileSync(fd,JSON.stringify({...config,relay})); fsyncSync(fd); }
      finally { closeSync(fd); }
    } catch {
      this.discard(key);
      throw new RpcError('internal','无法保存本机凭据，请检查主机目录权限。');
    }
    return key;
  }

  private discard(key: string) {
    try { rmSync(this.file(key), {force:true}); }
    catch { console.error('[ruddan] 请检查主机上旧机器人凭据文件的清理状态'); }
  }

  private disable(id: string) {
    this.db.prepare("UPDATE im_inputs SET content=NULL,state='cancelled' WHERE binding=? AND state IN ('queued','working','held')").run(id);
    this.db.prepare("UPDATE im_outputs SET content=NULL,state='cancelled' WHERE binding=? AND state<>'sent'").run(id);
    this.db.prepare('UPDATE im_jobs SET active=0 WHERE binding=?').run(id);
    this.db.prepare('DELETE FROM im_choices WHERE binding=?').run(id);
  }

  independentToken(id:string, token:string, original?:PlatformConfig, config?:PlatformConfig|null) {
    const reused=Object.values(config??{}).includes(token) || Object.values(original??{}).includes(token) ||
      this.db.prepare('SELECT * FROM im_bindings WHERE id<>?').all(id).some(row=>{
        const other=this.bundle(from(row as unknown as Row));
        return other?.relay?.token===token || Object.values(other?.config??{}).includes(token);
      });
    if (reused) invalid('请为这个绑定单独生成收件令牌，不可复用平台凭据或其他机器人的令牌。');
  }

  save(raw: unknown): { binding: ImBinding; changed: boolean } {
    const p = recordOf(raw);
    const command = textOf(p,'commandId');
    const rule = validateRule(this.core,p.binding);
    const edit = p.edit === undefined ? null : revision(p.edit);
    const config = p.credentials === undefined ? null : credentials(rule.platform,p.credentials);
    const relay = p.relay===undefined || p.relay===null ? p.relay : relayConfig(p.relay);
    const fingerprint = digest(JSON.stringify({rule,edit,replace:!!config,relay:relay?.url??relay}));
    const prior = this.db.prepare('SELECT * FROM im_changes WHERE command=?').get(command);
    if (prior) {
      if (prior.request !== fingerprint) throw new RpcError('conflict','上次保存的内容不一致。');
      const saved = this.current({id:String(prior.binding),expectedRevision:String(prior.revision)});
      if (config && JSON.stringify(this.read(saved)) !== JSON.stringify(config)) throw new RpcError('conflict','凭据与上次提交不一致。');
      if (relay && this.bundle(saved)?.relay?.token!==relay.token) throw new RpcError('conflict','收件机配置与上次提交不一致。');
      return { binding: this.view(saved), changed: false };
    }
    const old = edit && this.current(edit);
    if (old && old.platform !== rule.platform) invalid('切换平台请新建一个机器人。');
    if (!old && !config) invalid('请先填写平台凭据。');
    const original=old ? this.bundle(old) : null;
    if (old && !config && (rule.enabled || relay!==undefined) && !original) invalid('请重新输入该机器人的凭据。');
    const id = old?.id ?? randomUUID();
    const rev = randomUUID();
    const replace = !!config || relay!==undefined;
    const selected = relay===undefined ? original?.relay : relay??undefined;
    if (selected) this.independentToken(id,selected.token,original?.config,config);
    const key = replace ? this.write(config??original!.config,selected) : old!.keyfile;
    try {
      this.core.store.db.transaction(()=>{
        if (old) this.disable(old.id);
        this.db.prepare('INSERT INTO im_bindings(id,revision,rules,keyfile) VALUES(?,?,?,?) ' +
          'ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,rules=excluded.rules,keyfile=excluded.keyfile')
          .run(id,rev,JSON.stringify(rule),key);
        this.db.prepare('INSERT INTO im_changes VALUES(?,?,?,?)').run(command,id,rev,fingerprint);
      });
    } catch {
      if (replace) this.discard(key);
      throw new RpcError('internal','保存未完成。');
    }
    if (old && replace) this.discard(old.keyfile);
    this.connection(id,null);
    return { binding: this.view(this.find(id)!), changed: true };
  }

  remove(edit: ImRevision) {
    const rule = this.current(edit);
    this.core.store.db.transaction(()=>{
      this.disable(rule.id);
      for (const table of ['im_bindings','im_changes','im_inputs','im_outputs','im_jobs','im_run_guards']) {
        this.db.prepare('DELETE FROM '+table+' WHERE '+(table === 'im_bindings' ? 'id' : 'binding')+'=?').run(rule.id);
      }
    });
    this.discard(rule.keyfile);
    this.connection(rule.id,null);
  }

  expireOffline() {
    return this.db.prepare("UPDATE im_inputs SET content=NULL,state='stale' WHERE state='held' AND at<=?")
      .run(this.core.now()-DAY).changes;
  }

  // 原派活超过收发记录的保留期，仍须识别平台重复事件和同一消息的另一种事件。
  guarded(binding:string,event:string,source:string|null) {
    return !!this.db.prepare(`SELECT 1 FROM im_run_guards
      WHERE (binding=? AND event=?) OR (binding=? AND source_message=?) LIMIT 1`)
      .get(binding,event,binding,source);
  }

  private pruneInputs(now:number) {
    const cutoff=now-HISTORY_WINDOW;
    // 仅为跨过保留期的任务保存摘要。若任务已结束，按该任务最后处理的事件计时，
    // 之后的私人对话不能续期。仍在运行时允许本机显示原始开始时间。
    this.db.prepare(`INSERT OR IGNORE INTO im_run_guards(input,binding,event,source_message,received,ended)
      SELECT i.id,i.binding,i.event,i.source_message,i.at,CASE WHEN j.active=0 THEN e.at END
      FROM im_inputs i JOIN im_jobs j ON j.input=i.id
      LEFT JOIN events e ON e.stream_id=j.thread AND e.seq=j.cursor
      WHERE i.at<? AND i.action='run' AND i.state NOT IN ('queued','working')
      AND (j.active=1 OR (j.outcome IS NOT NULL AND e.at>=? AND e.at>=i.at+?))`)
      .run(cutoff,cutoff,HISTORY_WINDOW);
    this.db.prepare(`UPDATE im_run_guards AS g SET ended=coalesce((
      SELECT e.at FROM im_jobs j JOIN events e ON e.stream_id=j.thread AND e.seq=j.cursor
      WHERE j.input=g.input AND j.outcome IS NOT NULL),?)
      WHERE ended IS NULL AND NOT EXISTS (SELECT 1 FROM im_jobs WHERE input=g.input AND active=1)`).run(now);
    this.db.prepare('DELETE FROM im_run_guards WHERE ended<?').run(cutoff);
    this.db.prepare("DELETE FROM im_inputs WHERE at<? AND state NOT IN ('queued','working')").run(cutoff);
    this.db.prepare('DELETE FROM im_jobs WHERE active=0 AND input NOT IN (SELECT id FROM im_inputs)').run();
  }

  prune() {
    const now = this.core.now();
    this.expireOffline();
    this.db.prepare('DELETE FROM im_choices WHERE expiry<=?').run(now);
    // 不把未知回执改成“未发送”。只撤掉已失效的重发入口与待投递内容。
    this.db.prepare(`UPDATE im_outputs SET token=NULL,content=NULL
      WHERE state IN ('failed','uncertain') AND content IS NOT NULL AND (
        (action IN ('approval','question','status') AND at<=?) OR
        (token IS NOT NULL AND NOT EXISTS (SELECT 1 FROM im_choices WHERE token=im_outputs.token))
      )`).run(now-CARD_TTL);
    this.db.prepare("DELETE FROM im_outputs WHERE at<? AND state NOT IN ('queued','working')").run(now-HISTORY_WINDOW);
    this.core.store.db.transaction(()=>this.pruneInputs(now));
  }

  private view(rule: Rule): ImBinding {
    const {keyfile:_, ...safe} = rule;
    // 旧入口的记录仍在历史里，不能当成换绑或换凭据后的接通证据。
    const stats = this.db.prepare("SELECT (SELECT MAX(at) FROM im_inputs WHERE binding=? AND revision=?) AS received," +
      "(SELECT MAX(at) FROM im_outputs WHERE binding=? AND revision=? AND state='sent') AS sent,"+
      "(SELECT count(*) FROM im_jobs WHERE binding=? AND active=1) AS jobs")
      .get(rule.id,rule.revision,rule.id,rule.revision,rule.id)!;
    const saved = this.bundle(rule);
    const config = saved?.config;
    const relay:ConnectionState|undefined = saved?.relay && {url:saved.relay.url,...(this.connections.get(rule.id) ??
      {state:rule.enabled?'connecting':'paused',lastConnectedAt:null})};
    const cardReady = !!config && (rule.platform==='wecom' || (rule.platform==='dingtalk' && !!config.cardTemplateId));
    return { ...safe, callbackPath:'/api/im/'+rule.id, credentialsReady:!!config,
      ...(config && platformConfigFields(rule.platform).optional.some(key=>!!config[key]) ? {receiverOptional:true} : {}),
      ...(['dingtalk','wecom'].includes(rule.platform) ? {cardReady} : {}),
      ...(relay ? {relay,canMoveReceiver:true} : {}),
      lastReceivedAt:stats.received as number|null,lastDeliveredAt:stats.sent as number|null,activeJobs:Number(stats.jobs) };
  }

  list(hostUrl: string): ImListing {
    this.prune();
    const bindings = this.db.prepare('SELECT * FROM im_bindings ORDER BY rowid DESC').all()
      .map(row=>this.view(from(row as unknown as Row)));
    const records = this.db.prepare(`SELECT log.*, j.task_ref AS taskRef FROM (
      SELECT id, binding AS bindingId, 'in' AS direction, action, at, state, thread AS threadId, 0 AS retry
      FROM im_inputs WHERE binding=? AND state<>'held' UNION ALL SELECT id,binding,'out',action,at,state,thread,
      CASE WHEN state IN ('failed','uncertain') AND content IS NOT NULL THEN 1 ELSE 0 END FROM im_outputs WHERE binding=?
      ORDER BY at DESC LIMIT 40
    ) AS log LEFT JOIN im_jobs AS j ON j.thread=log.threadId AND j.binding=log.bindingId
    ORDER BY log.at DESC`);
    const recent = bindings.flatMap(b=>records.all(b.id,b.id)).sort((a,b)=>Number(b.at)-Number(a.at))
      .map(({retry,...row})=>({...row,canRetry:!!retry})) as unknown as ImActivity[];
    const tasks = bindings.flatMap(b=>localTasks(this,b.id));
    const offline = this.db.prepare(`SELECT id,binding AS bindingId,at AS receivedAt,at+? AS expiresAt
      FROM im_inputs WHERE state='held' ORDER BY at,rowid`).all(DAY) as unknown as ImListing['offline'];
    const prefs=this.core.settings().notifications;
    const notificationPolicy = !prefs.enabled ? 'off' : prefs.privacyMode ? 'private' :
      !prefs.kinds.approval ? 'noApproval' : 'available';
    return { environmentId:this.core.environment.id, name:this.core.environment.name, hostUrl, bindings, recent, tasks, offline, notificationPolicy,
      platforms:platforms.map(id=>({ id, ...platformConfigFields(id) })) };
  }
}
