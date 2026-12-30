import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createEnvironmentBook, parseBook, type RouteInput } from './index.ts';
import { ConnectError } from './types.ts';

const lan: RouteInput = { address: '192.168.1.8' };

describe('环境簿：环境、路由、当前环境；落盘的东西里没有秘密', () => {
  it('加环境与路由；一条路由登记两遍、或者不合法，就报错，什么都不改', () => {
    const book = createEnvironmentBook({ now: () => 1_000 });
    const entry = book.add({ id: 'env-1', name: '工作用的 Mac', routes: [lan] });
    assert.equal(entry.name, '工作用的 Mac');
    assert.equal(entry.addedAt, 1_000);
    assert.equal(book.activeId(), 'env-1');
    const added = book.addRoute('env-1', { address: 'me@home.example.com', label: '回家' });
    assert.equal(added.route.kind, 'ssh');
    assert.equal(added.warnings.length, 0);
    const tailnet = book.addRoute('env-1', { address: '100.100.1.2', kind: 'tailnet' });
    assert.equal(tailnet.warnings.length, 2, '组网的明文路由存下来时有两句提醒');
    assert.throws(() => book.addRoute('env-1', lan), (error: unknown) => error instanceof ConnectError && error.code === 'conflict');
    assert.throws(() => book.addRoute('env-1', { address: 'wss://token@host.example.com/rpc' }), (error: unknown) => error instanceof ConnectError && error.code === 'invalid_route');
    assert.throws(() => book.addRoute('env-x', lan), (error: unknown) => error instanceof ConnectError && error.code === 'not_found');
    assert.throws(() => book.add({ id: 'env-1' }), (error: unknown) => error instanceof ConnectError && error.code === 'conflict');
    assert.equal(book.get('env-1')?.routes.length, 3);
    // 加环境时有一条路由不合法：整个环境都不加，不留一半。
    assert.throws(() => book.add({ id: 'env-2', routes: [lan, { address: 'ws://8.8.8.8:47101/rpc' }] }));
    assert.equal(book.get('env-2'), null);
  });

  it('改优先级、改名字、删路由、删环境；删掉当前环境后自动换到下一个', () => {
    const book = createEnvironmentBook();
    book.add({ id: 'env-1', routes: [lan] });
    book.add({ id: 'env-2', routes: [{ address: 'wss://marina.example.com' }] });
    book.setActive('env-1');
    const routeId = book.get('env-1')?.routes[0]?.id ?? '';
    assert.equal(book.setPriority('env-1', routeId, null), true);
    assert.equal(book.get('env-1')?.routes[0]?.priority, undefined);
    book.setPriority('env-1', routeId, 7);
    assert.equal(book.get('env-1')?.routes[0]?.priority, 7);
    assert.equal(book.rename('env-2', '  公司的机器  '), true);
    assert.equal(book.get('env-2')?.name, '公司的机器');
    assert.equal(book.removeRoute('env-1', 'nope'), false);
    assert.equal(book.removeRoute('env-1', routeId), true);
    assert.deepEqual(book.get('env-1')?.routes, []);
    assert.equal(book.remove('env-1'), true);
    assert.equal(book.remove('env-1'), false);
    assert.equal(book.activeId(), 'env-2');
    assert.throws(() => book.setActive('env-1'), (error: unknown) => error instanceof ConnectError && error.code === 'not_found');
  });

  it('存下来再读回来是一样的；文本里没有令牌之类的字段；当前环境不存在的自动纠正', () => {
    const book = createEnvironmentBook({ now: () => 5 });
    book.add({ id: 'env-1', name: '甲', routes: [lan, { address: 'me@host', label: 'ssh' }] });
    book.add({ id: 'env-2', name: '乙' });
    book.setActive('env-2');
    const text = book.serialize();
    const restored = createEnvironmentBook({ serialized: text });
    assert.deepEqual(restored.list(), book.list());
    assert.equal(restored.activeId(), 'env-2');
    assert.deepEqual(restored.warnings(), []);
    assert.equal(/token|privateKey|pendingToken|password/i.test(text), false);

    const orphan = createEnvironmentBook({ serialized: JSON.stringify({ format: 'marina-environments', version: 1, active: 'env-gone', environments: [{ id: 'env-1', name: 'x', addedAt: 1, routes: [] }] }) });
    assert.equal(orphan.activeId(), 'env-1');
  });

  it('读回来：版本不认识整份拒收；个别路由不对只丢那一条并说明', () => {
    assert.throws(() => parseBook('not json'), /不会被覆盖/);
    assert.throws(() => parseBook(JSON.stringify({ format: 'marina-environments', version: 2, environments: [] })), /第 2 版/);
    assert.throws(() => parseBook(JSON.stringify({ hello: 1 })), /格式不认识/);
    const warnings: string[] = [];
    const parsed = parseBook(
      JSON.stringify({
        format: 'marina-environments',
        version: 1,
        active: null,
        environments: [
          { id: 'env-1', name: '甲', addedAt: 1, routes: [{ id: 'a', kind: 'lan', url: 'ws://192.168.1.8:47101/rpc' }, { id: 'b', kind: 'lan', url: 'ws://u:p@192.168.1.8/rpc' }, { id: 'c', kind: 'weird', url: null }] },
          { name: '没有标识' },
        ],
      }),
      warnings,
    );
    assert.equal(parsed.environments[0]?.routes.length, 1);
    assert.equal(parsed.environments[0]?.routes[0]?.environmentId, 'env-1');
    assert.equal(parsed.environments[0]?.routes[0]?.label, null);
    assert.equal(parsed.environments.length, 1);
    assert.equal(warnings.length, 3);
    assert.match(warnings[0] ?? '', /甲.*用户名或密码/);
    assert.match(warnings[1] ?? '', /甲.*内容残缺/);
    assert.match(warnings[2] ?? '', /没有标识/);
  });

  it('变了会通知；取消后不再通知', () => {
    const book = createEnvironmentBook();
    let changes = 0;
    const off = book.onChange(() => {
      changes += 1;
    });
    book.add({ id: 'env-1' });
    book.setActive('env-1');
    off();
    book.add({ id: 'env-2' });
    assert.equal(changes, 2);
  });
});
