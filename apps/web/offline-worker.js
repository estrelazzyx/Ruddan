// 构建时插入与这个版本配套的入口 HTML 和带内容摘要的资源路径。
const shell = __MARINA_SHELL__;
const cacheName = 'marina-shell-' + shell.version;
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(cacheName);
  await cache.addAll(shell.files);
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key.startsWith('marina-shell-') && key !== cacheName) await caches.delete(key);
  }
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.search) return;
  if (req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
    event.respondWith((async () => {
      try {
        const response = await fetch(req, { signal: AbortSignal.timeout(4000) });
        if (response.status < 500) return response;
      } catch { /* 无法访问主机，使用随构建生成的静态入口。 */ }
      return new Response(shell.html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    })());
  } else if (shell.files.includes(url.pathname)) {
    event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(req)) ?? fetch(req)));
  }
});

// 只接受声明过的通知类型。展示文案与站内路由都在浏览器组装，推送消息不能指定任意跳转地址。
const pushLabels = {
  approval: ['有一个待审批', 'Approval needed', ' 项待审批', ' approvals needed'],
  question: ['有一个问题等你回答', 'Question waiting', ' 个问题等你回答', ' questions waiting'],
  ready: ['线程已就绪', 'Thread ready', ' 个线程已就绪', ' threads ready'],
  failed: ['线程失败', 'Thread failed', ' 个线程失败', ' threads failed'],
  quota: ['额度已用尽', 'Quota reached', ' 条额度提醒', ' quota alerts'],
};
function validKey(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
}
function validOffsets(value) {
  return typeof value === 'string' && value.length <= 1024 && /^1(?:\.[1-9]\d*)+$/.test(value);
}
function destination(data) {
  const fallback = '/#/notifications';
  if (!data || !Object.hasOwn(pushLabels, data.kind) || !Number.isSafeInteger(data.count) || data.count < 1) return fallback;
  // 通用和合并通知不含正文。只有应用完成主机认证后才使用已知游标回查持久队列。
  if (data.generic !== false || data.count !== 1) {
    if (!Number.isSafeInteger(data.afterCursor) || data.afterCursor < 0 || data.afterCursor >= Number.MAX_SAFE_INTEGER ||
        (data.offsets !== undefined && !validOffsets(data.offsets))) return fallback;
    return fallback + '?after=' + data.afterCursor + '&kind=' + data.kind + '&count=' + data.count +
      (data.offsets ? '&offsets=' + data.offsets : '');
  }
  const target = data.target;
  if (!target || !validKey(target.threadId)) return fallback;
  if (target.environmentId !== undefined && (typeof target.environmentId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(target.environmentId))) return fallback;
  const env = target.environmentId;
  const thread = encodeURIComponent(target.threadId);
  if (data.kind === 'ready' && validKey(target.itemId)) return '/#/review/' + thread + (env ? '?env=' + env : '');
  if (validKey(target.itemId)) return '/#/inbox?item=' + encodeURIComponent(target.itemId) + (env ? '&env=' + env : '');
  return '/#/threads/' + thread + (env ? '?env=' + env : '');
}
self.addEventListener('push', event => {
  let data;
  try { data = event.data?.json(); } catch { return; }
  if (!data || !Object.hasOwn(pushLabels, data.kind) || !Number.isSafeInteger(data.count) || data.count < 1) return;
  const en = !self.navigator.language?.startsWith('zh');
  const labels = pushLabels[data.kind];
  const title = data.generic === false && data.count === 1 && validKey(data.title) ? data.title : 'Ruddan';
  const body = data.count === 1 ? labels[en ? 1 : 0] : data.count + labels[en ? 3 : 2];
  const target = data.generic === false && data.count === 1 ? data.target : null;
  event.waitUntil(self.registration.showNotification(title, {
    tag: 'marina:' + data.kind, body,
    data: { kind: data.kind, target, count: data.count, generic: !target,
      ...(data.offsets !== undefined ? { offsets: validOffsets(data.offsets) ? data.offsets : null } : {}),
      ...(Number.isSafeInteger(data.afterCursor) && data.afterCursor >= 0 ? { afterCursor: data.afterCursor } : {}) },
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const path = destination(event.notification.data);
  event.waitUntil((async () => {
    const url = new URL(path, self.location.origin).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => client.url === url);
    if (existing) await existing.focus();
    else await self.clients.openWindow(url);
  })());
});
