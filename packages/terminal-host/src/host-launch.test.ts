import assert from 'node:assert/strict';
import { it } from 'node:test';
import { hostLaunch } from './host-launch.ts';

const file = '/home/John Doe/主机 90%/$test/node';
const args = ['运行目录/host-main.ts', '--socket', '/tmp/带 & 空格/term.sock'];
const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const userService = {
  MARINA_SYSTEMD_USER: '1',
  XDG_RUNTIME_DIR: '/run/user/501',
  MARINA_DATA_DIR: '/private',
  OTHER_OPTION: '仅供主进程使用',
};

it('FR-ENV-01 FR-TRM-07 Linux 用户服务单独跟踪终端宿主，保持原始参数和受限环境', () => {
  const launch = hostLaunch(file, args, env, 'linux', userService);
  assert.equal(launch.file, '/usr/bin/systemd-run');
  for (const option of ['--user', '--scope', '--collect']) assert.ok(launch.args.includes(option));
  assert.deepEqual(launch.args.slice(launch.args.indexOf('--')), ['--', file, ...args]);
  assert.deepEqual(launch.env, { ...env, XDG_RUNTIME_DIR: userService.XDG_RUNTIME_DIR });
  assert.ok(!('XDG_RUNTIME_DIR' in env));
});

it('FR-TRM-07 普通 Linux、macOS 和 Windows 直接启动宿主，不因登录桌面提供用户总线而改用服务', () => {
  for (const [platform, server] of [
    ['linux', { XDG_RUNTIME_DIR: '/run/user/501', INVOCATION_ID: 'other' }],
    ['linux', { ...userService, MARINA_SYSTEMD_USER: '0' }],
    ['darwin', userService],
    ['win32', userService],
  ] as const) {
    assert.deepEqual(hostLaunch(file, args, env, platform, server), { file, args, env });
  }
});
