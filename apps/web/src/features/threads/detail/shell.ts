/**
 * 宿主终端的极简模拟：够用来验证“每个线程能打开一个自己的终端，并且和智能体的终端分开”
 * （FR-TRM-01、03）。纯逻辑。
 *
 * 相对路径 import 一律带扩展名。
 */

export interface ShellState {
  /** 当前输入到一半的一行。 */
  line: string;
}

export function createShellState(): ShellState {
  return { line: '' };
}

function runCommand(line: string, cwd: string): string {
  const [name, ...args] = line.trim().split(/\s+/);
  switch (name) {
    case undefined:
    case '':
      return '';
    case 'pwd':
      return cwd;
    case 'ls':
      return 'src\r\npackage.json\r\nREADME.md';
    case 'clear':
      return '\u001b[2J\u001b[H';
    case 'git':
      return args[0] === 'status' ? 'On branch marina/demo\r\nnothing to commit, working tree clean' : 'usage: git status';
    case 'echo':
      return args.join(' ');
    case 'help':
      return '可用的命令：help、ls、pwd、echo、git status、clear';
    default:
      return `zsh: command not found: ${name}`;
  }
}

/**
 * 喂一串按键，返回终端应该写出的原始文本（含回显与提示符）。
 * 行尾一律用 \r\n：终端仿真不会自动把 \n 当成换行，这和真实伪终端的输出一致。
 */
export function feedShell(state: ShellState, data: string, cwd: string): string {
  let out = '';
  const prompt = (): string => `${cwd}$ `;
  for (const char of data) {
    if (char === '\r' || char === '\n') {
      const line = state.line;
      state.line = '';
      const output = runCommand(line, cwd);
      out += `\r\n${output}${output ? '\r\n' : ''}${prompt()}`;
    } else if (char === '\u007f') {
      if (state.line.length > 0) {
        state.line = state.line.slice(0, -1);
        out += '\b \b';
      }
    } else if (char === '\u0003') {
      state.line = '';
      out += `^C\r\n${prompt()}`;
    } else if (char >= ' ') {
      state.line += char;
      out += char;
    }
  }
  return out;
}
