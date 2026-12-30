import type { TransportFacts, TransportGuard } from './types.ts';

/** 回环地址：localhost、127.0.0.0/8、::1。 */
export function isLoopbackHostname(hostname: string): boolean {
  // URL 对 IPv6 主机名会加方括号。
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  // 整个 127.0.0.0/8 都是回环地址，所以第一段必须恰好是 127。
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** 从一个地址推断连接所经通道的事实。解析不了的地址按最严格的情况算：既不是回环，也没有 TLS。 */
export function transportFactsFor(url: string): TransportFacts {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { loopback: false, tls: false };
  }
  return { loopback: isLoopbackHostname(parsed.hostname), tls: parsed.protocol === 'https:' };
}

/**
 * 生产用的通道守卫（FR-SEC-07）。
 * 经 TLS 配对得到的会话不得降级到非回环的明文通道；回环是本机内部，不算降级。
 */
export const transportGuard: TransportGuard = {
  check: (session, actual) => (session.minTransport === 'tls' && !actual.tls && !actual.loopback ? 'tls_required' : null),
};

const PAIRING_CODE_PATTERN = /^[0-9A-Z-]{4,40}$/;

/**
 * 生成配对链接（FR-RMT-04）。配对码只放在片段里（#pair=…）：片段不会随请求发给任何服务器，
 * 也不进服务器的访问日志。基地址里原有的查询串一律丢掉，免得别的秘密被顺手带进去。
 */
export function buildPairingLink(baseUrl: string, code: string): string {
  if (!PAIRING_CODE_PATTERN.test(code)) throw new Error('配对码不合法');
  const url = new URL(baseUrl);
  url.search = '';
  const fragment = new URLSearchParams(url.hash.replace(/^#/, ''));
  fragment.set('pair', code);
  url.hash = fragment.toString();
  return url.toString();
}

/** 从配对链接里取出配对码。没有或格式不对时返回 null。 */
export function pairingCodeFromLink(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  const code = new URLSearchParams(url.hash.replace(/^#/, '')).get('pair');
  return code !== null && PAIRING_CODE_PATTERN.test(code) ? code : null;
}
