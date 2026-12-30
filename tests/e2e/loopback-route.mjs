import { once } from 'node:events';
import { connect, createServer } from 'node:net';

// 只转发至此次创建的回环网关，不解析流量。切断时连已打开的 WebSocket 一起关闭。
export async function route() {
  const peers = new Map();
  let port;
  const server = createServer(client => {
    client.on('error', () => client.destroy());
    if (!port) return client.destroy();
    const upstream = connect(port, '127.0.0.1');
    peers.set(client, upstream);
    upstream.on('error', () => upstream.destroy());
    client.on('close', () => { peers.delete(client); upstream.destroy(); });
    upstream.on('close', () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  function disconnect() {
    port = undefined;
    for (const peer of peers.keys()) peer.destroy();
  }
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    connect: target => { port = target; },
    disconnect,
    // 分别模拟请求未送达和服务已提交但回执未送达。恢复只新建连接，不恢复旧管道。
    pauseUpload() { for (const client of peers.keys()) client.pause(); },
    pendingUpload() { return [...peers.keys()].some(client => client.readableLength > 0); },
    pauseDownload() { for (const upstream of peers.values()) upstream.pause(); },
    resumeDownload() { for (const upstream of peers.values()) upstream.resume(); },
    close() { disconnect(); server.close(); },
  };
}
