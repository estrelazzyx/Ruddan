import type { Preferences } from '../../../lib/preferences.ts';

export type PreviewSize = Preferences['browserSize'];
export const zoomOptions = [0, 0.5, 0.75, 1] as const;
export type PreviewZoom = typeof zoomOptions[number];

// CSS 像素决定断点。缩放只改变绘制大小，拖动分栏不重载也不把桌面网站切成移动布局。
export function previewViewport(size: PreviewSize, desktop: boolean, panel: number, height: number, zoom: PreviewZoom) {
  const available = Math.max(1, Math.floor(panel));
  const width = size === 'desktop' ? 1280 : size === 'tablet' ? 768 : size === 'mobile' ? 390
    : size === 'auto' && desktop ? Math.max(1024, available) : available;
  const scale = size === 'fit' ? 1 : zoom || Math.min(1, available / width);
  return {
    width, height:Math.max(1, Math.floor(height / scale)), scale,
    frameWidth:Math.ceil(width * scale), frameHeight:Math.max(1, Math.floor(height / scale) * scale),
  };
}
