import type { Platform } from '../verify.ts';
import type { PlatformConfig, PlatformKey } from './types.ts';

interface Fields { required: PlatformKey[]; optional: PlatformKey[] }

const fields: Record<Platform, Fields> = {
  telegram: { required: ['secret', 'botToken'], optional: ['botUsername'] },
  feishu: { required: ['appId', 'appSecret', 'token'], optional: ['secret'] },
  dingtalk: { required: ['appKey', 'appSecret', 'robotCode'], optional: ['cardTemplateId','cardRouteKey','cardSecret','corpId'] },
  wecom: { required: ['corpId', 'agentId', 'corpSecret', 'token', 'encodingAesKey'], optional: [] },
  slack: { required: ['secret', 'botToken'], optional: [] },
  discord: { required: ['publicKey', 'botToken', 'appId'], optional: [] },
};

/** Copies let the settings UI order keys without changing validation for the next request. */
export function platformConfigFields(platform: Platform): Fields {
  if (!Object.hasOwn(fields, platform)) throw new Error('Unknown IM platform');
  const { required, optional } = fields[platform];
  return { required: [...required], optional: [...optional] };
}

function valid(platform: Platform, key: PlatformKey, value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 4096 || !value || /[\s\p{Cc}]/u.test(value)) return false;
  if (key === 'publicKey') return /^[a-fA-F0-9]{64}$/.test(value);
  if (platform === 'dingtalk' && key === 'cardTemplateId') return /^[\w.-]{1,128}$/.test(value);
  if (platform === 'dingtalk' && ['cardRouteKey','corpId'].includes(key)) return /^[\w.:-]{1,128}$/.test(value);
  if (key === 'encodingAesKey') return /^[A-Za-z0-9+/]{43}$/.test(value);
  if (key === 'agentId') return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
  if (key === 'appId' && platform === 'discord') return /^[1-9]\d{0,19}$/.test(value);
  if (platform === 'telegram' && key === 'secret') return /^[A-Za-z0-9_-]{1,256}$/.test(value);
  if (key === 'botUsername') return /^@?[A-Za-z][A-Za-z0-9_]{4,31}$/.test(value);
  if (platform === 'telegram' && key === 'botToken') return /^[1-9]\d*:[A-Za-z0-9_-]+$/.test(value);
  if (key === 'botToken') return /^[!-~]+$/.test(value);
  return true;
}

/** Missing or malformed field names only. Never return or log a credential. */
export function validatePlatformConfig(config: PlatformConfig): PlatformKey[] {
  const { required, optional } = platformConfigFields(config.platform);
  const present = optional.filter(key => config[key] !== undefined && config[key] !== '');
  const check = config.platform === 'dingtalk' && present.length ? optional : present;
  return [...required, ...check].filter(key => !valid(config.platform, key, config[key]));
}
