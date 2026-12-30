import assert from 'node:assert/strict';
import type { PermissionMode } from '@marina/contracts';
import { describe, it } from 'node:test';
import { ISOLATION_DETAILS, ISOLATION_LABELS, isolationView } from './isolation.ts';

describe('隔离标识（FR-PRM-13）', () => {
  // security-allow(mode-candidate): 用例断言的是“完全访问的线程该标‘未隔离’还是‘沙箱’”，不是在给线程预填模式；默认仍是监督
  it('FR-PRM-13 完全访问且没有沙箱：常驻显示“未隔离”；启用了沙箱就改成“沙箱”', () => {
    assert.deepEqual(isolationView({ mode: 'fullAccess' }), {
      isolation: 'unisolated',
      label: '未隔离',
      detail: ISOLATION_DETAILS.unisolated,
    });
    // security-allow(mode-candidate): 同上，这几行逐个核对沙箱开关对标识的影响
    assert.deepEqual(isolationView({ mode: 'fullAccess', sandbox: false }), isolationView({ mode: 'fullAccess' }));
    assert.deepEqual(isolationView({ mode: 'fullAccess', sandbox: true }), {
      isolation: 'sandboxed',
      label: '沙箱',
      detail: ISOLATION_DETAILS.sandboxed,
    });
    assert.match(ISOLATION_DETAILS.unisolated, /没有沙箱/);
    assert.match(ISOLATION_DETAILS.sandboxed, /沙箱/);
  });

  it('FR-PRM-13 沙箱状态拿不准时不说“沙箱”：没给、给了 null，完全访问的线程照样标“未隔离”', () => {
    // security-allow(mode-candidate): 用例断言的是“沙箱状态不明时不能标成沙箱”，不是在给线程选模式
    assert.equal(isolationView({ mode: 'fullAccess', sandbox: undefined })?.isolation, 'unisolated');
    assert.equal(isolationView({ mode: 'fullAccess', sandbox: null })?.isolation, 'unisolated');
  });

  it('FR-PRM-13 其余模式不标：工作树不是隔离，不能标成“沙箱”让人放心', () => {
    const others: readonly (PermissionMode | null)[] = ['supervised', 'autoAcceptEdits', 'auto', null];
    for (const mode of others) {
      assert.equal(isolationView({ mode }), null, `${String(mode)} 不该有标识`);
      assert.equal(isolationView({ mode, sandbox: true }), null, `${String(mode)} 加了沙箱也不标：标识只跟着完全访问走`);
    }
    assert.deepEqual(Object.keys(ISOLATION_LABELS), ['unisolated', 'sandboxed']);
  });
});
