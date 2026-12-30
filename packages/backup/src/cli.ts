/**
 * 命令行入口。安装之后由启动器以 `marina backup` / `marina restore` 的名义调用；开发期可以直接用：
 *   node packages/backup/src/cli.ts create  --data-dir <数据目录> --out <备份目录或 .tar.gz>
 *   node packages/backup/src/cli.ts verify  <备份>
 *   node packages/backup/src/cli.ts restore <备份> --data-dir <数据目录>
 *   node packages/backup/src/cli.ts export  <备份> --out <目录>
 */
import { resolve } from 'node:path';
import { createBackup, exportBackup, restoreBackup, verifyBackup } from './index.ts';

const USAGE = `用法：
  marina-backup create  --data-dir <数据目录> --out <备份目录或 .tar.gz>
  marina-backup verify  <备份>
  marina-backup restore <备份> --data-dir <数据目录>
  marina-backup export  <备份> --out <目录>`;

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

function take(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  return index >= 0 ? (argv[index + 1] ?? '') : '';
}

function main(argv: string[]): void {
  const [command, ...rest] = argv;
  // 位置参数只认第一个：备份的路径。其余都是成对的选项。
  const positional = rest[0] && !rest[0].startsWith('--') ? [rest[0]] : [];
  switch (command) {
    case 'create': {
      const dataDir = take(rest, '--data-dir');
      const out = take(rest, '--out');
      if (!dataDir || !out) fail(`create 需要 --data-dir 和 --out。\n${USAGE}`, 2);
      const { out: written, manifest } = createBackup({ dataDir, out, appVersion: take(rest, '--app-version') || undefined });
      console.log(`备份已写到 ${written}`);
      console.log(`  时间 ${manifest.createdAt}`);
      console.log(`  记录 ${Object.entries(manifest.tables).map(([table, count]) => `${table} ${count} 行`).join('，') || '无'}`);
      return;
    }
    case 'verify': {
      const target = positional[0];
      if (!target) fail(`verify 需要指明备份。\n${USAGE}`, 2);
      const report = verifyBackup(target);
      for (const problem of report.problems) console.error(`问题：${problem}`);
      console.log(report.ok ? `备份完好：${resolve(target)}` : `备份有问题：${resolve(target)}`);
      process.exitCode = report.ok ? 0 : 1;
      return;
    }
    case 'restore': {
      const target = positional[0];
      const dataDir = take(rest, '--data-dir');
      if (!target || !dataDir) fail(`restore 需要备份和 --data-dir。\n${USAGE}`, 2);
      const result = restoreBackup({ backup: target, dataDir });
      console.log(`已恢复到 ${result.restoredTo}`);
      if (result.keptOldDataAt) console.log(`原来的数据保留在 ${result.keptOldDataAt}，确认无误后可以手动删除`);
      return;
    }
    case 'export': {
      const target = positional[0];
      const out = take(rest, '--out');
      if (!target || !out) fail(`export 需要备份和 --out。\n${USAGE}`, 2);
      const tables = exportBackup(target, out);
      console.log(`已导出到 ${resolve(out)}`);
      console.log(`  ${Object.entries(tables).map(([table, count]) => `${table}.jsonl ${count} 行`).join('，') || '无'}`);
      return;
    }
    default:
      fail(`${USAGE}`, 2);
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
