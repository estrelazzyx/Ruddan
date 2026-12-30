/**
 * 把一份内容存成文件（诊断包导出用，FR-OPS-04）。
 *
 * 相对路径 import 一律带扩展名。
 */

/** 触发一次下载：内容做成临时地址，点一个看不见的链接，然后把这个地址放掉。 */
export function downloadText(filename: string, text: string, type = 'application/json'): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.hidden = true;
  try {
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    // 立刻放掉的话有的浏览器还没开始下载；等一小会儿。
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

interface ExportHost {
  __marinaDesktop?: boolean;
  __marinaLocalDownloads?: boolean;
  webkit?: { messageHandlers?: { marina?: { postMessage(message: unknown): Promise<unknown> } } };
}

/** 桌面壳仍会独立检查窗口和来源。这个提示只用于界面展示。 */
export function canRequestDownload(): boolean {
  return (window as ExportHost).__marinaLocalDownloads !== false;
}

/** 浏览器只知道已请求下载，只有系统保存面板能确认写入或取消。 */
export async function exportJson(
  kind: 'diagnostics' | 'telemetry', text: string,
): Promise<'requested' | 'saved' | 'cancelled'> {
  if (!canRequestDownload()) throw new Error('local downloads unavailable');
  const host = window as ExportHost;
  if (host.__marinaDesktop) {
    // Swift 壳禁止 blob: 导航，系统面板负责命名和选择位置。
    const saved = await host.webkit?.messageHandlers?.marina?.postMessage({ type: kind + '.save', json: text });
    if (typeof saved !== 'boolean') throw new Error('save unavailable');
    return saved ? 'saved' : 'cancelled';
  }
  const date = new Date();
  const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  downloadText(kind === 'telemetry' ? 'ruddan-telemetry.json' : `ruddan-diagnostics-${day}.json`, text);
  return 'requested';
}
