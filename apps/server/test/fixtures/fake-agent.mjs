// 测试用的假智能体：逐行读输入，按行回一段输出。只为验证伪终端这条链路，不模拟任何真实智能体。
// 支持的行：echo <文本>（分三段吐出）、exit <退出码>。按下 Ctrl-C 时打印 [interrupted]，不退出。
// Ctrl-C 可能有两种来法：终端驱动把它转成 SIGINT，或者（原始模式下）当成一个按键字节送进来。两种都认。
process.on('SIGINT', () => {
  process.stdout.write('[interrupted]\n');
});

let buffer = '';
let busy = 0;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (chunk.includes('\x03')) {
    process.stdout.write('[interrupted]\n');
    chunk = chunk.replaceAll('\x03', '');
  }
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index !== -1) {
    const line = buffer.slice(0, index).trimEnd();
    buffer = buffer.slice(index + 1);
    respond(line);
    index = buffer.indexOf('\n');
  }
});

function respond(line) {
  const [verb, ...rest] = line.split(' ');
  if (verb === 'echo') {
    const words = rest.join(' ').split(' ');
    busy += 1;
    let i = 0;
    const timer = setInterval(() => {
      process.stdout.write(`${words[i] ?? ''}\n`);
      i += 1;
      if (i >= words.length) {
        clearInterval(timer);
        busy -= 1;
        process.stdout.write('[turn-end]\n');
      }
    }, 15);
    return;
  }
  if (verb === 'exit') {
    process.exit(Number(rest[0] ?? '0'));
  }
  process.stdout.write(`unknown: ${line}\n`);
}

// 输入结束（终端被关掉）就退出；还在输出的时候多给一点时间。
process.stdin.on('end', () => {
  const finish = () => process.exit(0);
  if (busy === 0) finish();
  else setTimeout(finish, 200);
});

process.stdout.write('fake-agent ready\n');
