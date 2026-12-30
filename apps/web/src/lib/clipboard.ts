/**
 * 复制到剪贴板。浏览器不允许时（不是安全上下文、用户没授权、内嵌浏览器限制）如实返回 false，
 * 由界面提示手动复制；不抛错，也不假装复制成功。
 *
 * 相对路径 import 一律带扩展名。
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
