/**
 * 运行模式相关的小工具。纯逻辑，打桩与界面共用。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { PermissionMode } from '../../../lib/transport.ts';

/** 选一个提供方支持的档位；它不支持想要的那一档时才回落到监督（FR-PRM-01、06）。 */
export function pickMode(supported: readonly PermissionMode[], wanted: PermissionMode): PermissionMode | null {
  if (supported.includes(wanted)) return wanted;
  if (supported.includes('supervised')) return 'supervised';
  return supported[0] ?? null;
}

/** 这个提供方是以终端接入的吗（输出是原始终端，可以随时切过去看，FR-TRM-02）。 */
export function isTerminalOutput(capabilities: { output: 'terminal' | 'structured' }): boolean {
  return capabilities.output === 'terminal';
}
