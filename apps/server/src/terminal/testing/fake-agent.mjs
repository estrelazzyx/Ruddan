// 一个假的智能体，给测试当被驱动的程序。逐行读标准输入：
// 读到 "pid" 报出自己的进程号，读到 "exit N" 以状态码 N 退出，其余原样回显。
import { createInterface } from 'node:readline';

process.stdout.write(`fake-agent ready pid=${process.pid}\n`);
const input = createInterface({ input: process.stdin, terminal: false });
input.on('line', (line) => {
  const text = line.trim();
  if (text === 'pid') process.stdout.write(`pid ${process.pid}\n`);
  else if (text.startsWith('exit ')) process.exit(Number(text.slice(5)) || 0);
  else process.stdout.write(`echo:${text}\n`);
});
