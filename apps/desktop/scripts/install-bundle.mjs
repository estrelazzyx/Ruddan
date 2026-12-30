#!/usr/bin/env node
// 首次运行：把应用包里带的那份 Ruddan 装到用户的安装根目录。桌面壳在发现还没有启动器时调用它。
//
//   node apps/desktop/scripts/install-bundle.mjs --from <应用包里的 Ruddan 根目录> --home <用户的安装根目录>
//
// 规则在 ../src/install-bundle.ts（有测试）：数据目录不碰、已有的启动器不重写、不降级、换程序副本是原子的。
import { installFromBundle } from '../src/install-bundle.ts';

function parse(argv) {
  const options = { from: '', home: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if ((flag === '--from' || flag === '--home') && value !== undefined) {
      options[flag.slice(2)] = value;
      i += 1;
    } else if (flag === '--help' || flag === '-h') {
      options.help = true;
    } else {
      throw new Error(`不认识的参数：${flag}`);
    }
  }
  if (!options.help && (!options.from || !options.home)) throw new Error('要同时给出 --from 与 --home');
  return options;
}

try {
  const options = parse(process.argv.slice(2));
  if (options.help) {
    console.log('用法：install-bundle.mjs --from <应用包里的 Ruddan 根目录> --home <用户的安装根目录>');
    process.exit(0);
  }
  const report = await installFromBundle({ from: options.from, home: options.home });
  console.log(`安装根目录  ${report.home}`);
  console.log(`程序副本    ${report.release === null ? '沿用已有的' : report.release}`);
  console.log(`Node 运行时 ${report.runtimeInstalled ? '已装上' : '沿用已有的'}`);
  console.log(`启动器      ${report.launcher === 'written' ? '已写入' : '沿用已有的'}`);
  for (const line of report.kept) console.log(`保留        ${line}`);
} catch (error) {
  console.error(`install-bundle: ${error?.message || String(error)}`);
  process.exit(1);
}
