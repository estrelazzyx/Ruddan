// FR-SEC-01。权限变化后，给用户看的配对范围和本机边界也要同步。
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import test from 'node:test';
import { SCOPES } from '@marina/contracts';
import { DEVICE_ROLES, ROLE_PRESETS } from '@marina/remote-auth';

const root = resolve(import.meta.dirname, '../..');
const model = readFileSync(resolve(root, 'SECURITY.md'), 'utf8');
const lines = model.split('\n');
const code = line => [...line.matchAll(/`([^`]+)`/g)].map(match => match[1]);

test('FR-SEC-01 FR-RMT-19 安全模型中的配对预设与实际作用域一致，单独授权的管理权限逐项列出', () => {
  const rows = lines.filter(line => /^\| [^|]*`[a-z]+` \|/.test(line));
  assert.equal(rows.length, DEVICE_ROLES.length);
  const declared = new Map(rows.map(row => {
    const [role, ...scopes] = code(row);
    return [role, scopes.sort()];
  }));
  for (const role of DEVICE_ROLES) {
    assert.deepEqual(declared.get(role), [...ROLE_PRESETS[role]].sort(), role);
  }
  const extra = lines.find(line => line.includes('`session:manage`'));
  assert.ok(extra);
  const presets = new Set(Object.values(ROLE_PRESETS).flat());
  assert.deepEqual(code(extra).sort(), SCOPES.filter(scope => !presets.has(scope)).sort());
});

test('FR-SEC-01 安全模型列出主体、边界和授权判例，所有本地引用都可追溯', () => {
  const userGuide = readFileSync(resolve(root, 'README.md'), 'utf8');
  assert.match(userGuide, /\]\(SECURITY\.md\)/);
  for (const title of ['谁能做什么', '信任边界', '如何判定问题']) {
    assert.ok(lines.includes('## ' + title), title);
  }
  assert.match(model, /\| 应当作为安全漏洞处理 \| 属于授权后的预期行为 \|/);
  const targets = [...model.matchAll(/\]\(([^)]+)\)/g)].map(m => m[1]).filter(url => !url.includes('://'));
  assert.ok(targets.length > 0);
  for (const target of targets) {
    const [file, anchor] = target.split('#');
    const path = resolve(root, file);
    assert.ok(path.startsWith(root + sep) && statSync(path).isFile(), target);
    if (anchor) {
      const headings = readFileSync(path, 'utf8').split('\n').filter(line => /^#+ /.test(line));
      assert.ok(headings.some(line => line.replace(/^#+ +/, '').replaceAll(' ', '-').toLowerCase() === anchor), target);
    }
  }
});
