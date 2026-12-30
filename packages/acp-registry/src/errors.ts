/**
 * 出错原因都是固定的字符串：调用方按它分支、按它给界面文案，不按错误文字。
 */
export type RegistryErrorReason =
  | 'disabled_by_admin'
  | 'agent_disabled'
  | 'not_found'
  | 'not_installed'
  | 'install_in_progress'
  | 'confirmation_required'
  | 'invalid_index'
  | 'too_large'
  | 'unsupported_platform'
  | 'unsupported_distribution'
  | 'checksum_missing'
  | 'unsafe_url'
  | 'network_error'
  | 'timeout'
  | 'redirect_refused'
  | 'http_error'
  | 'checksum_mismatch'
  | 'unsupported_archive'
  | 'corrupt_archive'
  | 'unsafe_entry'
  | 'command_missing'
  | 'integrity_failed'
  | 'io_error';

export class RegistryError extends Error {
  readonly reason: RegistryErrorReason;

  constructor(reason: RegistryErrorReason, message: string) {
    super(message);
    this.name = 'RegistryError';
    this.reason = reason;
  }
}
