import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImGateway } from './gateway.ts';
import type { ApprovalDecision } from './gateway.ts';
import { signSlack } from './verify.ts';
import type { InboundRequest, PlatformSecret } from './verify.ts';

const NOW = 1_700_000_000_000;
const SLACK: PlatformSecret = { platform: 'slack', secret: 'whsec' };

function approval(text: string): InboundRequest {
  const body = new TextEncoder().encode(JSON.stringify({ type: 'event_callback', event: { type: 'message', user: 'u-alice', channel: 'C1', text } }));
  const timestamp = String(Math.floor(NOW / 1000));
  return { headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signSlack('whsec', timestamp, body) }, body };
}

test('FR-PRM-10 已处理待办的记录按留存期清理：留存期内只生效一次，过期后不再占着', async () => {
  let clock = NOW;
  const decisions: ApprovalDecision[] = [];
  const gateway = new ImGateway({
    isAllowed: () => true,
    startThread: () => {},
    decideApproval: (decision) => {
      decisions.push(decision);
    },
    binding: null,
    retentionMs: 1000,
    now: () => clock,
  });
  assert.deepEqual(await gateway.handle(SLACK, approval('marina approve in-1')), { status: 'decided', inboxItemId: 'in-1', decision: 'approve' });
  // 留存期内：连点、换一种答复，都以第一次为准。
  clock = NOW + 999;
  assert.deepEqual(await gateway.handle(SLACK, approval('marina reject in-1')), { status: 'already-decided', inboxItemId: 'in-1' });
  assert.equal(decisions.length, 1);
  // 过了留存期：这条待办早就不在了，记录跟着中转记录一起清掉（第二条请求还没到期，留着）。
  clock = NOW + 1000;
  assert.equal(gateway.prune(), 1);
  assert.equal(gateway.retention().length, 1);
  assert.deepEqual(await gateway.handle(SLACK, approval('marina reject in-1')), { status: 'decided', inboxItemId: 'in-1', decision: 'reject' });
  assert.equal(decisions.length, 2);
  // 清理只在收到请求或查看留存时顺带做；刚处理过的不会被误清。
  assert.deepEqual(await gateway.handle(SLACK, approval('marina approve in-1')), { status: 'already-decided', inboxItemId: 'in-1' });
});
