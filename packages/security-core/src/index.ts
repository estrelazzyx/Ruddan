/**
 * @marina/security-core：安全边界原语。
 * 纯库，只依赖 Node 内置模块，不监听端口、不碰数据库。服务端在边界处调用，见 README.md。
 */

export {
  ConfineError,
  canonicalPath,
  createReadScope,
  isInside,
  openInsideRoot,
  realDirectory,
  resolveInside,
  writeFileInside,
} from './confine.ts';
export type { ConfineErrorCode, ReadScope, ReadScopeOptions, WriteInsideOptions } from './confine.ts';

export { MIN_KEY_BYTES, createResourceKey, signResource, verifyResource } from './signed-resource.ts';
export type { ResourceGrant, VerifyFailure, VerifyOptions, VerifyResult } from './signed-resource.ts';

export {
  MIN_SECRET_LENGTH,
  PLACEHOLDER,
  createRedactor,
  isSecretKey,
  maskKnownSecrets,
  redactSocketAddress,
} from './redact.ts';
export type { Redactor, RedactorOptions } from './redact.ts';

export { AttachmentError, AttachmentStore } from './attachments.ts';
export type {
  AttachmentErrorCode,
  AttachmentMeta,
  AttachmentStoreOptions,
  AttachmentUsage,
  StoredAttachment,
} from './attachments.ts';

// 不可信内容的边界。这一块不依赖 Node 的模块，Web 可以从不带 Node 模块的子路径 `@marina/security-core/untrusted` 直接引。
export {
  LINK_REJECTION_TEXT,
  PREVIEW_ISOLATION,
  PREVIEW_REASON_TEXT,
  checkImageUrl,
  checkLinkUrl,
  classifyPreview,
  mayExposeBridge,
  previewHeaders,
} from './untrusted.ts';
export type {
  BridgeFrame,
  LinkKind,
  LinkOptions,
  LinkRejection,
  LinkVerdict,
  PreviewInput,
  PreviewMode,
  PreviewReason,
  PreviewVerdict,
} from './untrusted.ts';
