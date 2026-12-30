#!/usr/bin/env node
// 生成应用图标 src-tauri/icons/icon.png（512×512）。不依赖任何图像库：自己拼 PNG。
// 只是一个占位的图标：深色圆角方块加一枚白色的环。发布前请换成正式的设计（再用 `tauri icon` 生成各尺寸）。
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 指定 --web-192 或 --web-512 时，用相同图形生成主屏幕图标。
const web = /^--web-(192|512)$/.exec(process.argv[2] ?? '');
const SIZE = web ? Number(web[1]) : 512;
const target = fileURLToPath(new URL(web ? '../../web/public/marina-' + SIZE + '.png' : '../src-tauri/icons/icon.png', import.meta.url));

/** 圆角方形（背景）里套一个环（像一个控制台的光标），都是纯色。 */
const BACKGROUND = [24, 34, 48];
const FOREGROUND = [236, 244, 255];
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y += 1) {
  raw[y * (SIZE * 4 + 1)] = 0;
  for (let x = 0; x < SIZE; x += 1) {
    const dx = (x - SIZE / 2) * (512 / SIZE);
    const dy = (y - SIZE / 2) * (512 / SIZE);
    const inset = 24;
    const corner = 96;
    const qx = Math.max(Math.abs(dx) - (256 - inset - corner), 0);
    const qy = Math.max(Math.abs(dy) - (256 - inset - corner), 0);
    const inside = web !== null || Math.hypot(qx, qy) <= corner;
    const distance = Math.hypot(dx, dy);
    const ring = distance >= 96 && distance <= 132;
    const dot = Math.hypot(dx - 96, dy + 96) <= 30;
    const color = inside && (ring || dot) ? FOREGROUND : inside ? BACKGROUND : [0, 0, 0];
    const offset = y * (SIZE * 4 + 1) + 1 + x * 4;
    raw[offset] = color[0];
    raw[offset + 1] = color[1];
    raw[offset + 2] = color[2];
    raw[offset + 3] = inside ? 255 : 0;
  }
}

const crcTable = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = (buffer) => {
  let c = -1;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
const chunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};
const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0);
header.writeUInt32BE(SIZE, 4);
header[8] = 8;
header[9] = 6;
writeFileSync(target, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
console.log(`已生成 ${target}`);
