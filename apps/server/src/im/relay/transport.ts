import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { botWebhook } from '../http.ts';
import { BotReceiver, type ReceiverOptions } from './receiver.ts';
import type { Pull } from './protocol.ts';
import { CHECK_HEADER, CHECK_SCHEME } from './probe.ts';

const limit=240*1024;
function error(req:IncomingMessage,res:ServerResponse,status:number) {
  req.resume();
  if (!res.headersSent) res.writeHead(status,{'cache-control':'no-store','content-length':'0',connection:'close'}).end();
}

async function serve(receiver:BotReceiver,req:IncomingMessage,res:ServerResponse) {
  const match=/^\/api\/im-receiver\/([a-f0-9-]{36})$/.exec(req.url??'');
  if (req.headers.authorization?.startsWith(CHECK_SCHEME)) {
    const callback=/^\/api\/im\/([a-f0-9-]{36})$/.exec(req.url??'');
    const key=match?.[1]??callback?.[1];
    if (!key) return error(req,res,404);
    if (req.method!=='POST' && !(callback && req.method==='GET')) return error(req,res,405);
    if (req.headersDistinct.authorization?.length!==1) return error(req,res,401);
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length']??0)!==0) return error(req,res,400);
    const reply=receiver.check(key,req.headers.authorization,match?'poll':req.method==='GET'?'get':'post');
    if (!reply) return error(req,res,401);
    req.resume();
    res.writeHead(204,{'cache-control':'no-store',[CHECK_HEADER]:reply}).end();
    return;
  }
  if (!match) return botWebhook(receiver,req,res);
  const id=match[1]!;
  if (req.method!=='POST') return error(req,res,405);
  if (req.headersDistinct.authorization?.length!==1 || !receiver.authenticated(id,req.headers.authorization)) return error(req,res,401);
  if (req.headers['content-encoding'] || req.headers['content-type']!=='application/json') return error(req,res,415);
  const chunks:Buffer[]=[];
  let size=0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size+=chunk.length;
    if (size>limit) return error(req,res,413);
    chunks.push(chunk);
  }
  if (req.aborted || !req.complete || res.destroyed) return;
  const packet=JSON.parse(Buffer.concat(chunks).toString('utf8')) as Pull & {pause?:string;disconnect?:string};
  res.setHeader('cache-control','no-store');
  if (packet.disconnect) {
    receiver.disconnect(id,packet.disconnect);
    res.writeHead(204).end();
    return;
  }
  if (packet.pause) {
    receiver.pause(id,packet.pause);
    res.writeHead(204).end();
    return;
  }
  const guard=new AbortController();
  res.once('close',()=>guard.abort());
  const delivery=await receiver.pull(id,packet,guard.signal);
  if (res.destroyed) return;
  res.writeHead(200,{'content-type':'application/json','x-content-type-options':'nosniff'});
  const signal=packet.diagnostics===true?receiver.latestSignal(id,packet.policy.revision):undefined;
  res.end(JSON.stringify({nonce:packet.nonce,revision:packet.policy.revision,delivery,signal}));
}

/** 仅本机回环。TLS 终止和公网路径由自托管者控制，绝不挂载主机的管理、静态资源或 WS 路由。 */
export async function listenReceiver(options:ReceiverOptions,port=0) {
  const receiver=new BotReceiver(options);
  const server=createServer({requestTimeout:12_000,headersTimeout:8000,maxHeaderSize:16_384},(req,res)=>{
    void serve(receiver,req,res).catch(()=>error(req,res,503));
  });
  server.maxHeadersCount=0;
  try {
    await new Promise<void>((resolve,reject)=>{
      server.once('error',reject);
      server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve();});
    });
  } catch (error) { await receiver.close();throw error; }
  const address=server.address();
  if (!address || typeof address==='string') throw new Error('收件机启动失败');
  return {
    url:'http://127.0.0.1:'+address.port,
    async close() {
      const done=new Promise<void>(resolve=>server.close(()=>resolve()));
      server.closeAllConnections();
      await Promise.all([receiver.close(),done]);
    },
  };
}
