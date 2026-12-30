import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CallbackRequest, PlatformReply } from '@marina/im-gateway';

const limit = 1024 * 1024;

type Listener = {
  receive(id:string, request:CallbackRequest):PlatformReply | Promise<PlatformReply>;
  rejectedRequest?:(id:string,code:'proxy'|'compressed'|'tooLarge')=>void;
};
export async function botWebhook(bots: Listener, req: IncomingMessage, res: ServerResponse) {
  const parts = /^\/api\/im\/([a-f0-9-]{36})(?:\?([^#]*))?$/.exec(req.url??'');
  const end = (status: number) => {
    if (res.writableEnded) return;
    if (parts && status>=400 && status<500) {
      // Never return detail to the caller. Recording a diagnostic cannot affect the HTTP response.
      try { bots.rejectedRequest?.(parts[1]!,status===413?'tooLarge':status===415?'compressed':'proxy'); }
      catch { /* The host may already be closing. */ }
    }
    // 边接收边丢弃，给客户端读到 413 的机会。立即断开会把明确的拒绝变成写入错误。
    if (!req.complete && status !== 408) {
      const drain = setTimeout(() => req.destroy(), 12_000).unref();
      req.once('close', () => clearTimeout(drain));
    }
    req.resume();
    res.writeHead(status,{'cache-control':'no-store','content-length':0,
      ...(status === 408 ? { connection:'close' } : {})}).end();
  };
  if (req.method!=='POST' && req.method!=='GET') return end(405);
  if (!parts) return end(404);
  if (req.headers['content-encoding'] && req.headers['content-encoding']!=='identity') return end(415);
  if (Number(req.headers['content-length']??0)>limit) return end(413);
  const query: Record<string,string> = Object.create(null);
  for (const [key,value] of new URLSearchParams(parts[2])) {
    if (Object.hasOwn(query,key)) return end(400);
    query[key]=value;
  }
  const headers: Record<string,string> = Object.create(null);
  for (let i=0; i<req.rawHeaders.length; i+=2) {
    const name=req.rawHeaders[i]!.toLowerCase();
    if (Object.hasOwn(headers,name)) return end(400);
    headers[name]=req.rawHeaders[i+1]!;
  }
  const timer=setTimeout(()=>end(408),12_000).unref();
  try {
    const chunks: Buffer[]=[];
    let n=0;
    for await (const part of req.iterator({destroyOnReturn:false})) {
      if (res.writableEnded) return;
      n+=part.length;
      if (n>limit) return end(413);
      chunks.push(part);
    }
    if (res.writableEnded || req.aborted || !req.complete) return;
    const reply=await bots.receive(parts[1]!,{method:req.method,headers,query,body:Buffer.concat(chunks)});
    res.writeHead(reply.status,{'content-type':reply.contentType,'cache-control':'no-store','x-content-type-options':'nosniff',
      'content-length':Buffer.byteLength(reply.body)});
    res.end(reply.body);
  } catch { end(503); }
  finally { clearTimeout(timer); }
}
