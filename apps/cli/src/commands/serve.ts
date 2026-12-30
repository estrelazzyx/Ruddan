/**
 * ruddan serve：在前台运行服务端，按 Ctrl+C 停止（FR-INS-02 的开发环境版本）。
 *
 * 装好的 Ruddan 里这条命令走不到这里：启动器（install/lib/launcher.mjs）自己接管 serve。
 * 但如果有人绕过启动器直接调用这个入口，而 MARINA_HOME 里确实装了启动器，就转给它，
 * 免得出现两个服务端、两份端口记录。
 *
 * 仓库里直接运行时，起 apps/server/src/main.ts。端口与数据目录原样传过去；不传就用服务端自己的默认值。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { list, text } from '../args.ts';
import type { Leaf } from '../context.ts';
import { usageError } from '../errors.ts';

const serverEntry = fileURLToPath(new URL('../../server/src/main.ts', import.meta.url));

export const serve: Leaf = {
  path: ['serve'],
  spec: {
    summary: '在前台运行本机的服务端，按 Ctrl+C 停止。',
    usage: 'serve [--port 端口] [--data-dir 目录] [--allow-origin 来源]...',
    flags: {
      port: { kind: 'string', value: '端口', help: '监听的回环端口。默认 47100，或 MARINA_PORT' },
      'data-dir': { kind: 'string', value: '目录', help: '状态目录（数据库、日志、附件）。默认是仓库里的 .data，或 MARINA_DATA_DIR' },
      'allow-origin': { kind: 'repeatable', value: '来源', help: '额外允许的网页来源，开发界面时用（可以写多次）' },
    },
    detail: ['服务端只监听回环地址。要让别的设备连入，在界面的「共享与访问」里打开「网络访问」。'],
  },
  async run(context) {
    const args = context.args;
    const port = text(args, 'port');
    if (port !== undefined && !/^\d{1,5}$/.test(port)) throw usageError('--port 要是 0 到 65535 之间的整数', 'serve');
    const forward = [
      ...(port === undefined ? [] : ['--port', port]),
      ...(text(args, 'data-dir') === undefined ? [] : ['--data-dir', text(args, 'data-dir') ?? '']),
      ...list(args, 'allow-origin').flatMap((origin) => ['--allow-origin', origin]),
    ];
    const home = process.env['MARINA_HOME'];
    const launcher = home === undefined ? null : home + '/bin/marina';
    const useLauncher = launcher !== null && forward.length === 0 && existsSync(launcher);
    const child = useLauncher
      ? spawn(process.execPath, [launcher, '__run'], { stdio: 'inherit' })
      : spawn(process.execPath, [serverEntry, ...forward], { stdio: 'inherit' });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.on(signal, () => child.kill(signal));
    }
    if (useLauncher) context.sink.err('（已安装的 Ruddan：serve 由启动器接管）');
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
    return code ?? 1;
  },
};
