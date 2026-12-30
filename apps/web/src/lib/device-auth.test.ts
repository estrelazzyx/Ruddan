/**
 * 已配对设备的握手（FR-RMT-07、SEC-07、OPS-09）：先核对环境、校准时钟，再发令牌与设备证明；
 * 没配对过的浏览器照常连上，标成未配对。
 *
 * 假网关像真的一样验设备证明（用服务端那个包里的校验实现），不是见到签名就放行。
 *
 * 相对路径 import 一律带扩展名。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMemoryLink, createRpcClient, type CloseReason, type RpcClient, type WireTransport } from '@marina/client-runtime';
import type { ServerHello, SessionInfo } from '@marina/contracts';
import { deviceAuthenticate, type CredentialSource } from './device-auth.ts';
import type { DeviceCredential } from './device-credential.ts';
import { webCryptoSigner } from './device-key.ts';
import { FatalHandshakeError } from './handshake.ts';

const ENV = 'env-1';
const TOKEN = 'S7Pb4WGKmMAFepMgyh02J6Rso_2bo4gNAbgXyZICw4U';
const SESSION: SessionInfo = {
  id: 'ses-1',
  kind: 'device',
  deviceId: 'dev-1',
  scopes: ['env:read', 'thread:read', 'thread:write'],
  guestThreadId: null,
  createdAt: 1,
  lastActiveAt: 1,
  idleExpiresAt: 2,
  revokedAt: null,
};

const hello = (patch: Partial<ServerHello> = {}): ServerHello => ({
  protocol: 1,
  version: '0.0.1',
  environmentId: ENV,
  name: '书房的 Mac',
  scopes: [],
  sessionId: null,
  implemented: ['env.describe', 'env.pair.redeem', 'session.ticket', 'session.open', 'thread.list'],
  ...patch,
});

/** 服务端那个包里的校验实现：按相对路径取源码（它还没有链接进 node_modules），路径拼出来再导入。 */
const verifier = (await import(new URL('../../../../packages/remote-auth/src/index.ts', import.meta.url).href)) as {
  proofVerifier: { verifyProof(input: Record<string, unknown>): string | null };
};

async function credential(): Promise<DeviceCredential> {
  const key = await webCryptoSigner.generate();
  return {
    environmentId: ENV,
    sessionId: SESSION.id,
    token: TOKEN,
    publicKey: key.publicKey,
    device: { id: 'dev-1', name: 'iPhone 上的浏览器', role: 'responder', scopes: SESSION.scopes as DeviceCredential['device']['scopes'] },
    key: key.stored,
    pairedAt: 1,
  };
}

interface Options {
  first?: ServerHello;
  /** 对面自报的环境。 */
  environmentId?: string;
  /** 对面的时钟比这台设备快多少毫秒。 */
  clockOffsetMs?: number;
  /** 对面认不认这个令牌。 */
  token?: 'ok' | 'revoked';
  /** 回答的形状对不对。 */
  ticket?: 'ok' | 'malformed';
  secondBeforeResponse?: boolean;
}

interface Harness {
  context: { rpc: RpcClient; transport: WireTransport; closed: Promise<CloseReason | null> };
  first: ServerHello;
  /** 假网关收到的请求，按先后。 */
  requests: { method: string; params: unknown }[];
  /** 假网关发出去的、带凭据的请求里有没有令牌。 */
  tokensSeen: () => number;
}

async function harness(options: Options = {}): Promise<Harness> {
  const first = options.first ?? hello();
  const link = createMemoryLink();
  await link.client.open();
  await link.server.open();
  const rpc = createRpcClient({ transport: link.client });
  link.client.onFrame((frame) => rpc.handleFrame(frame));
  let abandon: (reason: CloseReason | null) => void = () => undefined;
  const closed = new Promise<CloseReason | null>((resolve) => { abandon = resolve; });
  link.client.onClose(abandon);

  const requests: Harness['requests'] = [];
  let tokens = 0;
  link.server.onFrame((frame) => {
    const message = JSON.parse(frame) as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof message.id !== 'number' || typeof message.method !== 'string') return;
    const id = message.id;
    const params = (message.params ?? {}) as Record<string, unknown>;
    requests.push({ method: message.method, params });
    const respond = (value: unknown): void => link.server.send(JSON.stringify(value));
    const refuse = (code: string, text: string): void => respond({ id, error: { code, message: text } });
    if (message.method === 'env.describe') {
      respond({ id, result: { environmentId: options.environmentId ?? ENV, name: '书房的 Mac', version: '0.0.1', protocol: 1, now: Date.now() + (options.clockOffsetMs ?? 0) } });
      return;
    }
    if (message.method === 'session.ticket') {
      if (typeof params.token === 'string' && params.token.includes(TOKEN)) tokens += 1;
      if (options.token === 'revoked') return refuse('unauthorized', '会话已被吊销');
      const proof = (params.proof ?? {}) as Record<string, unknown>;
      const failure = verifier.proofVerifier.verifyProof({
        publicKey: knownKey.publicKey,
        sessionId: SESSION.id,
        nonce: proof.nonce,
        issuedAt: proof.issuedAt,
        signature: proof.signature,
        now: Date.now() + (options.clockOffsetMs ?? 0),
      });
      // Match the public errors from AuthService.verifyProofAndRemember.
      if (failure !== null) return refuse(failure === 'proof_expired' ? 'proof_expired' : 'invalid_proof', '设备证明无效');
      if (options.ticket === 'malformed') return respond({ id, result: { ticket: 42 } });
      respond({ id, result: { ticket: 'ticket-1', expiresAt: Date.now() + 60_000 } });
      return;
    }
    if (message.method === 'session.open') {
      const second = { method: 'hello', params: hello({ sessionId: SESSION.id, scopes: SESSION.scopes }) };
      if (options.secondBeforeResponse) link.server.send(JSON.stringify(second));
      respond({ id, result: { session: SESSION } });
      if (!options.secondBeforeResponse) link.server.send(JSON.stringify(second));
      return;
    }
    refuse('method_not_found', `假网关不认识：${message.method}`);
  });
  link.server.send(JSON.stringify({ method: 'hello', params: first }));
  return { context: { rpc, transport: link.client, closed }, first, requests, tokensSeen: () => tokens };
}

/** 假网关那边登记的设备公钥：每把测试用的密钥都不一样，所以配对（生成密钥）之后再来登记。 */
const knownKey = { publicKey: '' };

/** 生成一份凭据并登记到假网关。 */
async function paired(): Promise<DeviceCredential> {
  const stored = await credential();
  knownKey.publicKey = stored.publicKey;
  return stored;
}

const failing = (code: string): ((error: unknown) => boolean) => (error) => {
  assert.ok(error instanceof FatalHandshakeError, `应该是握手被拒，实际是 ${String(error)}`);
  assert.equal(error.code, code);
  return true;
};

describe('已配对设备的握手', () => {
  it('核对环境、换票据、交票据，以第二次 hello 为准', async () => {
    const stored = await paired();
    const h = await harness({ secondBeforeResponse: true });
    const result = await deviceAuthenticate(async () => stored)(h.context, h.first);
    assert.equal(result.hello.sessionId, SESSION.id);
    assert.deepEqual(result.hello.scopes, SESSION.scopes);
    assert.deepEqual(result.session, SESSION);
    assert.equal(result.unpaired, undefined);
    assert.deepEqual(h.requests.map((request) => request.method), ['env.describe', 'session.ticket', 'session.open'], '先确认对面是谁，才发凭据');
    const ticket = h.requests[1]!.params as { token: string; proof: Record<string, unknown> };
    assert.equal(ticket.token, TOKEN, '长效令牌只用来换票据');
    assert.deepEqual(Object.keys(ticket.proof).sort(), ['issuedAt', 'nonce', 'signature'], '设备证明里只有随机数、签发时间与签名');
  });

  it('没配对过的浏览器：照常连上，标成未配对，一个请求都不发', async () => {
    const h = await harness();
    const result = await deviceAuthenticate(async () => null)(h.context, h.first);
    assert.equal(result.unpaired, true);
    assert.equal(result.session, null);
    assert.deepEqual(h.requests, []);
  });

  it('这个端口不走握手（本机端口）：按第一次 hello 工作，一个凭据都不发', async () => {
    const first = hello({ scopes: ['env:read', 'thread:read', 'thread:write'] });
    const h = await harness({ first });
    const result = await deviceAuthenticate(async () => await paired())(h.context, first);
    assert.equal(result.hello, first);
    assert.equal(result.session, null);
    assert.deepEqual(h.requests, []);
  });

  it('对面换成了别的环境：停在这里，令牌没有发出去', async () => {
    const stored = await paired();
    const h = await harness({ environmentId: 'env-别的机器' });
    await assert.rejects(deviceAuthenticate(async () => stored)(h.context, h.first), failing('wrong_environment'));
    assert.deepEqual(h.requests.map((request) => request.method), ['env.describe']);
    assert.equal(h.tokensSeen(), 0);
  });

  it('时钟差得太多：让人先校准，令牌没有发出去', async () => {
    const stored = await paired();
    const h = await harness({ clockOffsetMs: 30 * 60_000 });
    await assert.rejects(deviceAuthenticate(async () => stored)(h.context, h.first), failing('clock_skew'));
    assert.equal(h.tokensSeen(), 0);
  });

  it('时钟差一分半：签发时间按对方的钟写，照样验得过', async () => {
    const stored = await paired();
    const h = await harness({ clockOffsetMs: 90_000 });
    const result = await deviceAuthenticate(async () => stored)(h.context, h.first);
    assert.deepEqual(result.session, SESSION, '假网关按它自己的时间验签，差 90 秒也在一分钟有效期之内');
  });

  it('凭据失效（被吊销、闲置太久）：重试也没用，带上服务端的原因', async () => {
    const stored = await paired();
    const h = await harness({ token: 'revoked' });
    await assert.rejects(deviceAuthenticate(async () => stored)(h.context, h.first), failing('unauthorized'));
  });

  it('设备证明没被接受：重试也没用，原因说得出来', async () => {
    const stored = await paired();
    const h = await harness();
    // 假网关登记的是另一把钥匙。
    knownKey.publicKey = (await webCryptoSigner.generate()).publicKey;
    await assert.rejects(deviceAuthenticate(async () => stored)(h.context, h.first), failing('proof_rejected'));
  });

  it('服务端回答不符合约定：按协议问题处理', async () => {
    const stored = await paired();
    const h = await harness({ ticket: 'malformed' });
    await assert.rejects(deviceAuthenticate(async () => stored)(h.context, h.first), failing('protocol'));
  });

  it('密钥恢复不出来（存储换了、记录坏了）：得重新配对，不白白发令牌', async () => {
    const stored = await paired();
    const h = await harness();
    const broken: DeviceCredential = { ...stored, key: 'not-a-key' };
    await assert.rejects(deviceAuthenticate(async () => broken)(h.context, h.first), failing('key_unusable'));
    assert.equal(h.tokensSeen(), 0);
  });

  it('服务端不支持远程握手：说清楚，不猜', async () => {
    const stored = await paired();
    const first = hello({ implemented: ['env.describe', 'thread.list'] });
    const h = await harness({ first });
    await assert.rejects(deviceAuthenticate(async () => stored)(h.context, first), failing('protocol'));
  });
});

describe('取凭据', () => {
  it('每次握手都重新问一遍', async () => {
    let stored: DeviceCredential | null = null;
    const source: CredentialSource = async () => stored;
    const first = await harness();
    const unpaired = await deviceAuthenticate(source)(first.context, first.first);
    assert.equal(unpaired.unpaired, true);
    stored = await paired();
    const second = await harness();
    const paired_ = await deviceAuthenticate(source)(second.context, second.first);
    assert.deepEqual(paired_.session, SESSION);
  });
});
