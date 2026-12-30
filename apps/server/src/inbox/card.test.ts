import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildQuestionCard, headlineOf, QUESTION_MAX_LENGTH, type QuestionCard } from './card.ts';

function card(input: Parameters<typeof buildQuestionCard>[0]): QuestionCard {
  const result = buildQuestionCard(input);
  assert.ok(result !== null, JSON.stringify(input));
  if (result === null) throw new Error('走不到这里');
  return result;
}

/** 字符数（一个表情算一个），并确认没有把一个字符从中间切开。 */
const characters = (text: string): number[] => {
  const points = Array.from(text);
  for (const point of points) {
    const code = point.codePointAt(0) ?? 0;
    assert.equal(code >= 0xd800 && code <= 0xdfff, false, '出现了落单的代理项');
  }
  return points.map((point) => point.codePointAt(0) ?? 0);
};

describe('提问卡（FR-INB-11）', () => {
  it('问题压成一行；太长时截短，总长不超过 140 个字符，不会把一个字符从中间切开', () => {
    assert.equal(headlineOf('  要用\n\n哪个\t分支？  ').headline, '要用 哪个 分支？');
    assert.equal(headlineOf('短问题').truncated, false);

    const long = card({ text: '测'.repeat(200) });
    assert.equal(characters(long.headline).length, QUESTION_MAX_LENGTH);
    assert.equal(long.headline.endsWith('…'), true);
    assert.equal(long.truncated, true);
    assert.equal(long.fullText.length, 200, '线程里仍能看到原话');

    const emoji = card({ text: '😀'.repeat(150) });
    assert.equal(characters(emoji.headline).length, QUESTION_MAX_LENGTH);
    assert.equal(emoji.truncated, true);

    // 141 个字符只多出一个省略号的位置：截掉 2 个字符再加省略号
    const barely = card({ text: 'a'.repeat(141) });
    assert.equal(barely.headline, `${'a'.repeat(139)}…`);
    assert.equal(card({ text: 'a'.repeat(140) }).truncated, false);
  });

  it('选项与选项 ID 原样透传；推荐项只认提供方明确标出的那一个', () => {
    const options = [
      { id: 'opt-7', label: ' 原样的标签 ' },
      { id: 'OPT-7', label: '另一个' },
    ];
    const marked = card({ text: '用哪个？', options, recommendedOptionId: 'OPT-7' });
    assert.deepEqual(marked.options, options, '逐字不改，大小写不同的 ID 也是两个');
    assert.equal(marked.recommendedOptionId, 'OPT-7');

    const unmarked = card({ text: '用哪个？', options });
    assert.equal(unmarked.recommendedOptionId, null, '提供方没标推荐项，就不显示');

    const stray = card({ text: '用哪个？', options, recommendedOptionId: '不存在的选项' });
    assert.equal(stray.recommendedOptionId, null, '推荐项必须在选项里');

    const free = card({ text: '接下来做什么？' });
    assert.equal(free.options, null);
    assert.equal(free.recommendedOptionId, null);
    assert.equal(free.canReplyWithText, true);
  });

  it('选项不合法时整组不要，只能用文字回答；原话没有内容时不出卡', () => {
    const options = [{ id: 'a', label: '甲' }];
    for (const bad of [[], 'yes', [{ id: '', label: 'x' }], [{ id: 'a' }], [{ id: 'a', label: '甲' }, { id: 'a', label: '乙' }], Array.from({ length: 13 }, (_, i) => ({ id: `o${i}`, label: 'x' }))]) {
      const degraded = card({ text: '用哪个？', options: bad });
      assert.equal(degraded.options, null, JSON.stringify(bad));
    }
    assert.deepEqual(card({ text: '用哪个？', options }).options, options);
    for (const text of [undefined, null, 42, '', '   ', 'a\0b', 'x'.repeat(64 * 1024 + 1)]) {
      assert.equal(buildQuestionCard({ text }), null, String(text));
    }
  });
});
