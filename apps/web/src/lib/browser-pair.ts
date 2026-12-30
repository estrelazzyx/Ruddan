import { CLOSE_CODES, PROTOCOL_VERSION, type RedeemResultView, type ServerHello } from '@marina/contracts';
import type { HandshakeContext } from '@marina/client-runtime';
import { createLiveTransport, type LiveTransport } from './live-transport.ts';
import { deviceAuthenticate, MAX_CLOCK_SKEW_MS } from './device-auth.ts';
import { asCredential, type CredentialStore } from './device-credential.ts';
import { webCryptoSigner, type DeviceProofKey } from './device-key.ts';
import { assertSameEnvironment, FatalHandshakeError, isLocalHello } from './handshake.ts';
import { normalizePairingCode, validPairingCode } from './pairing-link.ts';
import { raceRoutes, readRoutes, type DeviceRoute } from './browser-routes.ts';
import { websocketWire } from './websocket-wire.ts';
import { TransportError } from './transport.ts';

export interface PairHost { environmentId: string; name: string }
export interface Claim {
  deviceId: string;
  check(): Promise<boolean>;
}
export type Access = { state: 'ready'; remote: boolean } | { state: 'pair'; host: PairHost; reason?: string };

function hostOf(first: ServerHello): PairHost {
  return { environmentId: first.environmentId, name: first.name };
}

// FR-OPS-09 先用不含凭据的请求核对主机和时钟。提交、认领都会重新建立连接，必须逐次检查。
async function checkPairHost(context: HandshakeContext, first: ServerHello, host: PairHost) {
  if (isLocalHello(first) || !host.environmentId || first.environmentId !== host.environmentId) {
    throw new FatalHandshakeError('wrong_environment', '配对目标已变化');
  }
  const descriptor = await assertSameEnvironment(context, host.environmentId);
  if (first.protocol !== PROTOCOL_VERSION || descriptor.protocol !== first.protocol) {
    throw new FatalHandshakeError('protocol', '主机与此浏览器的协议不匹配');
  }
  if (Math.abs(descriptor.now - Date.now()) > MAX_CLOCK_SKEW_MS) {
    throw new FatalHandshakeError('clock_skew', '请校准设备和主机的时间');
  }
}

/** 初次访问时就能说明时钟问题。等待用户输入时释放未授权连接。 */
export function browserConnection(url: string, store: CredentialStore, changed: (access: Access) => void,
  options: { remoteOnly?: boolean } = {}): LiveTransport {
  let host: PairHost | undefined;
  let current: WebSocket | undefined;
  let activeUrl = url;
  const retryAfter = new Map<string, number>();
  const live = createLiveTransport({
    url,
    monitor: { onTimeout: () => retryAfter.set(activeUrl, Date.now() + 10_000) },
    async dialSocket(signal) {
      const device = await store.load();
      signal.throwIfAborted();
      const routes = readRoutes(device?.routes, url);
      for (const [address, until] of retryAfter) if (until <= Date.now()) retryAfter.delete(address);
      const selected = device && routes.length
        ? await raceRoutes(url, routes, device.environmentId, signal, new Set(retryAfter.keys()))
        : undefined;
      const socket = selected?.socket ?? new WebSocket(url);
      activeUrl = selected?.url ?? url;
      current = socket;
      socket.addEventListener('close', event => {
        if (socket !== current) return;
        // 能完成 hello 却频繁掉线的路径也要给其他地址让路。
        retryAfter.set(activeUrl, Date.now() + 10_000);
        if (!host || event.code !== CLOSE_CODES.REVOKED) return;
        live.close();
        changed({ state: 'pair', host, reason: 'unauthorized' });
      });
      return selected ?? websocketWire(url, () => socket);
    },
    async authenticate(context, first) {
      host = hostOf(first);
      try {
        // 附加环境必须使用远程网关。切换地址时也不能把本机端口当作已配对的设备会话。
        if (options.remoteOnly && isLocalHello(first)) {
          throw new FatalHandshakeError('wrong_environment', '请使用远程网关地址');
        }
        const stored = await store.load();
        if (!isLocalHello(first) && stored && first.environmentId !== stored.environmentId) {
          throw new FatalHandshakeError('wrong_environment', '主机与配对记录不一致');
        }
        const result = await deviceAuthenticate(async () => stored)(context, first);
        if (result.unpaired) {
          await checkPairHost(context, first, host);
          throw new FatalHandshakeError('unpaired', '请先配对设备');
        }
        if (result.session && (!stored || result.hello.environmentId !== stored.environmentId ||
            result.session.deviceId !== stored.device.id || result.session.revokedAt !== null)) {
          throw new FatalHandshakeError('invalid_grant', '主机确认的设备与配对记录不一致');
        }
        return result;
      } catch (e) {
        if (e instanceof FatalHandshakeError) changed({ state: 'pair', host, reason: e.code });
        throw e;
      }
    },
  });
  live.subscribe(event => {
    if (event.type === 'connection.health' && event.state === 'online') {
      changed({ state: 'ready', remote: live.session?.kind === 'device' });
    }
  });
  return Object.assign(live, { deviceRoutes: {
    primary: url,
    current: () => activeUrl,
    list: async () => readRoutes((await store.load())?.routes, url),
    save: async (routes: DeviceRoute[]) => {
      const device = await store.load();
      if (!device || live.session?.id !== device.sessionId) throw new Error('设备已断开');
      await store.save({ ...device, routes: readRoutes(routes, url) });
      return store.persistent;
    },
  } });
}

/** 不复用主连接。每次兑换或认领都先在同一条连接上核实目标，写请求不重放。 */
async function exchange(url: string, host: PairHost, send: (live: LiveTransport) => Promise<RedeemResultView>) {
  const live = createLiveTransport({ url, authenticate: async (context, first) => {
    await checkPairHost(context, first, host);
    return { hello: first, session: null };
  } });
  try { return await send(live); } finally { live.dispose(); }
}

function invalidGrant(): never {
  throw new TransportError('invalid_grant', '主机返回的设备和会话信息不一致');
}

async function save(store: CredentialStore, host: PairHost, key: DeviceProofKey, grant: RedeemResultView) {
  const { device, session, token } = grant;
  if (!session || session.kind !== 'device' || session.guestThreadId !== null || session.revokedAt !== null ||
      device?.state !== 'active' || device.revokedAt !== null || !device.id || device.id !== session.deviceId ||
      !token || grant.pendingToken !== null) invalidGrant();
  const stored = asCredential({ environmentId: host.environmentId, device, token, sessionId: session.id,
    publicKey: key.publicKey, key: key.stored, pairedAt: Date.now() });
  if (!stored) invalidGrant();
  await store.save(stored);
}

export async function pairBrowser(url: string, host: PairHost, store: CredentialStore, typed: string, deviceName: string): Promise<Claim | null> {
  const code = normalizePairingCode(typed);
  const name = deviceName.trim();
  if (!validPairingCode(code) || !name || name.length > 64) throw new TransportError('invalid_params', '请核对配对码和设备名称');
  const key = await webCryptoSigner.generate();
  const grant = await exchange(url, host, live => live.call('env.pair.redeem', { code, device: { name, publicKey: key.publicKey } }));
  if (!grant?.device) invalidGrant();
  const pendingToken = grant.pendingToken;
  if (pendingToken === null) {
    await save(store, host, key, grant);
    return null;
  }
  if (!pendingToken || typeof pendingToken !== 'string' || grant.session !== null || grant.token !== null ||
      grant.device.state !== 'pending' || grant.device.revokedAt !== null || !grant.device.id) invalidGrant();
  // 认领凭据与未批准的设备密钥只保存在当前页面的闭包中。
  return {
    deviceId: grant.device.id,
    async check() {
      try {
        const approved = await exchange(url, host, live => live.call('env.pair.claim', { pendingToken }));
        if (approved?.device?.id !== grant.device.id) invalidGrant();
        await save(store, host, key, approved);
        return true;
      } catch (e) {
        if (e instanceof TransportError && String(e.code) === 'device_pending') return false;
        throw e;
      }
    },
  };
}
