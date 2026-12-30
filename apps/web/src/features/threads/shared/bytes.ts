/**
 * 终端输出的字节与 base64 互转。原始终端输出按字节传输，不假设它是合法的 UTF-8 文本。
 * 纯逻辑，浏览器与 Node 都能用。
 *
 * 相对路径 import 一律带扩展名。
 */

const encoder = new TextEncoder();

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function encodeBase64(text: string): string {
  return bytesToBase64(utf8(text));
}

export function decodeBase64(dataBase64: string): Uint8Array {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 一帧可能切在多字节字符中间，所以这里带状态地解码。 */
export function createUtf8StreamDecoder(): (chunk: Uint8Array) => string {
  const decoder = new TextDecoder();
  return (chunk) => decoder.decode(chunk, { stream: true });
}
