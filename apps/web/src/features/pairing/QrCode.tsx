/**
 * 把一段文字画成二维码。模块逐个用矢量方块画出来，颜色写死成白底黑块：深色主题下也要能被扫出来。
 * 不用 innerHTML，也不生成位图。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useMemo, type JSX } from 'react';
import qrcode from 'qrcode-generator';

/** 静区（四周留白的模块数）。留两格足够手机相机识别。 */
const MARGIN = 2;

export function QrCode(props: { value: string; label: string }): JSX.Element | null {
  const modules = useMemo((): { size: number; dark: [number, number][] } | null => {
    try {
      const qr = qrcode(0, 'M');
      qr.addData(props.value, 'Byte');
      qr.make();
      const count = qr.getModuleCount();
      const dark: [number, number][] = [];
      for (let row = 0; row < count; row += 1) {
        for (let col = 0; col < count; col += 1) {
          if (qr.isDark(row, col)) dark.push([col, row]);
        }
      }
      return { size: count, dark };
    } catch {
      // 内容长到编不进去（这里的链接不会）：不画，调用方照常显示文字链接。
      return null;
    }
  }, [props.value]);

  if (!modules) return null;
  const size = modules.size + MARGIN * 2;
  return (
    <svg className="m-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={props.label} shapeRendering="crispEdges">
      <rect x={0} y={0} width={size} height={size} fill="#ffffff" />
      {modules.dark.map(([col, row]) => (
        <rect key={`${col}:${row}`} x={col + MARGIN} y={row + MARGIN} width={1} height={1} fill="#101214" />
      ))}
    </svg>
  );
}
