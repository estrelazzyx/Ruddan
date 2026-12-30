/** FR-ORG-04 / DP-11。与对话页共用同一份看板及并发版本校验。 */
import { randomUUID } from 'node:crypto';
import { BOARD_LANES, type BoardLane, type ThreadBoardView, type ThreadSummary } from '@marina/contracts';
import { flag, text } from '../args.ts';
import { withCaller, type Leaf } from '../context.ts';
import { CliError, select, usageError } from '../errors.ts';
import { pad, succeed } from '../output.ts';

const names: Record<BoardLane,string> = {
  todo:'待办', doing:'进行中', review:'待审查', ready:'已就绪', merged:'已合并',
};

export const board: Leaf = {
  path:['thread','board'],
  spec:{
    summary:'查看对话看板、父子关系和当前排序。',
    usage:'thread board [--archived]',
    flags:{ archived:{kind:'boolean',help:'只看已归档的对话'} },
  },
  async run(context) {
    const archived=flag(context.args,'archived');
    return withCaller(context,async caller=>{
      const view=await caller.call('thread.board',{archived},'read') as ThreadBoardView;
      const {threads}=await caller.call('thread.list',{includeArchived:archived},'read') as {threads:ThreadSummary[]};
      const rows=new Map(threads.map(t=>[t.id,t]));
      const cards=view.cards.map(card=>{
        const row=rows.get(card.threadId);
        return {...card,title:row?.title??null,status:row?.status??null,driverId:row?.driverId??null,model:row?.model??null};
      });
      return succeed(context,{version:view.version,cards},data=>{
        if (!data.cards.length) { context.sink.out('看板暂无对话。'); return; }
        for (const lane of BOARD_LANES) {
          const column=data.cards.filter(c=>c.lane===lane);
          context.sink.out(names[lane]+' · '+column.length);
          for (const c of column) {
            const via=c.delegation?' ← '+c.delegation.parentThreadId.slice(0,12):'';
            const hand=c.automatic!==c.lane?'[手动] ':'';
            context.sink.out('  '+pad(c.threadId.slice(0,12),15)+pad(c.reason,14)+hand+(c.title??'（已变更）')+via);
          }
        }
        context.sink.out('版本 '+view.version);
      });
    });
  },
};

export const moveCard: Leaf = {
  path:['thread','move'],
  spec:{
    summary:'移动看板卡片。只更新排列，保留实际运行状态。',
    usage:'thread move <线程> <todo|doing|review|ready|merged|auto> [--before 线程] [--expected-version 版本] [--idempotency-key 键]',
    positionals:[{name:'线程',required:true},{name:'列',required:true}],
    flags:{
      before:{kind:'string',value:'线程',help:'插在该卡前面。省略时排在末尾'},
      'expected-version':{kind:'string',value:'版本',help:'只在该版本上移动，默认核对读取时的版本'},
      'idempotency-key':{kind:'string',value:'键',help:'脚本重试时沿用同一操作标识和原版本'},
    },
    detail:['auto 恢复自动排列。已就绪和已合并只能列内排序。线程接受完整标识或唯一前缀。'],
  },
  async run(context) {
    const [selector,column]=context.args.positionals;
    const lane=column==='auto'?'auto':BOARD_LANES.find(key=>key===column);
    const before=text(context.args,'before');
    const version=text(context.args,'expected-version');
    const key=text(context.args,'idempotency-key');
    if (!lane || !selector) throw usageError('请指定线程和目标列',context.command);
    if (lane==='auto' && before!==undefined) throw usageError('恢复自动排列时不能指定 --before',context.command);
    if (version!==undefined && !version.trim()) throw usageError('看板版本不可为空',context.command);
    if (key!==undefined && (!key.trim() || !version)) throw usageError('指定幂等键时请同时提供原 --expected-version',context.command);
    return withCaller(context,async caller=>{
      const view=await caller.call('thread.board',{},'read') as ThreadBoardView;
      const choices=view.cards.map(c=>({id:c.threadId}));
      const threadId=select(choices,selector,'线程').id;
      const beforeThreadId=before!==undefined?select(choices,before,'目标卡片').id:undefined;
      const commandId=key??randomUUID();
      try {
        const next=await caller.call('thread.moveCard',{threadId,commandId,lane,expectedVersion:version??view.version,
          ...(beforeThreadId?{beforeThreadId}:{})},'write') as ThreadBoardView;
        const card=next.cards.find(c=>c.threadId===threadId);
        return succeed(context,{threadId,commandId,version:next.version,card:card??null},data=>{
          context.sink.out(threadId+' · '+(data.card ? names[data.card.lane] : '已离开看板'));
        });
      } catch (e) {
        if (!(e instanceof CliError) || !['conflict','outcome_unknown'].includes(e.code)) throw e;
        throw new CliError(e.code,e.message,{hint:'请在同一环境运行 ruddan thread board 核对位置，未自动重发。'});
      }
    });
  },
};
