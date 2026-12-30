// 仅使用系统自带的电源接口。所有命令和参数都是固定值，没有项目目录、设置文本或提供方参数。
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';

export type Supply = 'ac' | 'battery' | 'unknownPower';
export interface PowerCommand {
  file: string;
  args: string[];
}

// Windows 需要在同一个系统线程上设置和清除请求。由宿主服务退出或请求停止结束生命周期。
// 只请求系统保持运行，不请求屏幕常亮。没有修改任何全局电源计划。
const windowsSource = String.raw`
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class MarinaPower {
  [StructLayout(LayoutKind.Sequential)]
  struct Power {
    public byte ACLineStatus, BatteryFlag, BatteryLifePercent, SystemStatusFlag;
    public UInt32 BatteryLifeTime, BatteryFullLifeTime;
  }
  [DllImport("kernel32.dll")] static extern bool GetSystemPowerStatus(out Power power);
  [DllImport("kernel32.dll")] static extern UInt32 SetThreadExecutionState(UInt32 flags);
  const UInt32 continuous = 0x80000000;
  public static void Run(int pid) {
    using (var host = Process.GetProcessById(pid)) {
      string last = null;
      try {
        while (!host.HasExited) {
          Power supply;
          bool ok = GetSystemPowerStatus(out supply);
          string state = !ok ? "unknownPower" : supply.ACLineStatus == 1 ? "active" :
            supply.ACLineStatus == 0 ? "battery" : "unknownPower";
          if (last != state) {
            var flags = state == "active" ? continuous | 1u : continuous;
            if (SetThreadExecutionState(flags) == 0) throw new InvalidOperationException();
            Console.WriteLine(state);
            Console.Out.Flush();
            last = state;
          }
          if (host.WaitForExit(5000)) break;
        }
      } finally {
        SetThreadExecutionState(continuous);
      }
    }
  }
}
`;

export function powerCommand(platform: NodeJS.Platform): PowerCommand | null {
  switch (platform) {
    case 'darwin':
      // -s 由系统限定为接通外部电源时有效。-w 令服务被强制终止时也能释放请求。
      return { file: '/usr/bin/caffeinate', args: ['-s', '-w', String(process.pid)] };
    case 'linux':
      // 只阻止自动空闲，不接管关机、合盖或手动休眠。父进程退出时管道关闭，cat 也随之结束。
      return { file: '/usr/bin/systemd-inhibit', args: [
        '--what=idle', '--mode=block', '--who=Ruddan', '--why=Ruddan host on AC power', '--', '/bin/cat',
      ] };
    case 'win32':
      return {
        file: win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        args: ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command',
          "$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @'\n" + windowsSource + "'@\n[MarinaPower]::Run(" + process.pid + ')'],
      };
    default: return null;
  }
}

const posixEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };

export function startPowerProcess(command: PowerCommand): ChildProcess {
  const { SystemRoot, WINDIR, TEMP, TMP, ProgramData } = process.env;
  const env = process.platform === 'win32' ? { SystemRoot, WINDIR, TEMP, TMP, ProgramData } : posixEnv;
  return spawn(command.file, command.args, {
    stdio: ['pipe', 'pipe', 'ignore'], env, windowsHide: true, shell: false,
    cwd: process.platform === 'win32' ? SystemRoot : '/',
  });
}

function checkAcPower(): Promise<Supply> {
  return new Promise(resolve => {
    execFile('/usr/bin/systemd-ac-power', [], { cwd: '/', env: posixEnv, timeout: 2000, maxBuffer: 1024 },
      error => resolve(!error ? 'ac' : error.code === 1 ? 'battery' : 'unknownPower'));
  });
}

/** Linux 各类电源不一定都暴露 online。电池放电优先，忽略只给外设供电的电源。 */
export async function linuxSupply(root = '/sys/class/power_supply', fallback = checkAcPower): Promise<Supply> {
  try {
    const entries = await readdir(root);
    const read = (name: string, field: string) => readFile(join(root, name, field), 'utf8').then(s => s.trim(), () => '');
    let online = false, offline = false, charging = false, hasBattery = false;
    for (const name of entries) {
      if (await read(name, 'scope') === 'Device') continue;
      const kind = await read(name, 'type');
      if (kind === 'Battery' || kind === 'UPS') {
        if (await read(name, 'present') === '0') continue;
        hasBattery = true;
        const status = await read(name, 'status');
        if (status === 'Discharging') return 'battery';
        if (status === 'Charging') charging = true;
      } else if (kind === 'Mains' || kind.startsWith('USB') || kind === 'Wireless') {
        const value = await read(name, 'online');
        if (value === '1') online = true;
        if (value === '0') offline = true;
      }
    }
    if (online || charging) return 'ac';
    if (offline) return 'battery';
    if (hasBattery) return 'unknownPower';
    // 无电池的主机可能没有任何 sysfs 电源项，交给系统的电源检测工具。
    return await fallback();
  } catch { return 'unknownPower'; }
}
