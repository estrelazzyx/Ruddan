/** 独立、自托管收件机。不会随 Ruddan 主机启动。 */
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { platformConfigFields } from '@marina/im-gateway/config';
import { homedir } from 'node:os';
import { config, managedConfig, pendingBinding, saveSuggestions } from './local-config.ts';
import { manage } from './manage.ts';
import { promptBinding, SetupCancelled, withPrompt } from './wizard.ts';
import { uuid } from './protocol.ts';
import { listenReceiver } from './transport.ts';

function usage() {
  const app=process.argv[1]?.endsWith('.mjs')?'ruddan-receiver.mjs':'apps/server/src/im/relay/main.ts';
  console.error('node '+app+'                     首次接入或启动已有收件机');
  console.error('node '+app+' --setup             添加另一个机器人');
  console.error('node '+app+' --manage            查看配置、添加机器人或设置离线备选');
  console.error('node '+app+' --check             检查已接入的机器人');
  console.error('node '+app+' --init <平台> <绑定ID> <新配置.json>');
  console.error('node '+app+' [--check] <私有配置.json>');
  console.error('平台  dingtalk / wecom / feishu / telegram / slack / discord');
}

function initialize(name:string,id:string,path:string) {
  const platform=name as Parameters<typeof platformConfigFields>[0];
  const keys=platformConfigFields(platform);
  const credentials={platform,...Object.fromEntries([...keys.required,...keys.optional].map(key=>[key,'']))};
  const token=randomBytes(32).toString('base64url');
  const data=JSON.stringify({port:47910,bindings:[{id,token,credentials}]},null,2);
  // 新文件独占创建，任何已有配置都不覆盖。终端不显示连接令牌或平台凭据。
  writeFileSync(path,data+'\n',{flag:'wx',mode:0o600});
  console.log('已生成私有配置。请在文件中填写平台凭据，把外层 token 填入本机的收件机设置，再用 --check 核对。');
}

async function main() {
  const args=process.argv.slice(2);
  if (args[0]==='--help') {usage();return;}
  if (args[0]==='--init') {
    const [,platform,id,path]=args;
    if (args.length!==4 || !platform || !uuid(id) || !path) {
      usage();
      process.exitCode=2;
      return;
    }
    try { initialize(platform,id,resolve(path)); }
    catch { console.error('未生成配置。请确认平台、私有目录和写入权限，文件名必须尚未使用。');process.exitCode=1; }
    return;
  }
  const check=args[0]==='--check';
  const filename=args[check?1:0];
  const setup=!check && (filename==='--setup' || filename==='--manage');
  if (args.length>(check?2:1) || (filename?.startsWith('-') && !setup)) {
    usage();
    process.exitCode=2;
    return;
  }
  const path=filename && !setup ? resolve(filename) : undefined;
  const directory=join(path?dirname(path):homedir(),'.ruddan-receiver');
  const {bindings,port}=path ? config(path) : managedConfig(directory,process.env.RUDDAN_RECEIVER_PORT);
  if (check) {
    if (!bindings.length) {
      console.error('还没有已接入的机器人。请在交互式终端启动收件机。');
      process.exitCode=1;
      return;
    }
    console.log('配置格式通过，共 '+bindings.length+' 个绑定。未联网或启动服务。');
    return;
  }
  if (filename==='--manage') {
    const result=await withPrompt(io=>manage(io,bindings));
    if (result==='quit') {console.log('未更改配置。');return;}
    if (result!=='add') {
      saveSuggestions(directory,bindings,result);
      console.log('已保存备选。请重新启动收件机使配置生效。');
      return;
    }
  }
  const draft=!path && (!bindings.length || setup) ? await promptBinding(bindings) : undefined;
  const beforeRegister=draft ? pendingBinding(directory,port,draft,console.log) : undefined;
  if (draft) bindings.push(draft);
  mkdirSync(directory,{mode:0o700,recursive:true});
  const stat=lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('收件目录不可用。');
  if (process.platform!=='win32') chmodSync(directory,0o700);
  const database=join(directory,'queue.sqlite');
  const fd=openSync(database,constants.O_RDWR|constants.O_CREAT|(constants.O_NOFOLLOW??0),0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('收件记录不可用。');
    if (process.platform!=='win32') chmodSync(database,0o600);
  } finally {closeSync(fd);}
  const listener=await listenReceiver({bindings,database,fetch,beforeRegister},port);
  console.log('Ruddan 自托管收件机已在 '+listener.url+' 就绪。请核对执行主机上的连接状态。');
  if (draft) {
    console.log('请仅将下列两个完整路径转发到上面的本机地址，保留原始请求和 Authorization。');
    console.log('/api/im/'+draft.id);
    console.log('/api/im-receiver/'+draft.id);
    console.log('返回主机填写收件机的 HTTPS 地址，点击「检查连接」和「确认切换」。');
    console.log('确认前新配置仅在内存中。若资料填错，按 Ctrl+C 后重新启动向导。');
  }
  const stop=()=>{void listener.close();};
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
}
if (import.meta.main) void main().catch((error:unknown)=>{
  if (error instanceof SetupCancelled) {
    console.error(error.message);
    process.exitCode=2;
    return;
  }
  if ((error as NodeJS.ErrnoException)?.code==='EADDRINUSE') {
    console.error('本机端口已被占用。若收件机已运行，请回到原窗口。添加新机器人前请先停止原进程。');
    process.exitCode=1;
    return;
  }
  console.error('收件机无法启动。请检查配置文件权限、绑定、令牌、数据目录及端口。');
  process.exitCode=1;
});
