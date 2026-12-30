import { win32 } from 'node:path';

// FR-INS-08。Windows 直接启动原生程序，批处理包装并不是 execFile 可执行的程序。
export function windowsPrograms(name: string, searchPath?: string): string[] {
  if (!name || /["\0\r\n]/.test(name)) return [];
  const extension = win32.extname(name).toLowerCase();
  if (extension && extension !== '.exe' && extension !== '.com') return [];
  const names = extension ? [name] : [name + '.exe', name + '.com'];
  const drivePath = /^[a-zA-Z]:[\\/]/;
  if (drivePath.test(name)) return names;
  if (/[\\/:]/.test(name)) return [];
  const paths = [];
  for (const value of (searchPath ?? '').split(';')) {
    const folder = value.trim().replace(/^"([^"]+)"$/, '$1');
    if (!drivePath.test(folder) || /["\0\r\n]/.test(folder)) continue;
    for (const file of names) paths.push(win32.join(folder, file));
  }
  return paths;
}
