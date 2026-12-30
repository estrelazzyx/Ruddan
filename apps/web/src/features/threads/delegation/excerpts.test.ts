import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ThreadEvent, ThreadEventPayload } from '../../../lib/transport.ts';
import { appendExcerpt, recentExcerpts } from './excerpts.ts';

function ev(seq: number, payload: ThreadEventPayload, threadId = 'main'): ThreadEvent {
  return {seq, payload, threadId, at: 100 + seq};
}

test('only include text from this chat, excluding other threads, tools and attachments', () => {
  const events = [
    ev(1, {type:'user.message',text:'问题',messageId:'m1',followUp:'send',
      attachments:[{ name:'not-shared',bytes:5,truncated:false,delivery:'inline' }]}),
    ev(2, {type:'text.delta',text:'答'}),ev(3, {type:'text.delta',text:'复'}),
    ev(4, {type:'tool.result', callId:'1',summary:'unshared',ok:true,outputPreview:'private output',durationMs:5}),
    ev(5, {type:'text.delta',text:'only in side'},'side'),
  ];
  const first = recentExcerpts('main',events);
  assert.deepEqual(first,[{seq:2,speaker:'assistant',text:'答复'},{seq:1,speaker:'user',text:'问题'}]);
  assert.deepEqual(recentExcerpts('different',events),[]);
  const more=Array.from({length:22},(_,n)=>ev(n+6,{type:'user.message',text:String(n),messageId:String(n),followUp:'send'}));
  assert.equal(recentExcerpts('main',[...events,...more]).length,20);
});

test('draft transfer keeps existing text and quotes every line exactly once', () => {
  const next = appendExcerpt('draft','Agent','one\r\ntwo\rthree');
  assert.equal(next,'draft\n\n> Agent\n> one\n> two\n> three\n\n');
  assert.equal(appendExcerpt(next,'Agent','one\ntwo\nthree'),next);
  assert.equal(appendExcerpt(next,'Agent','  '),next);
});
