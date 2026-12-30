/**
 * 「共享与访问」的打桩：生成配对码、批准与拒绝待审批的设备、调整作用域、吊销、访客链接。
 * 行为照着服务端的远程鉴权包来，错误码也用它的那几个，所以界面对着演示数据调通，换成真实服务端不用改。
 * 纯逻辑，不依赖 React 与 DOM。
 *
 * 相对路径 import 一律带扩展名。
 */
import {
  TransportError,
  type DeviceInfo,
  type DeviceRole,
  type PairingGrantView,
  type Scope,
  type SessionInfo,
  type StubContext,
  type StubMethods,
  type StubWorld,
} from '../../lib/transport.ts';
import { accepted, requireThread } from '../threads/shared/bridge.ts';
import { bytesToBase64 } from '../threads/shared/bytes.ts';
import { pairingLink, ROLE_PRESETS } from './scopes.ts';

export interface PairingStubOptions {
  /** 默认取浏览器或 Node 的安全随机数；测试里换成确定的。 */
  randomBytes?: (count: number) => Uint8Array;
}

const PAIRING_CODE_TTL = 10 * 60_000;
const GUEST_LINK_TTL = 24 * 60 * 60_000;
/** 配对码用的字母表：32 个字符，没有容易看错的 I、L、O、U。 */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

interface PairingState {
  counter: number;
  /** 还没用掉的配对码。真实服务端只存它的哈希；演示里存着原样，方便刷新页面后继续显示。 */
  codes: PairingGrantView[];
}

const states = new WeakMap<StubWorld, PairingState>();

const secureRandom = (count: number): Uint8Array => crypto.getRandomValues(new Uint8Array(count));

function stateOf(world: StubWorld): PairingState {
  let state = states.get(world);
  if (!state) {
    state = { counter: 100, codes: [] };
    states.set(world, state);
  }
  return state;
}

function requireDevice(world: StubWorld, deviceId: string): DeviceInfo {
  const device = world.devices.find((candidate) => candidate.id === deviceId);
  if (!device) throw new TransportError('not_found', '设备不存在');
  return device;
}

function requireSession(world: StubWorld, sessionId: string): SessionInfo {
  const session = world.sessions.find((candidate) => candidate.id === sessionId);
  if (!session) throw new TransportError('not_found', '会话不存在');
  return session;
}

const isSubset = (inner: readonly Scope[], outer: readonly Scope[]): boolean => inner.every((scope) => outer.includes(scope));

/** 把一台设备的作用域改成 wanted，它还没被吊销的会话立刻跟着变（与服务端一致）。 */
function applyScopes(world: StubWorld, device: DeviceInfo, wanted: Scope[]): void {
  device.scopes = wanted;
  for (const session of world.sessions) {
    if (session.deviceId === device.id && session.revokedAt === null) session.scopes = [...wanted];
  }
}

export function createPairingStub(world: StubWorld, options: PairingStubOptions = {}): Partial<StubMethods> {
  const random = options.randomBytes ?? secureRandom;
  const state = stateOf(world);
  const nextId = (prefix: string): string => `${prefix}-${++state.counter}`;

  return {
    /** 生成一次性配对码（FR-RMT-04）。只能授予发起者自己持有的作用域的子集；本机连接持有全部。 */
    'env.pair.create': (params, ctx) => {
      const role: DeviceRole = params.role ?? 'responder';
      const scopes = [...new Set(params.scopes ?? [...ROLE_PRESETS[role]])];
      let flat = '';
      for (const byte of random(10)) flat += CODE_ALPHABET[byte % CODE_ALPHABET.length] ?? '0';
      const code = `${flat.slice(0, 5)}-${flat.slice(5)}`;
      const grant: PairingGrantView = {
        id: nextId('pair'),
        code,
        url: params.baseUrl === undefined ? null : pairingLink(params.baseUrl, code),
        expiresAt: ctx.now() + PAIRING_CODE_TTL,
        scopes,
        role,
        requireApproval: params.requireApproval === true,
      };
      // 只留还没过期的，旧的一并作废：同一时刻界面上只展示最后一个。
      state.codes = [grant];
      return grant;
    },

    'session.list': () => ({ devices: world.devices.map((device) => ({ ...device })), sessions: world.sessions.map((session) => ({ ...session })) }),

    'session.revoke': (params, ctx) => {
      const session = requireSession(world, params.sessionId);
      if (session.revokedAt === null) session.revokedAt = ctx.now();
      return accepted();
    },

    'session.revokeDevice': (params, ctx) => {
      const device = requireDevice(world, params.deviceId);
      if (device.state !== 'revoked') {
        device.state = 'revoked';
        device.revokedAt = ctx.now();
      }
      for (const session of world.sessions) {
        if (session.deviceId === device.id && session.revokedAt === null) session.revokedAt = ctx.now();
      }
      return accepted();
    },

    /** 全部吊销：设备取消配对、会话断开、还没用掉的配对码作废（FR-RMT-09）。本机连接不是会话，不受影响。 */
    'session.revokeAll': (_params, ctx) => {
      const at = ctx.now();
      for (const device of world.devices) {
        if (device.state === 'revoked') continue;
        device.state = 'revoked';
        device.revokedAt = at;
      }
      for (const session of world.sessions) {
        if (session.revokedAt === null) session.revokedAt = at;
      }
      state.codes = [];
      return accepted();
    },

    /** 调整设备的角色或作用域；不能超过配对时授予的范围，要放大只能重新配对（FR-RMT-05、19）。 */
    'session.updateDevice': (params) => {
      const device = requireDevice(world, params.deviceId);
      if (device.state === 'revoked') throw new TransportError('session_revoked', '这台设备已经被取消配对');
      const role = params.role ?? device.role;
      const wanted = [...new Set(params.scopes ?? [...ROLE_PRESETS[role]])];
      if (!isSubset(wanted, device.grantedScopes)) {
        throw new TransportError('scope_escalation', '设备的作用域不能超过配对时授予的范围，要放大请重新配对');
      }
      device.role = role;
      applyScopes(world, device, wanted);
      return { device: { ...device } };
    },

    'session.approveDevice': (params) => {
      const device = requireDevice(world, params.deviceId);
      if (device.state !== 'pending') throw new TransportError('not_pending', '这台设备不在等待批准');
      device.state = 'active';
      return { device: { ...device } };
    },

    'session.rejectDevice': (params, ctx) => {
      const device = requireDevice(world, params.deviceId);
      if (device.state !== 'pending') throw new TransportError('not_pending', '这台设备不在等待批准');
      device.state = 'revoked';
      device.revokedAt = ctx.now();
      return accepted();
    },

    /** 只读访客链接：只能看一个线程，不需要对方注册。令牌只在这一次响应里出现（FR-RMT-10）。 */
    'guest.create': (params, ctx) => {
      requireThread(world, params.threadId);
      const token = bytesToBase64(random(32)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const session: SessionInfo = {
        id: nextId('ses-guest'),
        kind: 'guest',
        deviceId: null,
        scopes: ['thread:read'],
        guestThreadId: params.threadId,
        createdAt: ctx.now(),
        lastActiveAt: ctx.now(),
        idleExpiresAt: ctx.now() + (params.ttlMs ?? GUEST_LINK_TTL),
        revokedAt: null,
      };
      world.sessions.push(session);
      return { id: session.id, token, expiresAt: session.idleExpiresAt, threadId: params.threadId };
    },

    'guest.close': (params, ctx) => {
      const session = requireSession(world, params.id);
      if (session.kind !== 'guest') throw new TransportError('not_found', '这条访客链接不存在');
      if (session.revokedAt === null) session.revokedAt = ctx.now();
      return accepted();
    },
  };
}
