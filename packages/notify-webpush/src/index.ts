/**
 * @marina/notify-webpush 的公开入口。
 * Web Push（WP-10）：RFC 8291 消息加密、RFC 8292 VAPID、发送与订阅管理。
 * 由用户自己的服务端直接发往浏览器推送服务，不经过 Ruddan 的云（FR-NTF-02）。只用 node:crypto。
 */
export {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TTL_SECONDS,
  createWebPushSender,
  outcomeFor,
  parseEndpoint,
  type SendOptions,
  type SenderOptions,
  type WebPushSender,
} from './send.ts';
export {
  DEFAULT_RECORD_SIZE,
  MAX_PAYLOAD_BYTES,
  encryptPayload,
  type EncryptedPayload,
  type EncryptOptions,
  type PushKeys,
} from './encryption.ts';
export {
  VAPID_DEFAULT_TTL_SECONDS,
  VAPID_MAX_TTL_SECONDS,
  createVapidAuthorization,
  generateVapidKeyPair,
  originOf,
  validateVapidKeyPair,
  verifyVapidToken,
  type VapidAuthorizationInput,
} from './vapid.ts';
export { UNCOMPRESSED_POINT_LENGTH, generateKeyPair, isMatchingKeyPair, keyPairFromPrivateKey } from './p256.ts';
export { fromBase64url, isLoopbackHostname, toBase64url } from './bytes.ts';
export { createMemorySubscriptionStore } from './store-memory.ts';
export {
  DEFAULT_URGENCY,
  createWebPushSink,
  defaultLinkFor,
  serializeMessage,
  type WebPushSink,
  type WebPushSinkOptions,
} from './sink.ts';
export {
  WebPushError,
  type FetchLike,
  type PushSubscription,
  type PushSubscriptionStore,
  type SendOutcome,
  type SubscriptionSource,
  type Urgency,
  type VapidKeyPair,
  type WebPushErrorCode,
  type WebPushMessage,
} from './types.ts';
