/**
 * 这台设备上由命令行自己保管的两样东西：
 * - 环境簿（environments.json）：有哪些环境、各有哪些路由、当前是哪一个。不含秘密。
 * - 凭据库（credentials.json）：长效令牌与设备私钥，按环境存。**这是秘密**，文件权限收紧到本人可读。
 *   它不是操作系统的凭据库，原因写在 @marina/connect 的 credential.ts 里；桌面壳应当换成系统凭据库。
 *
 * 放哪里：装好的 Ruddan 里在 MARINA_HOME 下的 data/client/；只给了 MARINA_DATA_DIR 时在它下面的 client/；
 * 都没有（比如这台设备只当客户端用）就在 ~/.marina/client/。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createEnvironmentBook, createFileCredentialStore, parseBook, type CredentialStore, type EnvironmentBook } from './connect.ts';
import { CliError } from './errors.ts';

export interface ClientState {
  dir: string;
  book: EnvironmentBook;
  credentials: CredentialStore;
  /** 环境簿落盘。调用方改完之后调用。 */
  save(): void;
}

export function stateDir(env: Record<string, string | undefined> = process.env): string {
  if (env['MARINA_HOME']) return join(env['MARINA_HOME'], 'data', 'client');
  if (env['MARINA_DATA_DIR']) return join(env['MARINA_DATA_DIR'], 'client');
  return join(homedir(), '.marina', 'client');
}

export function loadState(env: Record<string, string | undefined> = process.env): ClientState {
  const dir = env['MARINA_CLIENT_DIR'] ?? stateDir(env);
  const bookPath = join(dir, 'environments.json');
  const credentials = createFileCredentialStore(join(dir, 'credentials.json'));
  let serialized: string | null = null;
  if (existsSync(bookPath)) {
    try {
      // 先自己解一遍，只为在读不懂的时候说清楚该怎么办；环境簿内部还会再解一次。
      parseBook(readFileSync(bookPath, 'utf8'));
      serialized = readFileSync(bookPath, 'utf8');
    } catch (error) {
      throw new CliError('storage', (error instanceof Error ? error.message : String(error)).replace(/^环境簿/, `环境簿（${bookPath}）`), {
        hint: '把它移开之后重新运行。重新配对一次就能把环境找回来',
      });
    }
  }
  const book = createEnvironmentBook({ serialized });
  return {
    dir,
    book,
    credentials,
    save() {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temporary = `${bookPath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
      writeFileSync(temporary, book.serialize(), { mode: 0o600 });
      renameSync(temporary, bookPath);
    },
  };
}

/** 只在测试里用：各自独立的一份状态，放在临时目录里。 */
export function temporaryState(): ClientState {
  return loadState({ MARINA_CLIENT_DIR: join(tmpdir(), `marina-cli-${randomBytes(6).toString('hex')}`) });
}

export const describeStateDir = (dir: string): string => dirname(dir);
