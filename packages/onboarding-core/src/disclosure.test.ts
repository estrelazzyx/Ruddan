import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDisclosure } from './disclosure.ts';
import type { DisclosureFacts, DisclosureItem } from './disclosure.ts';

const facts: DisclosureFacts = {
  dataDir: '/data/marina',
  dataLayout: ['数据库', '日志', '附件'],
  stopCommand: 'marina stop',
  uninstallCommand: 'marina uninstall',
  dataRemoval: '删除 /data/marina 目录',
  serviceRegistered: true,
  telemetryEnabled: false,
};

test('FR-INS-05 三件事都在，中英文各一份，事实全部来自入参', () => {
  const items = buildDisclosure(facts);
  assert.deepEqual(
    items.map((item) => item.id),
    ['dataLocation', 'noTelemetry', 'howToExit'],
  );
  for (const item of items) {
    for (const locale of ['zh', 'en'] as const) {
      assert.ok(item.title[locale].length > 0, `${item.id}.${locale}.title`);
      assert.ok(item.body[locale].length > 0, `${item.id}.${locale}.body`);
    }
  }
  const [where, telemetry, exit] = items as [DisclosureItem, DisclosureItem, DisclosureItem];
  // ① 数据存哪里。
  assert.match(where.body.zh, /\/data\/marina（数据库、日志、附件）/);
  assert.match(where.body.en, /\/data\/marina/);
  // ② 默认不上报任何使用数据。
  assert.match(telemetry.body.zh, /不采集代码、提示词、文件路径、项目名或账号信息/);
  assert.match(telemetry.body.en, /collects no code, prompts/);
  // ③ 如何完全退出：停服务、卸载、数据怎么彻底删除。
  assert.match(exit.body.zh, /marina stop.*marina uninstall.*\/data\/marina.*删除 \/data\/marina 目录/);
  assert.match(exit.body.en, /marina stop.*marina uninstall.*\/data\/marina/);
});

test('FR-INS-05 没有写死的路径和命令：换一组事实，文案跟着变', () => {
  const other = buildDisclosure({ ...facts, dataDir: '/elsewhere/m', stopCommand: 'svc stop marina', uninstallCommand: 'rm -rf /opt/marina' });
  assert.match(other[0]?.body.zh ?? '', /\/elsewhere\/m/);
  assert.doesNotMatch(other[0]?.body.zh ?? '', /\/data\/marina/);
  assert.match(other[2]?.body.zh ?? '', /svc stop marina.*rm -rf \/opt\/marina/);
});

test('FR-INS-05 没有注册为后台服务时，「退出」的措辞不同', () => {
  const service = buildDisclosure(facts)[2]?.body ?? { zh: '', en: '' };
  const manual = buildDisclosure({ ...facts, serviceRegistered: false })[2]?.body ?? { zh: '', en: '' };
  assert.match(service.zh, /^先运行 marina stop/);
  assert.match(manual.zh, /^先退出 Ruddan/);
  assert.match(manual.en, /^First quit Ruddan/);
  assert.notEqual(service.zh, manual.zh);
});

test('FR-INS-05 遥测开着就不能发首启告知；事实不全也不行', () => {
  assert.throws(() => buildDisclosure({ ...facts, telemetryEnabled: true }), /遥测必须是关闭的/); // security-allow(telemetry-on): 断言遥测开着时直接报错、发不出告知
  for (const missing of ['dataDir', 'stopCommand', 'uninstallCommand', 'dataRemoval'] as const) {
    assert.throws(() => buildDisclosure({ ...facts, [missing]: '  ' }), /缺少事实/, missing);
  }
});
