import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from 'react';
import { BOARD_LANES, type BoardCard, type BoardLane, type BoardReason, type MoveBoardCard, type ThreadSummary } from '@marina/contracts';
import { Dialog } from '@marina/ui';
import { AgentMark, Icon } from '../../../app/shell/Icon.tsx';
import { useTransport, useTransportStatus, useTransportSupports } from '../../../app/transport.tsx';
import { Link } from '../../../lib/router.ts';
import { openListedThread } from '../../../lib/thread-return.ts';
import { overlayChanged, pushEntry, subscribe } from '../../../lib/overlay-history.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { driverName, modelName } from '../models/choice.ts';
import { compactAge, newClientId } from '../shared/format.ts';
import { useTransportCall } from '../shared/hooks.ts';
import './ThreadBoard.css';

const names = {
  todo: ['待办', 'To do'], doing: ['进行中','Active'], review: ['待审查','Review'],
  ready: ['已就绪','Ready'], merged: ['已合并','Merged'],
};
const reasons: Record<BoardReason, [string,string]> = {
  idle:['待开始','Idle'], active:['运行中','Running'], blocked:['等待中','Waiting'],
  attention:['等你处理','Needs input'], failed:['执行失败','Failed'], plan:['计划待确认','Plan to review'],
  done:['回合完成','Turn complete'], checking:['验证中','Checking'], unverified:['待验证','Not verified'],
  verified:['验证通过','Verified'], openPr:['PR 待审查','Open PR'], merged:['PR 已合并','PR merged'],
  delegating:['子任务进行中','Delegated work'], uncertain:['状态待核实','Check status'],
};
const final = (lane: BoardLane) => lane === 'ready' || lane === 'merged';
function available(card: BoardCard, lane: BoardLane) {
  return card.lane === lane || (!final(lane) && !final(card.automatic));
}
type Props = { scope: string; all: ThreadSummary[]; rows: ThreadSummary[]; archived: boolean; en: boolean; now: number };
type Picked = { card: BoardCard; version: string };
type Target = { lane: BoardLane; before?: string };
const moving = () => history.state?.ruddanBoard === performance.timeOrigin;

function useMoveMenu() {
  const [picked,setPicked] = useVisitState<Picked|null>('threads.moving',null);
  const [local,setLocal] = useState(false);
  const shown = useSyncExternalStore(subscribe,moving,()=>false);
  function open(pick:Picked) {
    if (moving()) return;
    setPicked(pick);
    if (pushEntry({...history.state,ruddanBoard:performance.timeOrigin})) overlayChanged();
    else setLocal(true);
  }
  return {
    picked: shown || local ? picked : null, open,
    close() {
      if (moving()) history.back();
      else setLocal(false);
    },
  };
}

export default function ThreadBoard({all,scope,rows,archived,en,now}: Props) {
  const client = useTransport();
  const online = useTransportStatus() === 'online';
  const canWrite = useTransportSupports('thread.moveCard') && !archived;
  const session = client.session;
  const { data, error, reload } = useTransportCall('thread.board', { archived }, [archived,session?.id,session?.revokedAt]);
  const [position, select] = useVisitState<{lane:BoardLane;scope:string} | null>('threads.lane',null,archived ? 'past' : 'active');
  const lane=position?.scope===scope ? position.lane : null;
  const setLane=(lane:BoardLane)=>select({lane,scope});
  const [drag, setDrag] = useState<Picked | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const [problem, setProblem] = useState('');
  const [message, setMessage] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<string | null>(null);
  const menu = useMoveMenu();
  const lang = en ? 1 : 0;
  const label = (key:BoardLane) => names[key][lang]!;

  useEffect(() => {
    // 不为每条文字增量发请求。移动事件单独订阅，不改变对话与侧栏顺序。
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = client.subscribe(event => {
      if (event.type === 'thread.boardChanged') {
        if (!busy.current) reload();
      } else if ((event.type === 'thread.changed' || event.type === 'inbox.changed') && !timer) {
        timer = setTimeout(() => { timer = undefined; reload(); }, 350);
      }
    });
    return () => { clearTimeout(timer); off(); };
  },[client,reload]);

  useEffect(() => {
    if (!pendingFocus.current || !data || saving) return;
    const node = Array.from(root.current?.querySelectorAll<HTMLElement>('[data-board-card]') ?? [])
      .find(el => el.dataset.boardCard === pendingFocus.current);
    if (node) {
      node.querySelector<HTMLButtonElement>('[data-move-card]')?.focus({preventScroll:true});
      node.scrollIntoView({block:'nearest',inline:'nearest'});
    }
    pendingFocus.current = null;
  },[data]);

  const titles = new Map(all.map(t=>[t.id,t.title]));
  const index = new Map(rows.map(row=>[row.id,row]));
  const cards = data?.cards.filter(c=>index.has(c.threadId)) ?? [];
  const group = (key:BoardLane) => cards.filter(c=>c.lane === key);
  const active = lane ?? (['review','doing','todo','ready','merged'] as const).find(k=>group(k).length > 0) ?? 'todo';
  const change = async (picked: Picked, to: MoveBoardCard['lane'], before?: string) => {
    if (busy.current || !canWrite || !online || !root.current) return;
    const {card,version} = picked;
    const title = index.get(card.threadId)?.title ?? '';
    busy.current = true;
    setSaving(true);
    setProblem('');
    setMessage('');
    try {
      const after = await client.call('thread.moveCard',{
        commandId:newClientId(), threadId:card.threadId, expectedVersion:version, lane:to,
        ...(before ? {beforeThreadId:before}:{}),
      });
      const saved = after.cards.find(c=>c.threadId===card.threadId);
      if (!saved || !root.current) return;
      setLane(saved.lane);
      pendingFocus.current = saved.threadId;
      setMessage(title + ' · ' + label(saved.lane));
    } catch (e) {
      if (!root.current) return;
      const conflict = (e as {code?:string})?.code === 'conflict';
      setProblem(conflict ? (en ? 'The board changed. Check its new order and try again.' : '看板已有更新，请核对新位置后再试。')
        : (en ? 'Move not confirmed. Check the board before retrying.' : '未能确认移动结果，请刷新看板核对后再试。'));
    } finally {
      busy.current = false;
      if (root.current) { setSaving(false); reload(); }
    }
  };
  const clearDrop = () => { setDrag(null); setTarget(null); };
  const dropAt = (event:DragEvent<HTMLElement>, key:BoardLane, drop:boolean) => {
    if (!drag || !available(drag.card,key) || saving || !online) return;
    event.preventDefault();
    const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-board-card]'));
    const before = nodes.find(node=>{
      if (node.dataset.boardCard === drag.card.threadId) return false;
      const box=node.getBoundingClientRect();
      return event.clientY < box.top + box.height/2;
    })?.dataset.boardCard;
    if (drop) { clearDrop(); void change(drag,key,before); }
    else {
      event.dataTransfer.dropEffect='move';
      if (target?.lane !== key || target.before !== before) setTarget(before ? {lane:key,before} : {lane:key});
    }
  };

  if (!data) return error ? <div className="m-error" role="alert">
    <span>{en?'Could not load the board.':'看板暂时无法加载。'}</span>
    <button type="button" className="m-btn" onClick={reload}>{en?'Retry':'重试'}</button>
  </div> : <p role="status">{en?'Loading board…':'正在加载看板…'}</p>;

  const picked=menu.picked;
  const selected=picked?.card;
  const members=selected?group(selected.lane):[];
  const slot=members.findIndex(c=>c.threadId===selected?.threadId);
  const choose=(key: MoveBoardCard['lane'],before?:string)=>{
    if (!picked || !online || busy.current) return;
    menu.close();
    void change(picked,key,before);
  };
  return <div className="m-board" data-board ref={root} aria-busy={saving}>
    <div className="m-board__switch" role="group" aria-label={en?'Select column':'选择看板列'}>
      {BOARD_LANES.map(key=><button key={key} type="button" data-board-tab={key}
        aria-pressed={key===active} onClick={()=>setLane(key)}>
        <span>{label(key)}</span><b>{group(key).length}</b>
      </button>)}
    </div>
    {problem && <div role="alert" className="m-board__error">{problem}
      <button className="m-btn" onClick={()=>{setProblem('');reload();}}>{en?'Refresh':'刷新'}</button>
    </div>}
    <div className="m-board__columns">
      {BOARD_LANES.map(key=>{
        const column=group(key);
        const over=drag && target?.lane===key;
        return <section key={key} data-board-lane={key} data-selected={active===key||undefined}
          data-locked={drag && !available(drag.card,key)||undefined} data-over={over||undefined}
          aria-label={label(key)} onDragEnter={e=>dropAt(e,key,false)} onDragOver={e=>dropAt(e,key,false)} onDrop={e=>dropAt(e,key,true)}
          onDragLeave={e=>{if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setTarget(prev=>prev?.lane === key ? null : prev);}}>
          <h2>{label(key)}<span>{column.length}</span></h2>
          {!column.length && <div className="m-board__empty">{en?'No chats':'暂无对话'}</div>}
          {column.map(card=>{
            const id=card.threadId;
            const thread=index.get(id)!;
            const parent=card.delegation;
            const manual=key!==card.automatic;
            const movable=canWrite && online && !saving;
            const model=thread.model ? modelName(thread.model) : thread.provider.instanceId ? thread.provider.label : driverName(thread.driverId,en);
            const action=en?'Move “'+thread.title+'”':'移动「'+thread.title+'」';
            return <article key={id} data-board-card={id} data-auto={card.automatic}
              data-dragging={drag?.card.threadId===id||undefined} data-before={over && target?.before===id||undefined}
              draggable={movable} onDragStart={event=>{
                if (!movable || (event.target as Element).closest('button')) { event.preventDefault(); return; }
                event.dataTransfer.effectAllowed='move';
                event.dataTransfer.setData('application/x-ruddan-card',id);
                setDrag({card,version:data.version});
              }} onDragEnd={clearDrop}>
              <div className="m-board__head">
                <span title={thread.projectTitle??undefined}>{thread.projectTitle ?? (en?'Temporary':'临时对话')}</span>
                {canWrite && (!final(key) || column.length>1) && <button className="m-board__move" title={action}
                  disabled={!movable} type="button" aria-label={action} data-move-card={id} aria-haspopup="dialog"
                  onClick={()=>menu.open({card,version:data.version})}>
                  <Icon name="more" size={17} />
                </button>}
              </div>
              <Link to={'/threads/'+id+'?from=board'} onClick={openListedThread} draggable={false} className="m-board__body">
                <strong>{thread.title}</strong>
                <span className="m-board__agent"><AgentMark id={thread.driverId} size={14} />
                  <span title={thread.provider.label}>{model}</span>
                  <time title={new Date(thread.updatedAt).toLocaleString()}>{compactAge(thread.updatedAt,now,en)}</time>
                </span>
                {thread.branch && <span className="m-board__branch"><Icon name="branch" size={13} /><span title={thread.branch}>{thread.branch}</span></span>}
                <span className="m-board__state" data-reason={card.reason}>
                  {reasons[card.reason][lang]}{card.activeChildren && card.reason==='delegating' ? ' · '+card.activeChildren : ''}
                  {manual && <small>{en?'Manual':'手动'}</small>}
                  {card.bot && <small>{en?'Bot':'机器人'}</small>}
                </span>
              </Link>
              {parent && <Link className="m-board__parent" data-parent={parent.parentThreadId}
                to={'/threads/'+parent.parentThreadId+'?from=board'} onClick={openListedThread} draggable={false}>
                <Icon name="branch" size={13} />
                <span>{parent.previous ? (en?'Previous attempt':'历史尝试') : (en?'Parent chat':'父对话')}
                  {titles.has(parent.parentThreadId) ? ' · '+titles.get(parent.parentThreadId) : ''}</span>
              </Link>}
            </article>;
          })}
          {over && !target?.before && <div className="m-board__tail" />}
        </section>;
      })}
    </div>
    <p className="m-board__hint">{!online ? (en?'Offline · Last synced board':'已离线 · 显示上次同步的看板')
      : archived ? (en?'Archived chats · Read only':'已归档对话 · 仅供查看')
      : !canWrite ? (en?'Read-only board':'看板仅供查看')
      : en ? 'Drag or use … to arrange chats. Ready and Merged follow verification and pull requests.'
      : '拖动卡片或点「…」调整安排。已就绪和已合并随验证与合并结果更新。'}</p>
    <Dialog open={!!selected} historyBacked className="m-card-menu" onClose={menu.close}
      title={en?'Arrange card':'移动卡片'} headerAction={<button type="button" className="m-icon-button" data-move-close
        onClick={menu.close} aria-label={en?'Close':'关闭'}><Icon name="close" /></button>}>
      {picked && selected && <>
        <strong>{titles.get(selected.threadId)}</strong>
        {!canWrite || slot < 0 || picked.version !== data.version || !online ?
          <p role="status">{!online ? (en?'Reconnect to move cards.':'重新连接后可移动卡片。')
            : (en?'The board changed. Close and check it before moving.':'看板已有更新，请关闭并核对后再移动。')}</p>
          : <div className="m-card-menu__actions">
            {BOARD_LANES.filter(k=>k!==selected.lane && available(selected,k)).map(k=><button key={k} type="button"
              data-board-move={k} onClick={()=>choose(k)}>
              <i aria-hidden />{(en?'Move to ':'移到')+label(k)}
            </button>)}
            {slot>0 && <button type="button" data-board-move="up" onClick={()=>choose(selected.lane,members[slot-1]?.threadId)}>
              <Icon name="up" size={15} />{en?'Move up':'上移一位'}</button>}
            {slot<members.length-1 && <button type="button" data-board-move="down" onClick={()=>choose(selected.lane,members[slot+2]?.threadId)}>
              <Icon name="up" size={15} />{en?'Move down':'下移一位'}</button>}
            <button type="button" data-board-move="auto" onClick={()=>choose('auto')}>
              <Icon name="list" size={15} />{en?'Reset to automatic order':'恢复自动排列'}</button>
          </div>}
        <p>{en?'Moving only changes the board. The chat stays in its current state.':'移动只调整看板位置，不会执行任务或改动对话状态。'}</p>
      </>}
    </Dialog>
    <span className="m-board__live" role="status">{message}</span>
  </div>;
}
