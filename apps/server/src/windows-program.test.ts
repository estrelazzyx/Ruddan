import assert from 'node:assert/strict';
import { it } from 'node:test';
import { windowsPrograms } from './windows-program.ts';

it('FR-INS-08 Windows 服务与自检保留 PATH 优先级、盘符、空格和不同大小写', () => {
  const path = '"D:\\开发 工具";C:\\bin;.;relative;;C:drive';
  assert.deepEqual(windowsPrograms('agent', path), [
    'D:\\开发 工具\\agent.exe', 'D:\\开发 工具\\agent.com',
    'C:\\bin\\agent.exe', 'C:\\bin\\agent.com',
  ]);
  assert.deepEqual(windowsPrograms('agent.EXE', path), ['D:\\开发 工具\\agent.EXE', 'C:\\bin\\agent.EXE']);
  assert.deepEqual(windowsPrograms('E:\\应用 程序\\git.exe', path), ['E:\\应用 程序\\git.exe']);
  assert.deepEqual(windowsPrograms('D:/工具/node'), ['D:/工具/node.exe', 'D:/工具/node.com']);
});

it('FR-INS-08 Windows 不把脚本包装、当前目录或相对路径当成可直接启动的程序', () => {
  for (const name of ['agent.cmd', 'agent.bat', 'agent.ps1', 'C:\\bin\\agent.cmd', 'relative\\agent', '.\\agent', 'C:app']) {
    assert.deepEqual(windowsPrograms(name, 'D:\\tools'), []);
  }
  assert.deepEqual(windowsPrograms('agent', ';;.;..;tools;C:'), []);
});
