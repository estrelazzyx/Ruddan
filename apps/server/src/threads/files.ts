import type { ComposeAttachment } from './compose.ts';

// 只接收实际字节，不接受客户端给出的本机路径或 MIME 声明。
function sniff(bytes: Buffer): string {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString())) return 'image/gif';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return 'application/octet-stream';
}

export function decodeFiles(files: { name: string; base64: string }[]) {
  const records = new Map<string, ComposeAttachment>();
  const images: { mediaType: string; data: string }[] = [];
  for (const [index, file] of files.entries()) {
    const bytes = Buffer.from(file.base64, 'base64');
    const id = 'file-' + index;
    const contentType = sniff(bytes);
    if (contentType.startsWith('image/')) images.push({ mediaType: contentType, data: file.base64 });
    records.set(id, { id, name: file.name, contentType, bytes: bytes.length, read: () => bytes });
  }
  return { records, images };
}
