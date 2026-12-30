// FR-INS-02、DP-7。不同系统的真实安装包共用同一组资源和备份核对。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const text = path => readFileSync(path, 'utf8').trim();

export async function checkLocalWeb(t, origin) {
  const local = async path => {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin, '首屏或离线资源指向了其他主机');
    const response = await fetch(url, { redirect: 'error' });
    assert.equal(response.status, 200, path);
    return response;
  };
  const html = await (await local('/')).text();
  assert.match(html, /<!doctype html>/i);
  const worker = await (await local('/marina-sw.js')).text();
  const shell = JSON.parse(worker.match(/^const shell = (.+);$/m)?.[1] ?? 'null');
  assert.ok(shell?.html === html && Array.isArray(shell.files), '离线入口与服务返回的首页应为同一版本');
  const files = new Set(shell.files);
  const required = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]);
  const entry = html.match(/src="([^"]+\.js)"/)?.[1];
  assert.ok(entry);
  assert.ok(required.some(file => file.endsWith('.js')) && required.some(file => file.endsWith('.css')));
  for (const file of required) assert.ok(files.has(file), '离线入口缺少 ' + file);
  for (const path of files) {
    const response = await local(path);
    const type = response.headers.get('content-type') ?? '';
    assert.doesNotMatch(type, /text\/html/i, '资源缺失时不能把首页计为成功 ' + path);
    const bytes = await response.arrayBuffer();
    assert.ok(bytes.byteLength > 0, path);
    if (path === entry) assert.ok(bytes.byteLength > 1000);
    const expected = readFileSync(new URL('../../../apps/web/dist' + new URL(path, origin).pathname, import.meta.url));
    assert.ok(expected.equals(Buffer.from(bytes)), '打包前后内容不一致 ' + path);
    if (path.endsWith('.js')) assert.match(type, /javascript/);
    if (path.endsWith('.css')) assert.match(type, /text\/css/);
    if (path.endsWith('.webmanifest')) {
      const manifest = JSON.parse(new TextDecoder().decode(bytes));
      assert.equal(new URL(manifest.start_url, origin).origin, origin);
      for (const icon of manifest.icons) assert.ok(files.has(icon.src), icon.src);
    }
  }
  t.diagnostic('本机首页、离线入口和 ' + files.size + ' 个资源齐全');
}

export async function checkRestore(f, environmentId) {
  const saved = join(f.root, '迁移测试');
  const data = f.env.MARINA_DATA_DIR;
  const pidFile = join(f.home, 'run/server.pid');
  const pid = text(pidFile);
  await assert.rejects(f.call('restore', saved), /找不到备份/);
  assert.equal(text(pidFile), pid);
  assert.equal((await fetch(f.url())).status, 200);
  writeFileSync(join(data, '附注'), '备份时');
  await f.call('backup', saved);
  const out = join(f.root, '已导出');
  await f.call('backup', 'export', saved, '--out', out);
  assert.deepEqual(readdirSync(out).sort(), readdirSync(join(saved, 'export')).sort());
  for (const table of readdirSync(out)) assert.deepEqual(readFileSync(join(out, table)), readFileSync(join(saved, 'export', table)));
  assert.equal(text(pidFile), pid);
  writeFileSync(join(data, '附注'), '备份后');
  const restored = await f.call('restore', saved);
  const kept = readdirSync(f.root).filter(name => name.startsWith('保存数据.before-restore-'));
  assert.equal(kept.length, 1);
  assert.ok(restored.includes(kept[0]));
  assert.equal(text(join(f.root, kept[0], '附注')), '备份后');
  assert.equal(text(join(data, '附注')), '备份时');
  assert.equal(existsSync(pidFile), false);
  await f.call('start');
  assert.equal(JSON.parse(await f.call('env', 'status', '--json')).data.environmentId, environmentId);
  assert.equal(JSON.parse(await f.call('thread', 'list', '--json')).data.total, 1);
}
