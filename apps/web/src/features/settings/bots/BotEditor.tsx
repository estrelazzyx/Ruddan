import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Input } from '@marina/ui';
import { useTransportCall } from '../../threads/shared/hooks.ts';
import { newClientId } from '../../threads/shared/format.ts';
import { driverName, sameSource, type ModelChoice } from '../../threads/models/choice.ts';
import { managedChoices } from '../managedChoices.ts';
import { ModelButton } from '../../threads/models/ModelButton.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { ImBinding, ImListing, ImPlatform, ImMethods, ImRule } from '../../../lib/transport.ts';
import { Link } from '../../../lib/router.ts';
import { ApprovalChoice, DingTalkFields } from './ApprovalCards.tsx';
import { ReceiverSettings } from './ReceiverSettings.tsx';
import { cardFields, hasCardSchema, hasCardSetting, newRoute, pendingRoute, relayChange } from './route.ts';

export function platforms(en:boolean): Record<ImPlatform,string> {
  return {
    telegram:'Telegram', feishu:en?'Feishu':'飞书', wecom:en?'WeCom':'企业微信',
    dingtalk:en?'DingTalk':'钉钉', slack:'Slack', discord:'Discord',
  };
}
const labels:Record<string,string>={
  appId:'App ID', appKey:'AppKey', appSecret:'App Secret', corpId:'Corp ID', corpSecret:'Secret',
  agentId:'AgentId', token:'Verification Token', botToken:'Bot Token', encodingAesKey:'EncodingAESKey',
  publicKey:'Public Key', robotCode:'RobotCode', botUsername:'Bot Username', secret:'Secret Token',
};
function fieldName(id:ImPlatform,key:string){
  if (key==='secret') return id==='slack'?'Signing Secret':id==='feishu'?'Encrypt Key':'Secret Token';
  if (key==='token' && id==='wecom') return 'Token';
  if (key==='appId' && id==='discord') return 'Application ID';
  return labels[key]??key;
}
function fieldHints(en:boolean):Record<ImPlatform,string> {
  return {
    feishu: en?'Use chat_id for chats and open_id for users.':'会话填 chat_id，成员填 open_id。',
    telegram:en?'Use numeric chat and user IDs. Group IDs can be negative.':'填数字 ID。群聊 ID 可以是负数。不要填昵称。',
    dingtalk:en?'Use user:StaffId or group:ConversationId for chats, and senderStaffId for users.':'会话填 user:员工ID 或 group:会话ID，成员填 senderStaffId。',
    wecom:en?'Use the member’s UserID for both direct chat and sender.':'单聊和成员都填企业微信的 UserID。',
    slack:en?'Use channel_id and user_id, not display names.':'会话填 channel_id，成员填 user_id。',
    discord:en?'Use numeric channel and user IDs.':'会话填频道 ID，成员填用户 ID，均为数字。',
  };
}
const split = (s: string) => [...new Set(s.trim().split(/[,，\s]+/).filter(Boolean))];
const asText = (ids?:string[])=>ids?.join(', ')??'';

export type Save = ImMethods['im.save']['params'];
export const rev = (b:ImBinding) => ({id:b.id,expectedRevision:b.revision});
export function fields(b:ImBinding): ImRule {
  const { name,platform,environmentId,projectId,driverId,providerInstanceId,model,effort,chatIds,senderIds,approverIds,approvalCards,privacy,locale,enabled }=b;
  return { name,platform,environmentId,projectId,driverId,providerInstanceId,model,effort,chatIds,senderIds,approverIds,approvalCards,privacy,locale,enabled };
}

export function BotEditor({info,original,busy,save,cancel,receivers,guided}:{
  receivers: boolean;
  guided: boolean;
  info:ImListing; original?:ImBinding; busy:boolean; save:(value:Save,openWizard:boolean)=>void; cancel:()=>void;
}) {
  const en = useLocale()==='en';
  const hosts = useTransportCall('project.list',{},[]);
  const drivers = useTransportCall('provider.adapters',{},[]);
  const accounts = useTransportCall('provider.instances',{},[]);
  const [id,setId] = useState(newClientId);
  const [step,setStep] = useState(0);
  const titleRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const heading = titleRef.current;
    heading?.focus({preventScroll:true});
    heading?.scrollIntoView({block:'start'});
  },[step]);
  const [platform,choose] = useState<ImPlatform>(original?.platform??'feishu');
  const [name,setName] = useState(original?.name??'');
  const [root,setRoot] = useState(original?.projectId??'');
  const [chat,setChat] = useState(asText(original?.chatIds));
  const [senders,setSenders] = useState(asText(original?.senderIds));
  const [approvers,setApprovers] = useState(asText(original?.approverIds));
  const [privacy,setPrivacy] = useState(original?.privacy??true);
  const [enabled,setEnabled] = useState(original?.enabled??true);
  const [locale,setLocale] = useState<'en'|'zh'>(original?.locale??(en?'en':'zh'));
  const [replace,setReplace] = useState(!original?.credentialsReady);
  const [cards,setCards] = useState(original?.approvalCards !== false);
  const [route, setRoute] = useState(() => newRoute(original?.relay));
  const [pairAfterSave,pair]=useState(false);
  const firstSetup=receivers && guided && !original;
  const connectNext=firstSetup && pairAfterSave && enabled;
  const [credentials,setCredentials] = useState<Record<string,string>>({});
  const [agent,setAgent] = useState<ModelChoice|null>(original?{
    driverId:original.driverId, instanceId:original.providerInstanceId??null, model:original.model??null, effort:original.effort,
  }:null);
  const specification=info.platforms.find(p=>p.id===platform)!;
  const choices = managedChoices(drivers.data?.adapters ?? [], accounts.data?.instances ?? [], en);
  const current = agent ? choices.find(c=>sameSource(c,agent)) : choices[0];
  const project = hosts.data?.projects.find(p=>p.id===root);
  const title=platforms(en)[platform];
  const titles = new Map<string,number>();
  for (const p of hosts.data?.projects??[]) titles.set(p.title,(titles.get(p.title)??0)+1);
  const supportsCards = hasCardSchema(info) && hasCardSetting(platform);
  const ding = supportsCards && platform === 'dingtalk';
  const fields = ding ? specification.required : [...specification.required,...specification.optional];
  const card = cardFields(ding ? specification.optional : [], credentials);
  const cardReady = replace ? platform === 'wecom' || card.ready : !!original?.cardReady;
  const needSecrets = replace && (specification.required.some(key=>!credentials[key]?.trim()) || !!card.missing.length)
    || pendingRoute(route);
  const blocked = busy || (step===0?needSecrets:!project || !current || !split(chat).length || !split(senders).length);
  const fail = hosts.error || drivers.error || accounts.error;
  const names = platforms(en);
  function submit(e:FormEvent) {
    e.preventDefault();
    if (blocked) return;
    if (step===0) { setStep(1); return; }
    if (!current || !project || needSecrets) return;
    save({ commandId:id, binding:{
      platform, name:name.trim()||title,environmentId:info.environmentId,projectId:project.id,
      driverId:current.driverId,providerInstanceId:current.instanceId??undefined,model:agent?.model??undefined,effort:agent?.effort,
      chatIds:split(chat),senderIds:split(senders),approverIds:split(approvers),privacy,enabled,locale,
      approvalCards:supportsCards ? cards : undefined,
    },credentials:replace?credentials:undefined,edit:original?rev(original):undefined,
      relay:receivers ? relayChange(route, original?.relay) : undefined },connectNext);
  }
  const reset = () => setId(newClientId());
  return <form className="m-bots__editor" data-bot-step={step} onSubmit={submit} onChange={reset}>
    <div className="m-bots__head">
      <strong ref={titleRef} tabIndex={-1}>{step===0?(en?'1 / 2   Connect a platform':'1 / 2　连接平台'):(en?'2 / 2   Task access':'2 / 2　派活与审批')}</strong>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={cancel}>{en?'Cancel':'取消'}</Button>
    </div>
    <fieldset disabled={busy}>
      {step===0 ? <>
        <label>{en?'Platform':'聊天平台'}
          <select className="m-select" value={platform} data-bot-platform="" disabled={!!original}
            onChange={e=>{choose(e.target.value as ImPlatform);setCredentials({});setRoute(newRoute());setCards(true);}}>
            {info.platforms.map(p=><option key={p.id} value={p.id}>{names[p.id]}</option>)}
          </select>
        </label>
        <label>{en?'Name (optional)':'名称（选填）'}
          <Input maxLength={64} value={name} data-bot-name="" placeholder={title} onChange={e=>setName(e.target.value)} />
        </label>
        {original?.credentialsReady && <label className="m-bots__check">
          <input type="checkbox" data-bot-replace="" checked={replace} onChange={e=>{setReplace(e.target.checked);setCredentials({});}} />
          {en?'Replace saved credentials':'更换已保存的凭据'}
        </label>}
        {replace && <>
          <div className="m-form__hint">{en?'Credentials are stored in a private file on this host. Leaving this section clears unsaved credentials.':'凭据单独保存在本机私有文件中。切换设置分区会清空未保存的凭据。'}</div>
          {fields.map(key=>
            <label key={key}>{fieldName(platform,key)}{specification.optional.includes(key)?(en?' (optional)':'（选填）'):''}
              <Input data-credential={key} type="password" value={credentials[key]??''} autoComplete="new-password"
                spellCheck={false} dir="ltr" maxLength={4096} required={specification.required.includes(key)}
                onChange={e=>setCredentials({...credentials,[key]:e.target.value.trim()})}/>
            </label>)}
          {ding && <DingTalkFields keys={specification.optional} credentials={credentials} change={setCredentials} />}
          {ding && original?.cardReady && !card.ready && <p className="m-form__warning">
            {en ? 'Replacing credentials without all card fields removes the saved template.' : '更换凭据时若不填卡片资料，原模板配置也会移除。'}
          </p>}
        </>}
        {firstSetup ? <div className="m-bots__options">
          <label className="m-bots__check">
            <input type="checkbox" data-bot-guided="" checked={pairAfterSave} onChange={e=>pair(e.target.checked)} />
            {en?'Receive tasks while offline':'本机离线时也接收任务'}
          </label>
          <p className="m-form__hint">{en?'After saving, connect your always-on receiver. No token needed here.':
            '保存后可连接自己管理的常在线设备。此处不用填写令牌。'}</p>
        </div> : receivers && <ReceiverSettings bindingId={original?.id} saved={original?.relay} value={route} change={setRoute}/>}
        <p className="m-form__hint">{en?'After saving, use the callback path in the platform’s bot settings.':'保存后会生成回调路径，用于在平台后台配置消息接收。'}</p>
      </> : <>
        <p className="m-bots__target">{title} → {info.name}</p>
        {firstSetup && pairAfterSave && <p data-bot-guided-summary="" className="m-form__hint">{enabled
          ? (en?'After saving, check the receiver before switching.':'保存后进入收件机向导，确认切换才会启用代收。')
          : (en?'Once enabled, connect the receiver in Connection & activity.':'启用后可在「接入与记录」连接收件机。')}</p>}
        {route.mode !== 'direct' && <p className="m-form__hint" data-bot-receiver-summary="">
          {en ? 'Offline tasks require your confirmation' : '离线任务需本机确认'} · <bdi dir="ltr">{route.url}</bdi>
        </p>}
        <p className="m-form__hint">{en?'Tasks use the selected account on this host, in the project root, with supervised permissions.':'任务在此主机的项目根目录运行，使用所选账号的额度和监督权限。'}</p>
        {fail && <div role="alert" className="m-error">{en?'Cannot load projects or agents.':'读取项目或智能体失败。'}
          <Button type="button" size="sm" onClick={()=>{hosts.reload();drivers.reload();accounts.reload();}}>{en?'Retry':'重试'}</Button>
        </div>}
        <label>{en?'Project':'项目'}
          <select className="m-select" data-bot-project="" value={root} onChange={e=>setRoot(e.target.value)} required>
            <option value="">{en?'Choose an existing project':'选择已打开的项目'}</option>
            {hosts.data?.projects.map(item=><option value={item.id} key={item.id}>{item.title}{titles.get(item.title)! > 1 ? ' · '+item.root : ''}</option>)}
          </select>
        </label>
        {project && <code dir="auto">{project.root}</code>}
        {hosts.data && !hosts.data.projects.length && <Link to="/welcome">{en?'Open a project first':'先在向导中打开项目'}</Link>}
        <div className="m-bots__agent"><span>{en?'Agent and model':'智能体与模型'}</span>
          {current && <><ModelButton variant="create" value={agent??{ ...current, model:null }} current={current}
              onPick={value=>{reset();setAgent(value);}} sources={choices} disabled={busy}/>
            <small>{driverName(current.driverId,en)} · {current.label}</small></>}
          {agent && !current && <Button type="button" size="sm" onClick={()=>{setAgent(null); reset();}}>{en?'Choose another account':'重新选择账号'}</Button>}
          {!current && !agent && !drivers.loading && <span className="m-form__warning">{en?'A supervised agent is required.':'需要支持监督模式的智能体。'}</span>}
        </div>
        <p className="m-form__hint">{fieldHints(en)[platform]} {en?'Separate multiple IDs with commas.':'多个 ID 用逗号分隔。'}</p>
        <label>{en?'Allowed chat IDs':'允许接收任务的会话 ID'}<Input required data-bot-chat="" dir="ltr" autoComplete="off" value={chat} onChange={e=>setChat(e.target.value)}/></label>
        <label>{en?'Who can assign tasks · user IDs':'可派活的成员 ID'}<Input required data-bot-senders="" dir="ltr" autoComplete="off" value={senders} onChange={e=>setSenders(e.target.value)}/></label>
        <label className="m-bots__check"><input data-bot-private="" type="checkbox" checked={privacy} onChange={e=>setPrivacy(e.target.checked)} />
          {en?'Private notifications. Review requests in Ruddan only.':'隐私提醒。隐藏审批内容，只在 Ruddan 里审批。'}</label>
        {!privacy && <>
          <label>{en?'Who can approve · user IDs (optional)':'可审批的成员 ID（选填）'}
            <Input data-bot-approvers="" dir="ltr" autoComplete="off" value={approvers} onChange={e=>setApprovers(e.target.value)}/>
          </label>
          <p className="m-form__warning">{en?'Leave empty for in-app approvals only. Enabling chat approvals shares the request with the whole chat. Host privacy settings take precedence.':'留空则仅在 Ruddan 审批。开启后，群内所有人可见审批详情，只有指定成员能操作。主机隐私设置优先。'}</p>
          {supportsCards && !!split(approvers).length && <ApprovalChoice platform={platform} ready={cardReady}
            value={cards} change={setCards} credentials={replace} back={()=>setStep(0)} />}
          {info.notificationPolicy && info.notificationPolicy !== 'available' && <p className="m-form__warning">
            {en ? 'Host notification settings currently limit approvals to Ruddan.' : '按当前主机通知设置，审批只在 Ruddan 内可用。'}
          </p>}
        </>}
        <label>{en?'Reply language':'回复语言'}
          <select className="m-select" value={locale} onChange={e=>setLocale(e.target.value as 'zh'|'en')}>
            <option value="zh">中文</option><option value="en">English</option>
          </select>
        </label>
        <label className="m-bots__check"><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/>
          {en?'Enable on this host after saving':'保存后在这台主机启用'}</label>
        {original?.relay && <p className="m-form__warning" data-bot-resync="">
          {en ? 'Saving changes clears pending offline tasks for this bot. Review them first.' : '保存修改会清除此机器人尚未处理的离线任务，建议先核对。'}
        </p>}
        {original && original.activeJobs>0 && <p className="m-form__warning">{en?'Saving detaches running tasks from this chat. Open them in Ruddan to continue.':'保存会停止向原会话同步已有任务，仍可在 Ruddan 处理。'}</p>}
      </>}
    </fieldset>
    <div className="m-bots__buttons">
      {step===1 && <Button type="button" disabled={busy} onClick={()=>setStep(0)}>{en?'Back':'上一步'}</Button>}
      <Button type="submit" variant="primary" disabled={blocked} loading={busy}>{step===0?(en?'Next':'下一步'):
        connectNext?(en?'Save and set up receiver':'保存并配置收件机'):(en?'Save bot':'保存机器人')}</Button>
    </div>
  </form>;
}
