import { createRequire } from 'node:module';

// 回调须同步验证并在响应前入库。只有已配置的机器人真正收发时，才需要加载平台协议。
const load = createRequire(import.meta.url);
let gateway: typeof import('@marina/im-gateway') | undefined;
export function platformGateway() {
  return gateway ??= load('@marina/im-gateway') as typeof import('@marina/im-gateway');
}

// 配置损坏或平台实现无法加载时，报告失败，不在异常处理里再次尝试加载。
export function deliveryOutcome(error: unknown) {
  return gateway && error instanceof gateway.PlatformDeliveryError ? error.outcome : 'failed';
}
