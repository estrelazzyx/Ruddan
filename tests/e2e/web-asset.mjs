import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// 热更新的预览目录保留旧文件供已打开的页面使用。只暂停当前入口实际引用的模块。
export function activeChunk(assets, name) {
  const html = readFileSync(join(assets, '..', 'index.html'), 'utf8');
  const entries = [...html.matchAll(/<script\b[^>]*\bsrc="\/assets\/([\w.-]+\.js)"/g)]
    .map(match => readFileSync(join(assets, match[1]), 'utf8'));
  assert.ok(entries.length, '应找到本次构建的入口脚本');
  const options = readdirSync(assets).filter(file => file.startsWith(name + '-') && file.endsWith('.js')
    && entries.some(source => source.includes('/' + file)));
  assert.equal(options.length, 1, name + ' 应按需加载且只引用一个版本');
  return options[0];
}
